import { existsSync, readFileSync } from "node:fs";
import { lstat, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import {
	resolvePiResourceDirectories,
	resolveSkillPackPath,
} from "@leitwerk-dev/extension-runtime";
import { parse } from "yaml";
import type { WorkspaceComposition } from "../composition.js";
import {
	isInside,
	packageDirectory,
	readJson,
	readWorkspacePackage,
	selectedFiles,
	type WorkspacePackage,
} from "../workspace.js";
import {
	excludedFile,
	type Manifest,
	maxFileBytes,
	maxFiles,
	maxRevisionBytes,
	parseManifest,
	type RuntimeFile,
	sha256,
} from "./protocol.js";

/** @internal */
export interface ExportedRevision {
	manifest: Manifest;
	blobs: Map<string, Buffer>;
}

export function dependencyBase(root: string): string {
	const release = path.join(root, "node_modules/.leitwerk-release/server/package.json");
	const file = existsSync(release)
		? release
		: path.join(packageDirectory("@leitwerk-dev/server", root), "package.json");
	return `node${process.versions.node.split(".")[0]}-${readJson(file).version}`;
}

function sourceDirs(input: WorkspaceComposition) {
	// Read only source names. Resolving the operator's auth and model settings belongs to the Pod.
	const config = parse(readFileSync(input.runtimeConfigPath, "utf8"));
	const sources: unknown = config?.extension_loading?.sources ?? [];
	if (!Array.isArray(sources) || sources.some((s) => typeof s !== "string"))
		throw new Error("Expected extension_loading.sources to be a list of package names or paths");
	const dir = path.dirname(input.runtimeConfigPath);
	return [
		...sources.map((s) =>
			path.isAbsolute(s) || s.startsWith(".")
				? path.resolve(dir, s)
				: packageDirectory(s, input.workspaceRoot),
		),
		...input.extensionDirs,
	];
}

const metadataKeys = [
	"name",
	"version",
	"type",
	"main",
	"module",
	"exports",
	"imports",
	"leitwerk",
	"sideEffects",
];

/** Freeze the exact bytes that were hashed. No path supplied by a receiver is ever opened. @internal */
export async function exportRevision(
	input: WorkspaceComposition,
	mode: Manifest["mode"],
	base: string,
): Promise<ExportedRevision> {
	const files = new Map<string, RuntimeFile>();
	const blobs = new Map<string, Buffer>();
	const workspace = new Map(input.packages.map((p) => [p.name, p]));
	const visited = new Map<string, string>();
	const sources = new Set<string>();
	let total = 0;
	function checkSize(size: number) {
		if (size > maxFileBytes || total + size > maxRevisionBytes || files.size >= maxFiles)
			throw new Error("Runtime files exceed the development upload limits");
	}
	const add = (file: string, bytes: Buffer, mode: RuntimeFile["mode"]) => {
		checkSize(bytes.length);
		total += bytes.length;
		const sha = sha256(bytes);
		blobs.set(sha, bytes);
		files.set(file, { path: file, size: bytes.length, mode, sha256: sha });
	};
	async function pack(pkg: WorkspacePackage, portable: boolean) {
		const prefix = `node_modules/${pkg.name}/`;
		const meta = Object.fromEntries(
			metadataKeys.filter((k) => Object.hasOwn(pkg, k)).map((k) => [k, pkg[k]]),
		);
		add(`${prefix}package.json`, Buffer.from(JSON.stringify(meta)), 0o644);
		async function include(absolute: string): Promise<void> {
			if (!isInside(pkg.dir, absolute) || absolute === pkg.dir)
				throw new Error(`Invalid runtime resource in ${pkg.name}`);
			const relative = path.relative(pkg.dir, absolute);
			if (relative === "package.json" || files.has(prefix + relative)) return;
			if (relative.endsWith(".node"))
				throw new Error(`Native dependency ${pkg.name} needs a compatible host build`);
			if (excludedFile(relative)) return;
			const info = await lstat(absolute);
			if (info.isSymbolicLink()) throw new Error(`Runtime links cannot be uploaded: ${relative}`);
			if (info.isDirectory()) {
				for (const entry of await readdir(absolute)) await include(path.join(absolute, entry));
				return;
			}
			if (!info.isFile()) throw new Error(`Unsupported runtime file: ${relative}`);
			checkSize(info.size);
			const bytes = await readFile(absolute);
			if (/\.[cm]?js$/.test(relative) && bytes.includes("sourceMappingURL=data:"))
				throw new Error(`Disable inline source maps for ${relative}`);
			add(prefix + relative, bytes, info.mode & 0o111 ? 0o755 : 0o644);
		}
		async function includePath(file: string) {
			// A parent symlink can escape the package just as easily as the last component.
			for (let p = path.dirname(file); p !== pkg.dir; p = path.dirname(p)) {
				if (!isInside(pkg.dir, p) || (await lstat(p)).isSymbolicLink())
					throw new Error(`Invalid resource path in ${pkg.name}`);
			}
			await include(file);
		}
		if (portable) {
			for (const name of await selectedFiles(pkg.dir)) await includePath(path.join(pkg.dir, name));
			return;
		}
		await include(path.join(pkg.dir, "dist"));
		if (pkg.name === "@leitwerk-dev/server") await include(path.join(pkg.dir, "migrations"));
		const lw = pkg.leitwerk as
			| { pi?: { resources?: unknown }; skills?: unknown; extension?: { import?: string } }
			| undefined;
		const resources = resolvePiResourceDirectories(pkg.dir, pkg.name, lw?.pi?.resources);
		for (const entry of [...resources.promptDirectories, ...resources.skillDirectories])
			await includePath(entry);
		const skills = resolveSkillPackPath(pkg.dir, lw?.skills);
		if (skills) await includePath(skills);
		if (lw?.extension) {
			const entry = lw.extension.import;
			if (!entry || !files.has(prefix + path.normalize(entry)))
				throw new Error(`${pkg.name} needs a built extension entry under dist/`);
		}
	}
	async function visit(pkg: WorkspacePackage, portable = false): Promise<void> {
		const core = pkg.name.startsWith("@leitwerk-dev/");
		if ((core && mode === "release") || pkg.name.startsWith("@earendil-works/")) return;
		const prior = visited.get(pkg.name);
		if (prior) {
			if (prior !== pkg.dir)
				throw new Error(
					`Conflicting installed versions of ${pkg.name}. Deduplicate before uploading.`,
				);
			return;
		}
		visited.set(pkg.name, pkg.dir);
		await pack(pkg, portable && !core);
		for (const name of Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies })) {
			// Core's platform dependencies come from the prepared image.
			if ((core && !name.startsWith("@leitwerk-dev/")) || name.startsWith("@earendil-works/"))
				continue;
			const local = workspace.get(name);
			let dep = local;
			if (!dep) {
				let directory: string;
				try {
					directory = packageDirectory(name, pkg.dir);
				} catch (error) {
					if (Object.hasOwn(pkg.optionalDependencies ?? {}, name)) continue;
					throw error;
				}
				dep = readWorkspacePackage(directory);
			}
			if (dep.name !== name) throw new Error(`Unsupported package alias ${name}`);
			await visit(dep, !local);
		}
	}
	for (const dir of sourceDirs(input)) {
		const entry = readWorkspacePackage(dir);
		sources.add(entry.name);
		await visit(entry);
	}
	if (mode === "local") {
		for (const name of ["@leitwerk-dev/server", "@leitwerk-dev/worker", "@leitwerk-dev/ui"]) {
			await visit(readWorkspacePackage(packageDirectory(name, input.workspaceRoot)));
		}
	}
	const manifest = parseManifest(
		{ version: 1, base, mode, sources: [...sources], files: [...files.values()] },
		base,
	);
	return { manifest, blobs };
}
