import { existsSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { parseArgs } from "node:util";
import {
	CompilerState,
	Extractor,
	ExtractorConfig,
	ExtractorLogLevel,
} from "@microsoft/api-extractor";
import type ts from "typescript";
import { listWorkspacePackageDirs, type PackageManifest, readJson } from "./workspace.js";

// Node kinds must match the TypeScript version that created Extractor's program.
const compiler: typeof ts = createRequire(import.meta.resolve("@microsoft/api-extractor"))(
	"typescript",
);

interface ExportManifest extends PackageManifest {
	exports?: unknown;
	types?: string;
}

interface TypedEntryPoint {
	specifier: string;
	folder: string;
	manifestPath: string;
	dtsPath: string;
}

const IGNORED_DIRS = new Set(["node_modules", ".git", ".turbo", ".cache", "coverage"]);

function walkDeclarationFiles(dir: string): string[] {
	if (!existsSync(dir)) return [];
	return readdirSync(dir, { withFileTypes: true })
		.flatMap((entry) => {
			if (IGNORED_DIRS.has(entry.name) || entry.isSymbolicLink()) return [];
			const filePath = path.join(dir, entry.name);
			return entry.isDirectory() ? walkDeclarationFiles(filePath) : [filePath];
		})
		.sort();
}

function declarationTargets(value: unknown): string[] {
	if (typeof value === "string") return /\.d\.[cm]?ts$/.test(value) ? [value] : [];
	if (!value || typeof value !== "object") return [];
	return Object.values(value).flatMap(declarationTargets);
}

function discoverTypedEntryPoints(root: string): TypedEntryPoint[] {
	const dirs = [
		...new Set([path.resolve(root), ...listWorkspacePackageDirs(root).map((d) => path.resolve(d))]),
	];
	const entries: TypedEntryPoint[] = [];

	for (const folder of dirs) {
		const manifestPath = path.join(folder, "package.json");
		if (!existsSync(manifestPath)) continue;
		const manifest = readJson<ExportManifest>(manifestPath);
		if (!manifest.name) continue;

		const rawExports = manifest.exports;
		const exportMap: Record<string, unknown> =
			typeof rawExports === "object" &&
			rawExports !== null &&
			Object.keys(rawExports).some((k) => k === "." || k.startsWith("./"))
				? (rawExports as Record<string, unknown>)
				: { ".": rawExports };
		if (manifest.types) exportMap["."] = [manifest.types, exportMap["."]];

		for (const [subpath, value] of Object.entries(exportMap)) {
			const specifier = manifest.name + (subpath === "." ? "" : subpath.slice(1));
			for (const target of new Set(declarationTargets(value))) {
				const dtsPath = path.resolve(folder, target);
				if (target.includes("*")) {
					const [before, after] = dtsPath.split("*");
					const base = before.endsWith(path.sep) ? before : path.dirname(before);
					const matches = walkDeclarationFiles(base).filter(
						(file) => file.startsWith(before) && file.endsWith(after),
					);
					for (const file of matches) {
						const match = file.slice(before.length, file.length - after.length);
						entries.push({
							specifier: specifier.replace("*", match),
							folder,
							manifestPath,
							dtsPath: file,
						});
					}
					if (matches.length) continue;
				}
				// Keep unmatched patterns so the same missing-build diagnostic applies.
				entries.push({ specifier, folder, manifestPath, dtsPath });
			}
		}
	}

	return entries;
}

function prepareExtractorConfig(
	entry: TypedEntryPoint,
	paths: Record<string, string[]>,
): ExtractorConfig {
	return ExtractorConfig.prepare({
		configObject: {
			projectFolder: entry.folder,
			mainEntryPointFilePath: entry.dtsPath,
			compiler: {
				overrideTsconfig: {
					compilerOptions: {
						target: "ES2022",
						module: "NodeNext",
						moduleResolution: "NodeNext",
						paths,
						skipLibCheck: true,
						strict: true,
						esModuleInterop: true,
					},
					files: [entry.dtsPath],
				},
			},
			apiReport: { enabled: false },
			dtsRollup: { enabled: false },
			tsdocMetadata: { enabled: false },
			docModel: { enabled: false },
			messages: {
				compilerMessageReporting: { default: { logLevel: ExtractorLogLevel.Error } },
				extractorMessageReporting: {
					default: { logLevel: ExtractorLogLevel.None },
					"ae-missing-release-tag": { logLevel: ExtractorLogLevel.Error },
					"ae-incompatible-release-tags": { logLevel: ExtractorLogLevel.Error },
					"ae-different-release-tags": { logLevel: ExtractorLogLevel.Error },
					"ae-internal-mixed-release-tag": { logLevel: ExtractorLogLevel.Error },
					"ae-extra-release-tag": { logLevel: ExtractorLogLevel.Error },
				},
				tsdocMessageReporting: { default: { logLevel: ExtractorLogLevel.None } },
			},
		},
		configObjectFullPath: undefined,
		packageJsonFullPath: entry.manifestPath,
	});
}

// Extractor permits preview tags, exempts synthetic defaults and only compares
// release tags for references exported from the same entry point.
function checkEntryPolicy(program: ts.Program, entry: TypedEntryPoint): string[] {
	const checker = program.getTypeChecker();
	const file = program.getSourceFile(entry.dtsPath);
	const module = file && checker.getSymbolAtLocation(file);
	if (!module) return [];
	const diagnostics = new Set<string>();
	const resolve = (symbol: ts.Symbol) =>
		symbol.flags & compiler.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
	const exports = checker.getExportsOfModule(module);
	const local = new Set(exports.map(resolve));
	const tags = (symbol: ts.Symbol) => symbol.getJsDocTags(checker).map((tag) => tag.name);

	for (const binding of exports) {
		const symbol = resolve(binding);
		const release = tags(symbol);
		const label = `${entry.specifier}#${binding.name}`;
		if (
			release.includes("alpha") ||
			release.includes("beta") ||
			(binding.name === "default" && !release.includes("internal") && !release.includes("public"))
		) {
			diagnostics.add(`${label}: expected @public or @internal`);
		}
		for (const decl of binding.declarations ?? []) {
			if (!compiler.isExportSpecifier(decl)) continue;
			for (const tag of compiler.getJSDocTags(decl.parent.parent)) {
				const name = tag.tagName.text;
				if ((name === "public" || name === "internal") && !release.includes(name)) {
					diagnostics.add(`${label}: conflicting re-export annotation @${name}`);
				}
			}
		}
		if (!release.includes("public")) continue;
		function checkSignature(node: ts.Node): void {
			if (compiler.getJSDocTags(node).some((tag) => tag.tagName.text === "internal")) return;
			if (
				compiler.canHaveModifiers(node) &&
				compiler
					.getModifiers(node)
					?.some((modifier) => modifier.kind === compiler.SyntaxKind.PrivateKeyword)
			)
				return;
			if (compiler.isIdentifier(node)) {
				const ref = checker.getSymbolAtLocation(node);
				if (!ref) return;
				const target = resolve(ref);
				if (!local.has(target) && tags(target).includes("internal")) {
					diagnostics.add(`${label}: public signature references @internal ${target.name}`);
				}
			} else {
				node.forEachChild(checkSignature);
			}
		}
		for (const decl of symbol.declarations ?? []) checkSignature(decl);
	}
	return [...diagnostics];
}

/** Validate `@public` / `@internal` release tags across built declaration entry points. @internal */
export function checkApi(root: string): string[] {
	const resolvedRoot = path.resolve(root);
	const entries = discoverTypedEntryPoints(resolvedRoot);
	if (entries.length === 0) {
		return [
			"No typed package entry points found; add package.json exports with types conditions and build declarations first.",
		];
	}

	const diagnostics: string[] = [];
	const prepared: Array<{ entry: TypedEntryPoint; config: ExtractorConfig }> = [];

	// Link uninstalled workspace siblings. Let NodeNext select the correct
	// import/require condition when a specifier has multiple declaration targets.
	const paths: Record<string, string[]> = Object.create(null);
	for (const { specifier, dtsPath } of entries) {
		paths[specifier] ??= [];
		paths[specifier].push(dtsPath);
	}
	for (const specifier of Object.keys(paths)) {
		if (paths[specifier].length > 1) delete paths[specifier];
	}
	for (const entry of entries) {
		if (!existsSync(entry.dtsPath)) {
			diagnostics.push(
				`${entry.specifier}: missing declaration ${path.relative(resolvedRoot, entry.dtsPath)} (build declarations first)`,
			);
			continue;
		}
		prepared.push({ entry, config: prepareExtractorConfig(entry, paths) });
	}

	if (prepared.length === 0) {
		return diagnostics;
	}

	const state = CompilerState.create(prepared[0].config, {
		additionalEntryPoints: prepared.map((item) => item.config.mainEntryPointFilePath),
	});

	for (const { entry, config } of prepared) {
		diagnostics.push(...checkEntryPolicy(state.program as ts.Program, entry));
		const entryErrors: string[] = [];
		const result = Extractor.invoke(config, {
			localBuild: true,
			compilerState: state,
			showVerboseMessages: false,
			messageCallback(message) {
				message.handled = true;
				if (message.logLevel !== ExtractorLogLevel.Error) return;
				const location = message.sourceFilePath
					? ` (${path.relative(resolvedRoot, message.sourceFilePath)}${
							message.sourceFileLine ? `:${message.sourceFileLine}` : ""
						})`
					: "";
				entryErrors.push(`${entry.specifier}: ${message.messageId}: ${message.text}${location}`);
			},
		});
		if (entryErrors.length > 0) {
			diagnostics.push(...entryErrors);
		} else if (!result.succeeded) {
			diagnostics.push(`${entry.specifier}: API Extractor check failed`);
		}
	}

	return diagnostics;
}

/** CLI entry point for `leitwerk-dev api:check`. @internal */
export function runApiCheckCli(args: string[]): void {
	const { values } = parseArgs({
		args,
		options: {
			workspace: { type: "string" },
			built: { type: "boolean" },
			help: { type: "boolean", short: "h" },
		},
	});
	if (values.help) {
		console.info(
			"Usage: leitwerk-dev api:check [--workspace PATH] [--built]\nChecks @public and @internal release tags across built declaration exports.",
		);
		return;
	}
	const root = path.resolve(values.workspace ?? process.cwd());
	const diagnostics = checkApi(root);
	if (diagnostics.length > 0) throw new Error(diagnostics.join("\n"));
	console.info("API classification is valid.");
}
