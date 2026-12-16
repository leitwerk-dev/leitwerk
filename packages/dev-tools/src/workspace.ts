import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

/** Ask npm which files a package distributes without running its lifecycle scripts. @internal */
export async function selectedFiles(root: string): Promise<string[]> {
	const { stdout } = await promisify(execFile)(
		"npm",
		["pack", ".", "--dry-run", "--json", "--ignore-scripts"],
		{
			cwd: root,
			env: {
				...process.env,
				PATH: [path.dirname(process.execPath), process.env.PATH].join(path.delimiter),
			},
			maxBuffer: 16 * 1024 * 1024,
		},
	);
	const [pack] = JSON.parse(stdout) as Array<{ files: Array<{ path: string }> }>;
	return pack.files.map((file) => file.path).sort();
}

/** Expand literal package paths and trailing /* workspace patterns. @internal */
export function listWorkspacePackageDirs(
	rootDir: string,
	manifest: {
		/** @internal */
		workspaces?: unknown;
	} = readJson(path.join(rootDir, "package.json")),
): string[] {
	const workspaces = manifest.workspaces;
	const patterns = Array.isArray(workspaces)
		? workspaces
		: typeof workspaces === "object" &&
				workspaces !== null &&
				"packages" in workspaces &&
				Array.isArray(workspaces.packages)
			? workspaces.packages
			: [];
	const dirs = patterns
		.filter((pattern): pattern is string => typeof pattern === "string")
		.flatMap((pattern) => {
			if (pattern.endsWith("/*")) {
				const baseDir = path.resolve(rootDir, pattern.slice(0, -2));
				if (!existsSync(baseDir)) return [];
				return readdirSync(baseDir, { withFileTypes: true })
					.filter((entry) => entry.isDirectory())
					.map((entry) => path.join(baseDir, entry.name));
			}
			return [path.resolve(rootDir, pattern)];
		})
		.filter((dir) => existsSync(path.join(dir, "package.json")));
	return [...new Set(dirs)].sort((left, right) => left.localeCompare(right));
}

/** @internal */
export interface WorkspacePackage extends PackageManifest, Record<string, unknown> {
	/** @internal */
	name: string;
	dir: string;
}

/** @internal */
export interface PackageManifest {
	name?: string;
	version?: string;
	workspaces?: unknown;
	bin?: string | Record<string, string>;
	scripts?: Record<string, string>;
	dependencies?: Record<string, string>;
	devDependencies?: Record<string, string>;
	optionalDependencies?: Record<string, string>;
	peerDependencies?: Record<string, string>;
	peerDependenciesMeta?: Record<string, { optional?: boolean }>;
}

/** @internal */
export function readJson<T = PackageManifest>(file: string): T {
	return JSON.parse(readFileSync(file, "utf8"));
}

/** @internal */
export function isPackageName(name: unknown): name is string {
	return (
		typeof name === "string" &&
		/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/.test(name) &&
		name
			.replace(/^@/, "")
			.split("/")
			.every((part) => part !== "." && part !== "..")
	);
}

/** Resolve filesystem sources relative to the runtime config. Leave package names intact. @internal */
export function resolveSourcePath(startDir: string, source: string): string {
	if (source.startsWith("file:")) return fileURLToPath(source);
	if (source.startsWith("~/"))
		return path.resolve(process.env.HOME ?? process.env.USERPROFILE ?? "", source.slice(2));
	return path.isAbsolute(source) || source.startsWith(".")
		? path.resolve(startDir, source)
		: source;
}

/** Package-based exports can only select the package's declared extension entry. @internal */
export function readSourcePackage(source: string): WorkspacePackage {
	if (path.basename(source) === "package.json") return readWorkspacePackage(path.dirname(source));
	if (statSync(source).isDirectory()) return readWorkspacePackage(source);
	const file = realpathSync(source);
	let dir = path.dirname(file);
	while (!existsSync(path.join(dir, "package.json"))) {
		if (dir === path.dirname(dir))
			throw new Error(`No package.json for extension source ${source}`);
		dir = path.dirname(dir);
	}
	const pkg = readWorkspacePackage(dir);
	const { extension } = (pkg.leitwerk ?? {}) as {
		extension?: { source?: string; import?: string };
	};
	if (
		![extension?.source, extension?.import].some(
			(entry) => entry && path.resolve(dir, entry) === file,
		)
	)
		throw new Error(
			`Cannot package ${source}. Use the declared extension source or import entry of ${pkg.name}.`,
		);
	return pkg;
}

/** Locate an installed package without requiring it to export package.json. @internal */
export function findPackageDirectory(name: string, from: string): string | undefined {
	if (!isPackageName(name)) {
		throw new Error(`Invalid package name: ${name}`);
	}
	const require = createRequire(path.join(from, "package.json"));
	for (const parent of require.resolve.paths(name) ?? []) {
		const candidate = path.join(parent, name);
		if (existsSync(path.join(candidate, "package.json"))) return realpathSync(candidate);
	}
}

/** @internal */
export function packageDirectory(name: string, from: string): string {
	const dir = findPackageDirectory(name, from);
	if (!dir) throw new Error(`${name} is not installed in ${from}. Run npm ci.`);
	return dir;
}

/** Resolve each edge from its owner before flattening packages into a single installation. @internal */
export function* runtimeDependencies(
	owner: WorkspacePackage,
	workspace: ReadonlyMap<string, WorkspacePackage>,
	resolveFrom: (name: string) => string | undefined = () => owner.dir,
): Generator<[string, WorkspacePackage]> {
	for (const name of Object.keys({
		...owner.dependencies,
		...owner.optionalDependencies,
		...owner.peerDependencies,
	})) {
		const from = resolveFrom(name);
		if (!from) continue;
		// An unrelated workspace cannot supply a peer or activate an optional
		// dependency that the owner cannot resolve in its own Node environment.
		const optional = Object.hasOwn(owner.optionalDependencies ?? {}, name);
		const direct = !optional && Object.hasOwn(owner.dependencies ?? {}, name);
		const dir =
			findPackageDirectory(name, from) ??
			(direct && from === owner.dir ? workspace.get(name)?.dir : undefined);
		if (!dir) {
			if (optional || (!direct && owner.peerDependenciesMeta?.[name]?.optional)) continue;
			throw new Error(`${name} is not installed in ${from}. Run npm ci.`);
		}
		yield [name, readWorkspacePackage(dir)];
	}
}

/** A flat bundle cannot represent two different installations under one name. @internal */
export function visitPackage(visited: Map<string, string>, pkg: WorkspacePackage): boolean {
	const prior = visited.get(pkg.name);
	if (prior && prior !== pkg.dir)
		throw new Error(`Conflicting installed versions of ${pkg.name}. Deduplicate before packaging.`);
	if (prior) return false;
	visited.set(pkg.name, pkg.dir);
	return true;
}

/** @internal */
export function readWorkspacePackage(dir: string): WorkspacePackage {
	const manifest = readJson(path.join(dir, "package.json"));
	if (!manifest || !isPackageName(manifest.name))
		throw new Error(`Package at ${dir} needs a valid package name`);
	return { ...manifest, name: manifest.name, dir: realpathSync(dir) };
}

/** @internal */
export function workspacePackages(root: string): WorkspacePackage[] {
	return listWorkspacePackageDirs(root).map(readWorkspacePackage);
}

/** Package directories are real paths, so linked workspaces remain buildable. @internal */
export function isInstalledPackage(entry: WorkspacePackage): boolean {
	return entry.dir.split(path.sep).includes("node_modules");
}

/** @internal */
export function orderedPackages<T extends WorkspacePackage>(
	packages: readonly T[],
	dependencyNames: (entry: T) => string[] = (entry) =>
		Object.keys({ ...entry.dependencies, ...entry.devDependencies }),
): T[] {
	const byName = new Map(packages.map((entry) => [entry.name, entry]));
	if (byName.size !== packages.length) throw new Error("Duplicate workspace package names");
	const ordered: T[] = [];
	const visiting = new Set<string>();
	const visited = new Set<string>();
	function visit(entry: T) {
		if (visited.has(entry.name)) return;
		if (visiting.has(entry.name)) throw new Error(`Circular dependency: ${entry.name}`);
		visiting.add(entry.name);
		for (const name of dependencyNames(entry)) {
			const dependency = byName.get(name);
			if (dependency) visit(dependency);
		}
		visiting.delete(entry.name);
		visited.add(entry.name);
		ordered.push(entry);
	}
	for (const entry of packages) visit(entry);
	return ordered;
}

/** @internal */
export function isInside(parent: string, candidate: string): boolean {
	const relative = path.relative(parent, candidate);
	return (
		relative === "" ||
		(!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))
	);
}
