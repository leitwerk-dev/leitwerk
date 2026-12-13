import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import {
	CompilerState,
	Extractor,
	ExtractorConfig,
	ExtractorLogLevel,
} from "@microsoft/api-extractor";
import { listWorkspacePackageDirs, type PackageManifest, readJson } from "./workspace.js";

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

function resolveTypesCondition(value: unknown): string | undefined {
	if (typeof value === "string") {
		return /\.d\.[cm]?ts$/.test(value) ? value : undefined;
	}
	if (!value || typeof value !== "object") return undefined;
	const conditions = value as Record<string, unknown>;
	if ("types" in conditions) {
		const target = resolveTypesCondition(conditions.types);
		if (target) return target;
	}
	for (const key of ["import", "default", "require"]) {
		if (key in conditions) {
			const target = resolveTypesCondition(conditions[key]);
			if (target) return target;
		}
	}
	return undefined;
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
				: { ".": rawExports ?? manifest.types };

		for (const [subpath, value] of Object.entries(exportMap)) {
			const target = resolveTypesCondition(value);
			if (!target) continue;
			const specifier = manifest.name + (subpath === "." ? "" : subpath.slice(1));
			if (target.includes("*")) {
				const [before, after] = path.resolve(folder, target).split("*");
				for (const file of walkDeclarationFiles(path.dirname(before))) {
					if (
						file.startsWith(before) &&
						file.endsWith(after) &&
						!/\.(test|integration\.test)\./.test(file)
					) {
						entries.push({
							specifier: specifier.replace(
								"*",
								file.slice(before.length, file.length - after.length),
							),
							folder,
							manifestPath,
							dtsPath: file,
						});
					}
				}
			} else {
				entries.push({
					specifier,
					folder,
					manifestPath,
					dtsPath: path.resolve(folder, target),
				});
			}
		}
	}

	return entries;
}

function prepareExtractorConfig(entry: TypedEntryPoint): ExtractorConfig {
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
					"ae-extra-release-tag": { logLevel: ExtractorLogLevel.Error },
				},
				tsdocMessageReporting: { default: { logLevel: ExtractorLogLevel.None } },
			},
		},
		configObjectFullPath: undefined,
		packageJsonFullPath: entry.manifestPath,
	});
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

	for (const entry of entries) {
		if (!existsSync(entry.dtsPath)) {
			diagnostics.push(
				`${entry.specifier}: missing declaration ${path.relative(resolvedRoot, entry.dtsPath)} (build declarations first)`,
			);
			continue;
		}
		prepared.push({ entry, config: prepareExtractorConfig(entry) });
	}

	if (prepared.length === 0) {
		return diagnostics;
	}

	const state = CompilerState.create(prepared[0].config, {
		additionalEntryPoints: prepared.map((item) => item.config.mainEntryPointFilePath),
	});

	for (const { entry, config } of prepared) {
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
