import { hash } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	renameSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";
import { stringify } from "yaml";
import { run } from "./command.js";
import { loadWorkspaceComposition, standalonePackages } from "./composition.js";
import { coreEnvironment, prepareCheckout } from "./core-checkout.js";
import {
	isInside,
	packageDirectory,
	readJson,
	type WorkspacePackage,
	workspacePackages,
} from "./workspace.js";

const scope = "@leitwerk-dev";

/** @internal */
export interface DevelopmentOptions {
	workspaceRoot?: string;
	compositionPath?: string;
	checkout?: string;
	repository?: string;
	revision?: string;
}

interface Selection {
	mode: "release" | "local" | "switching";
	checkout?: string;
	privateLock?: string;
	publicLock?: string;
}

export function workspaceRoot(options: DevelopmentOptions): string {
	return realpathSync(path.resolve(options.workspaceRoot ?? process.cwd()));
}

export function compositionPath(options: DevelopmentOptions): string {
	return path.resolve(
		workspaceRoot(options),
		options.compositionPath ?? "leitwerk.composition.yaml",
	);
}

function statePath(root: string) {
	return path.join(root, ".leitwerk", "development.json");
}

function lockHashes(root: string, checkout: string) {
	const digest = (dir: string) => hash("sha256", readFileSync(path.join(dir, "package-lock.json")));
	return { privateLock: digest(root), publicLock: digest(checkout) };
}

function readSelection(root: string): Selection {
	const file = statePath(root);
	if (!existsSync(file)) return { mode: "release" };
	const state = readJson<Selection>(file);
	if (!state || !["release", "local", "switching"].includes(state.mode))
		throw new Error("Invalid development selection; run core:use-local or core:use-release");
	return state;
}

function writeSelection(root: string, state: Selection) {
	const file = statePath(root);
	mkdirSync(path.dirname(file), { recursive: true });
	writeFileSync(`${file}.tmp`, `${JSON.stringify(state, null, 2)}\n`);
	renameSync(`${file}.tmp`, file);
}

export function assertSelection(
	options: DevelopmentOptions,
	purpose: "build" | "dependencies" = "dependencies",
) {
	const root = workspaceRoot(options);
	const selection = readSelection(root);
	if (selection.mode === "switching")
		throw new Error("Dependency switch did not finish. Rerun core:use-local or core:use-release.");
	if (selection.mode === "local") {
		const checkout = realpathSync(selection.checkout ?? path.join(root, ".leitwerk-base"));
		const { privateLock, publicLock } = lockHashes(root, checkout);
		if (selection.privateLock !== privateLock || selection.publicLock !== publicLock)
			throw new Error("Dependencies changed. Run core:use-local again.");
		return loadLocalSelection(options, root, checkout);
	}
	// Release status must still work when fixing an invalid development manifest.
	const manifest = compositionPath(options);
	const input =
		purpose === "build" && (options.compositionPath !== undefined || existsSync(manifest))
			? loadWorkspaceComposition(manifest)
			: undefined;
	const packages = standalonePackages(input?.packages ?? workspacePackages(root));
	assertReleasedPackages(root, input?.workspaceRoot, packages);
	return { mode: "release", input, packages } as const;
}

function consumerDirectories(root: string, workspace: string, packages: WorkspacePackage[]) {
	const consumers = new Set([root, workspace, ...packages.map((entry) => entry.dir)]);
	if (workspace !== root) for (const entry of workspacePackages(root)) consumers.add(entry.dir);
	return consumers;
}

function assertReleasedPackages(
	root: string,
	workspace = root,
	packages = workspacePackages(root),
) {
	for (const consumer of consumerDirectories(root, workspace, packages)) {
		const manifest = readJson(path.join(consumer, "package.json"));
		for (const name of Object.keys({ ...manifest.dependencies, ...manifest.devDependencies })) {
			if (!name.startsWith(`${scope}/`)) continue;
			const installed = packageDirectory(name, consumer);
			if (
				!isInside(path.join(root, "node_modules"), installed) &&
				!isInside(path.join(workspace, "node_modules"), installed) &&
				!isInside(path.join(consumer, "node_modules"), installed)
			)
				throw new Error(`${name} is linked to source in release mode. Run core:use-release.`);
		}
	}
}

function loadLocalSelection(
	options: DevelopmentOptions,
	root: string,
	checkout: string,
	released: string[] = [],
) {
	const input = loadWorkspaceComposition(compositionPath(options));
	const sources = workspacePackages(checkout);
	if (!sources.length || sources.some(({ name }) => !name.startsWith(`${scope}/`)))
		throw new Error(`Expected core workspaces under ${scope} in ${checkout}`);
	const entries = new Set(released);
	const consumers = consumerDirectories(root, input.workspaceRoot, [...input.packages, ...sources]);
	consumers.add(checkout);
	for (const consumer of consumers) {
		const installed = path.join(consumer, "node_modules", scope);
		if (existsSync(installed)) {
			for (const entry of readdirSync(installed)) entries.add(entry);
		}
		for (const source of sources) {
			if (packageDirectory(source.name, consumer) !== source.dir)
				throw new Error(
					`${source.name} does not resolve to local source from ${consumer}. Run core:use-local again.`,
				);
		}
	}
	const names = new Set(sources.map(({ name }) => name));
	for (const entry of entries) {
		const name = `${scope}/${entry}`;
		if (!names.has(name))
			throw new Error(`Core checkout does not provide ${name}. Check the selected revision.`);
	}
	return { mode: "local", checkout, input } as const;
}

export function localComposition(
	root: string,
	{ checkout, input }: ReturnType<typeof loadLocalSelection>,
) {
	const file = path.join(root, ".leitwerk", "development.composition.yaml");
	mkdirSync(path.dirname(file), { recursive: true });
	writeFileSync(
		file,
		stringify({
			version: 1,
			leitwerk: { root: checkout },
			workspace_root: input.workspaceRoot,
			runtime_config: input.runtimeConfigPath,
			extensions: input.extensionDirs,
			test_roots: input.testRoots,
			...(Object.keys(input.sandboxes).length ? { sandboxes: input.sandboxes } : {}),
		}),
	);
	return file;
}

// npm can retain a link in the lock even after a file: dependency is replaced.
// Reject it before npm ci can install dependencies into a separate checkout.
function checkConsumerLock(root: string) {
	const lock = readJson<{ packages?: Record<string, { link?: boolean }> }>(
		path.join(root, "package-lock.json"),
	);
	for (const [location, entry] of Object.entries(lock.packages ?? {})) {
		if (entry.link && /(^|\/)node_modules\/@leitwerk-dev\/[^/]+$/.test(location))
			throw new Error(
				`Unexpected link at ${location}. Use released Leitwerk packages and regenerate package-lock.json.`,
			);
	}
}

function activateLocal(options: DevelopmentOptions, root: string, checkout: string) {
	const modules = path.join(root, "node_modules");
	const installed = path.join(modules, scope);
	const local = path.join(checkout, "node_modules", scope);
	const hadRelease = existsSync(installed);
	const released = hadRelease ? readdirSync(installed) : [];

	// npm already linked core's workspace packages. Switch the whole scope only
	// after building, so the installed CLI stays usable if the build fails.
	mkdirSync(modules, { recursive: true });
	const previous = path.join(modules, ".leitwerk-release");
	const launcher = path.join(modules, ".bin/leitwerk-dev");
	const savedLauncher = path.join(previous, ".launcher");
	const ownsLauncher =
		hadRelease &&
		lstatSync(launcher, { throwIfNoEntry: false })?.isSymbolicLink() &&
		path.resolve(path.dirname(launcher), readlinkSync(launcher)) ===
			path.join(installed, "dev-tools/dist/cli.js");
	if (hadRelease) renameSync(installed, previous);
	try {
		// npm's bin link would otherwise switch the selector itself to a different
		// version, or break core:use-release if the checkout disappeared.
		if (ownsLauncher) {
			renameSync(launcher, savedLauncher);
			symlinkSync("../.leitwerk-release/dev-tools/dist/cli.js", launcher);
		}
		symlinkSync(path.relative(modules, local), installed, "dir");
		localComposition(root, loadLocalSelection(options, root, checkout, released));
		writeSelection(root, { mode: "local", checkout, ...lockHashes(root, checkout) });
	} catch (error) {
		if (lstatSync(installed, { throwIfNoEntry: false })?.isSymbolicLink()) unlinkSync(installed);
		if (ownsLauncher && lstatSync(savedLauncher, { throwIfNoEntry: false }))
			renameSync(savedLauncher, launcher);
		if (hadRelease) renameSync(previous, installed);
		throw error;
	}
}

const install = (cwd: string, env = process.env) =>
	run("npm", ["ci", "--include=dev", "--no-audit", "--no-fund"], { cwd, env });

export async function useLocal(options: DevelopmentOptions): Promise<void> {
	const root = workspaceRoot(options);
	const retained = readSelection(root).checkout;
	const directory = path.resolve(root, options.checkout ?? retained ?? ".leitwerk-base");
	checkConsumerLock(root);
	const checkout = await prepareCheckout(root, directory, options);
	writeSelection(root, { mode: "switching", checkout });
	await install(root);
	const env = coreEnvironment();
	await install(checkout, env);
	await run("npm", ["run", "build"], { cwd: checkout, env });
	await run("npm", ["run", "--if-present", "build:ext-ui"], { cwd: checkout, env });
	activateLocal(options, root, checkout);
	console.info(`Using local core at ${checkout}. Its branch and edits are preserved.`);
}

export async function useRelease(options: DevelopmentOptions): Promise<void> {
	const root = workspaceRoot(options);
	const checkout = readSelection(root).checkout;
	checkConsumerLock(root);
	writeSelection(root, { mode: "switching", checkout });
	await install(root);
	assertReleasedPackages(root);
	writeSelection(root, { mode: "release", checkout });
	console.info("Using released npm packages. The core checkout and branches are retained.");
}
