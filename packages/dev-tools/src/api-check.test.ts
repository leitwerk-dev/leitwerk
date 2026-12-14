import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";
import { checkApi } from "./api-check.js";

const dirs: string[] = [];

function createWorkspaceFixture(files: Record<string, string>): string {
	const dir = mkdtempSync(path.join(tmpdir(), "leitwerk-api-"));
	dirs.push(dir);
	for (const [file, text] of Object.entries(files)) {
		mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
		writeFileSync(path.join(dir, file), text);
	}
	return dir;
}

function emitDeclarations(root: string, entryPoints: string[]): void {
	const program = ts.createProgram(
		entryPoints.map((entry) => path.join(root, entry)),
		{
			declaration: true,
			emitDeclarationOnly: true,
			outDir: path.join(root, "dist"),
			rootDir: path.join(root, "src"),
			skipLibCheck: true,
			strict: true,
			target: ts.ScriptTarget.ESNext,
			module: ts.ModuleKind.NodeNext,
			moduleResolution: ts.ModuleResolutionKind.NodeNext,
		},
	);
	const result = program.emit();
	expect(result.emitSkipped).toBe(false);
}

const packageManifest = (name: string) =>
	JSON.stringify({
		name,
		version: "0.1.0",
		type: "module",
		exports: {
			".": {
				source: "./src/index.ts",
				types: "./dist/index.d.ts",
			},
		},
	});

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("API classification (API Extractor)", () => {
	it("accepts @public and @internal exports, member overrides, and inferred object literals", () => {
		const root = createWorkspaceFixture({
			"package.json": packageManifest("@example/sdk"),
			"src/index.ts": `
/** @public */
export interface Contract {
  /** @public */
  supported(value: string): string;
  /** @internal */
  internalMethod(): void;
}
/** @public */
export function buildSummary() {
  return { ok: true, count: 1 };
}
/** @internal */
export function helper(value: string): string {
  return value;
}
`,
		});
		emitDeclarations(root, ["src/index.ts"]);

		expect(checkApi(root)).toEqual([]);
	});

	it("rejects missing release tags, conflicting tags, and @public signatures referencing @internal types", () => {
		const root = createWorkspaceFixture({
			"package.json": packageManifest("@example/sdk"),
			"src/index.ts": `
/** @internal */
export interface InternalDetail {
  value: string;
}
/** @public */
export interface Contract {
  used(): InternalDetail;
  /** @internal */
  internalMethod(): InternalDetail;
}
/** @public @internal */
export function conflicting(): void {}
export function untagged(): void {}
`,
		});
		emitDeclarations(root, ["src/index.ts"]);

		const diagnostics = checkApi(root).join("\n");
		expect(diagnostics).toContain("ae-incompatible-release-tags");
		expect(diagnostics).toContain("ae-extra-release-tag");
		expect(diagnostics).toContain("ae-missing-release-tag");
	});

	it("checks every declaration target and reports unmatched wildcard exports", () => {
		const root = createWorkspaceFixture({
			"package.json": JSON.stringify({
				name: "@example/dual",
				type: "module",
				types: "./dist/index.d.ts",
				exports: {
					".": "./dist/index.js",
					"./feature": {
						import: { types: "./dist/feature.d.mts" },
						require: { types: "./dist/feature.d.cts" },
					},
					"./plugins/*": { types: "./dist/plugins/*.d.ts" },
				},
			}),
			"dist/index.d.ts": "export interface Root {}",
			"dist/feature.d.mts": "export interface Modern {}",
			"dist/feature.d.cts": "export interface Legacy {}",
		});

		const diagnostics = checkApi(root).join("\n");
		expect(diagnostics).toContain("Root");
		expect(diagnostics).toContain("Modern");
		expect(diagnostics).toContain("Legacy");
		expect(diagnostics).toContain("@example/dual/plugins/*: missing declaration");
	});

	it("rejects unsupported, conflicting and missing classifications in emitted exports", () => {
		const root = createWorkspaceFixture({
			"package.json": packageManifest("@example/sdk"),
			"dist/index.d.ts": `
/** @beta */
export interface Preview {}
/** @alpha */
export interface Experimental {}
/** @public */
export interface Merged { a: string }
/** @internal */
export interface Merged { b: number }
declare const _default: string;
export default _default;
/** @internal */
export { Shared as Renamed } from "./shared.js";
`,
			"dist/shared.d.ts": "/** @public */ export interface Shared {}",
		});
		const diagnostics = checkApi(root).join("\n");
		expect(diagnostics).toContain("Preview");
		expect(diagnostics).toContain("Experimental");
		expect(diagnostics).toContain("Merged");
		expect(diagnostics).toContain("default");
		expect(diagnostics).toContain("Renamed");
	});

	it("rejects internal supporting types outside the entry point, including workspace imports", () => {
		const root = createWorkspaceFixture({
			"package.json": JSON.stringify({
				name: "@example/root",
				workspaces: ["packages/*"],
			}),
			"packages/lib/package.json": packageManifest("@example/lib"),
			"packages/lib/dist/index.d.ts": `
/** @internal */
export interface PrivateDetail {}
/** @internal */
export interface AllowedOnInternalMember {}
`,
			"packages/sdk/package.json": packageManifest("@example/sdk"),
			"packages/sdk/dist/index.d.ts": `
import type { PrivateDetail, AllowedOnInternalMember } from "@example/lib";
/** @internal */
interface LocalDetail { value: string }
/** @public */
export interface Contract {
  local(): LocalDetail;
  remote(): PrivateDetail;
  /** @internal */
  safe(): AllowedOnInternalMember;
}
export {};
`,
		});
		const diagnostics = checkApi(root).join("\n");
		expect(diagnostics).toContain("LocalDetail");
		expect(diagnostics).toContain("PrivateDetail");
		expect(diagnostics).not.toContain("AllowedOnInternalMember");
	});

	it("reports missing declaration files when dist/*.d.ts has not been emitted", () => {
		const root = createWorkspaceFixture({
			"package.json": packageManifest("@example/sdk"),
			"src/index.ts": "/** @public */ export function ok(): void {}\n",
		});

		const diagnostics = checkApi(root).join("\n");
		expect(diagnostics).toContain("@example/sdk: missing declaration dist/index.d.ts");
	});

	it("validates workspace child packages cleanly", () => {
		const root = createWorkspaceFixture({
			"package.json": JSON.stringify({
				name: "@example/root",
				private: true,
				workspaces: ["packages/*"],
			}),
			"packages/child/package.json": packageManifest("@example/child"),
			"packages/child/src/index.ts": `
/** @public */
export interface Shared {
  /** @internal */
  hidden: string;
}
`,
		});
		emitDeclarations(path.join(root, "packages/child"), ["src/index.ts"]);

		expect(checkApi(root)).toEqual([]);
	});
});
