import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { testWorkspace } from "../packages/dev-tools/test-workspace.ts";
import { loadDevelopmentComposition } from "./development-composition.js";

describe("development composition", () => {
	it("uses the executing checkout with installed extension package names", () => {
		const { root, json: writeJson } = testWorkspace();
		const checkout = path.join(root, "core");
		const extension = path.join(root, "node_modules/@example/extension");
		mkdirSync(checkout, { recursive: true });
		mkdirSync(extension, { recursive: true });
		writeJson(path.join(root, "package.json"), { private: true, workspaces: [] });
		writeJson(path.join(extension, "package.json"), {
			name: "@example/extension",
			exports: { ".": "./dist/index.js" },
		});
		writeFileSync(path.join(root, "leitwerk.yaml"), "{}");
		const manifest = path.join(root, "composition.yaml");
		writeFileSync(
			manifest,
			'version: 1\nruntime_config: ./leitwerk.yaml\nextensions: ["@example/extension"]\n',
		);
		const composition = loadDevelopmentComposition(manifest, checkout);
		expect(composition.leitwerkRoot).toBe(realpathSync(checkout));
		expect(composition.extensionDirs).toEqual([realpathSync(extension)]);
		expect(composition.externalPackages).toEqual([]);
		writeFileSync(
			manifest,
			'version: 1\nruntime_config: ./leitwerk.yaml\nextensions: ["@example/missing"]\n',
		);
		expect(() => loadDevelopmentComposition(manifest, checkout)).toThrow(/is not installed/);
	});

	it("resolves external workspace packages, extensions, config, and test roots", () => {
		const { root, json: writeJson } = testWorkspace();
		const leitwerkRoot = path.join(root, "leitwerk");
		const privateRoot = path.join(root, "private");
		const extensionDir = path.join(privateRoot, "extensions", "foo");
		const packageDir = path.join(privateRoot, "packages", "bar");
		const testsDir = path.join(privateRoot, "tests");
		for (const dir of [leitwerkRoot, extensionDir, packageDir, testsDir]) {
			mkdirSync(dir, { recursive: true });
		}
		writeJson(path.join(leitwerkRoot, "package.json"), { name: "leitwerk", private: true });
		writeJson(path.join(privateRoot, "package.json"), {
			name: "private",
			private: true,
			workspaces: ["packages/*", "extensions/*", "../leitwerk/packages/*"],
		});
		writeJson(path.join(extensionDir, "package.json"), {
			name: "@private/foo",
			scripts: { build: "tsup" },
			leitwerk: { extension: { source: "./src/index.ts", import: "./dist/index.js" } },
		});
		writeJson(path.join(packageDir, "package.json"), { name: "@private/bar" });
		writeFileSync(path.join(privateRoot, "leitwerk.yaml"), "extension_loading:\n  sources: []\n");
		writeFileSync(
			path.join(privateRoot, "leitwerk.composition.yaml"),
			[
				"version: 1",
				"leitwerk:",
				"  root: ../leitwerk",
				"workspace_root: .",
				"runtime_config: ./leitwerk.yaml",
				"extensions:",
				"  - ./extensions/foo",
				"test_roots:",
				"  - ./tests",
			].join("\n"),
		);

		const composition = loadDevelopmentComposition(
			path.join(privateRoot, "leitwerk.composition.yaml"),
			leitwerkRoot,
		);

		expect(composition.extensionDirs).toEqual([realpathSync(extensionDir)]);
		expect(composition.testRoots).toEqual([realpathSync(testsDir)]);
		expect(composition.externalPackages.map((entry) => entry.name)).toEqual([
			"@private/bar",
			"@private/foo",
		]);
		expect(composition.externalPackages[1]).toMatchObject({
			scripts: { build: "tsup" },
			leitwerk: { extension: { source: "./src/index.ts", import: "./dist/index.js" } },
		});
		writeJson(path.join(packageDir, "package.json"), { name: "@private/foo" });
		expect(() => loadDevelopmentComposition(composition.manifestPath, leitwerkRoot)).toThrow(
			"duplicate package '@private/foo'",
		);
	});

	it("resolves named sandbox entries relative to the manifest", () => {
		const { root, json: writeJson } = testWorkspace();
		mkdirSync(path.join(root, "sandbox"), { recursive: true });
		writeJson(path.join(root, "package.json"), { private: true, workspaces: [] });
		writeFileSync(path.join(root, "leitwerk.yaml"), "{}");
		writeFileSync(path.join(root, "sandbox", "composition.ts"), "export default () => ({});\n");
		const manifest = path.join(root, "composition.yaml");
		const write = (sandboxes: string) =>
			writeFileSync(manifest, `version: 1\nruntime_config: ./leitwerk.yaml\n${sandboxes}`);
		write("sandboxes:\n  local-demo: ./sandbox/composition.ts\n");
		expect(loadDevelopmentComposition(manifest, root).sandboxes).toEqual({
			"local-demo": realpathSync(path.join(root, "sandbox", "composition.ts")),
		});
		write("sandboxes:\n  Demo: ./sandbox/composition.ts\n");
		expect(() => loadDevelopmentComposition(manifest, root)).toThrow(/lowercase kebab-case/);
		write("sandboxes:\n  demo: ./sandbox/missing.ts\n");
		expect(() => loadDevelopmentComposition(manifest, root)).toThrow(/does not exist/);
		write("sandboxes: [./sandbox/composition.ts]\n");
		expect(() => loadDevelopmentComposition(manifest, root)).toThrow(/map names/);
	});

	it("rejects a composition targeting another Leitwerk checkout", () => {
		const { root, json: writeJson } = testWorkspace();
		for (const dir of ["leitwerk-a", "leitwerk-b", "private", "private/tests"]) {
			mkdirSync(path.join(root, dir), { recursive: true });
		}
		writeJson(path.join(root, "private", "package.json"), { private: true, workspaces: [] });
		writeFileSync(
			path.join(root, "private", "leitwerk.yaml"),
			"extension_loading:\n  sources: []\n",
		);
		writeFileSync(
			path.join(root, "private", "composition.yaml"),
			"version: 1\nleitwerk:\n  root: ../leitwerk-a\nruntime_config: ./leitwerk.yaml\n",
		);

		expect(() =>
			loadDevelopmentComposition(
				path.join(root, "private", "composition.yaml"),
				path.join(root, "leitwerk-b"),
			),
		).toThrow(/targets Leitwerk checkout/);
	});
});
