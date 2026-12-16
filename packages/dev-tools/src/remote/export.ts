import { existsSync, readFileSync } from "node:fs";
import { lstat, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { resolveExtensionSource } from "@leitwerk-dev/extension-runtime";
import { parse } from "yaml";
import type { WorkspaceComposition } from "../composition.js";
import { declaredResources, resolveSourcePackage } from "../extension-package.js";
import {
	isInside,
	isInstalledPackage,
	packageDirectory,
	readJson,
	readWorkspacePackage,
	runtimeDependencies,
	selectedFiles,
	visitPackage,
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

/** @internal */
export function dependencyBase(root: string): string {
	const release = path.join(root, "node_modules/.leitwerk-release/server/package.json");
	const file = existsSync(release)
		? release
		: path.join(packageDirectory("@leitwerk-dev/server", root), "package.json");
	return `node${process.versions.node.split(".")[0]}-${readJson(file).version}`;
}

const isCore = (name: string) => name.startsWith("@leitwerk-dev/");

function extensionSources(input: WorkspaceComposition) {
	// Read only source names. Resolving the operator's auth and model settings belongs to the Pod.
	const config = parse(readFileSync(input.runtimeConfigPath, "utf8"));
	const sources: unknown = config?.extension_loading?.sources ?? [];
	if (!Array.isArray(sources) || sources.some((s) => typeof s !== "string"))
		throw new Error("Expected extension_loading.sources to be a list of package names or paths");
	const dir = path.dirname(input.runtimeConfigPath);
	return [...sources.map((s) => resolveExtensionSource(dir, s)), ...input.extensionDirs];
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
	base: string,
	checkout?: string,
): Promise<ExportedRevision> {
	const files = new Map<string, RuntimeFile>();
	const blobs = new Map<string, Buffer>();
	const workspace = new Map(input.packages.map((p) => [p.name, p]));
	const visited = new Map<string, WorkspacePackage>();
	const platform: WorkspacePackage[] = [];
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
	async function pack(pkg: WorkspacePackage) {
		const portable =
			!isCore(pkg.name) && !sources.has(pkg.name) && workspace.get(pkg.name)?.dir !== pkg.dir;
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
			if (excludedFile(relative, portable)) return;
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
		for (const resource of declaredResources(pkg)) await includePath(resource);
		if (pkg.leitwerk?.extension) {
			const { source, import: entry } = pkg.leitwerk.extension;
			if (source && !isInstalledPackage(pkg) && !existsSync(path.resolve(pkg.dir, source)))
				throw new Error(
					`${pkg.name} is missing its declared extension source ${source}. Check the entry and rebuild.`,
				);
			if (!entry || !files.has(prefix + path.normalize(entry)))
				throw new Error(`${pkg.name} needs a built extension entry under dist/`);
		}
	}
	function visit(pkg: WorkspacePackage) {
		const core = isCore(pkg.name);
		if ((core && !checkout) || pkg.name.startsWith("@earendil-works/")) return;
		if (!visitPackage(visited, pkg)) return;
		// All core packages come from the selected checkout or image. The image
		// also supplies Pi and core's platform-specific dependencies.
		const dependencies = runtimeDependencies(pkg, (name) => {
			if (isCore(name)) return checkout;
			if (name.startsWith("@earendil-works/")) return undefined;
			return pkg.dir;
		});
		for (const [name, dep] of dependencies) {
			if (dep.name !== name) throw new Error(`Unsupported package alias ${name}`);
			if (core && !isCore(name)) platform.push(dep);
			else visit(dep);
		}
	}
	for (const source of extensionSources(input)) {
		if (isCore(source) && !workspace.has(source)) {
			// A named host source comes from the prepared image or the selected checkout.
			sources.add(source);
			if (checkout) visit(readWorkspacePackage(packageDirectory(source, checkout)));
			continue;
		}
		const entry = resolveSourcePackage(source, workspace, input.workspaceRoot);
		sources.add(entry.name);
		if (!isCore(entry.name)) {
			visit(entry);
			continue;
		}
		const selected = checkout && readWorkspacePackage(packageDirectory(entry.name, checkout));
		if (!isInstalledPackage(entry) && (!selected || entry.dir !== selected.dir))
			throw new Error(
				`To patch ${entry.name}, run core:use-local and edit it in the selected checkout`,
			);
		if (selected) visit(selected);
	}
	if (checkout) {
		for (const name of ["@leitwerk-dev/server", "@leitwerk-dev/worker", "@leitwerk-dev/ui"]) {
			visit(readWorkspacePackage(packageDirectory(name, checkout)));
		}
	}
	// A portable package would shadow the dependency supplied by the image.
	for (const { name, version } of platform) {
		const uploaded = visited.get(name);
		if (uploaded && uploaded.version !== version)
			throw new Error(`Conflicting installed versions of ${name} in local core and the upload`);
	}
	// A dependency can also be an extension source listed later in the configuration.
	for (const pkg of visited.values()) await pack(pkg);
	if (!files.size)
		throw new Error(
			"No local extensions to upload. Add an extension or run core:use-local to change built-ins.",
		);
	const manifest = parseManifest(
		{
			version: 1,
			base,
			mode: checkout ? "local" : "release",
			sources: [...sources],
			files: [...files.values()],
		},
		base,
	);
	return { manifest, blobs };
}
