import { mkdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { loadConfig } from "@leitwerk-dev/server";
import { describe, expect, it } from "vitest";
import { testWorkspace } from "../test-workspace.js";
import { buildExtensionBundle } from "./bundle.js";
import { checkExtensionBundle, runBundleCheckCli } from "./bundle-check.js";

async function fixture(options: { missingResource?: boolean; source?: string } = {}) {
	const { root, json } = testWorkspace();
	await mkdir(path.join(root, "extension", "dist"), { recursive: true });
	await symlink(path.resolve("node_modules"), path.join(root, "node_modules"));
	json("package.json", { name: "fixture", workspaces: [] });
	await writeFile(
		path.join(root, "config.yaml"),
		"storage: { sqlite_path: live.sqlite }\npi:\n  default_model_profile: test\n  model_profiles:\n    - { id: test, provider: test, model_id: test }\n",
	);
	json("extension/package.json", {
		name: "@example/path-extension",
		version: "1.0.0",
		type: "module",
		dependencies: { "@leitwerk-dev/test-support": "*" },
		files: ["dist/**"],
		leitwerk: {
			extension: { import: "./dist/index.js" },
			pi: { resources: { prompts: [options.missingResource ? "unpacked.txt" : "dist"] } },
		},
	});
	await writeFile(
		path.join(root, "extension", "dist", "index.js"),
		options.source ??
			`import { fixtureModelProviders } from '@leitwerk-dev/test-support';
export default { manifest: { id: 'x', version: '1' }, modelProviders: fixtureModelProviders({ id: 'test', modelId: 'test' }) };`,
	);
	await writeFile(path.join(root, "extension", "unpacked.txt"), "not published");
	const check = (output: string) =>
		runBundleCheckCli([output, "--config", path.join(root, "config.yaml")]);
	await writeFile(path.join(root, "live.sqlite"), "not a SQLite database");
	await writeFile(
		path.join(root, "composition.yaml"),
		"version: 1\nworkspace_root: .\nruntime_config: config.yaml\nextensions:\n  - ./extension\n",
	);
	return { root, check, composition: path.join(root, "composition.yaml") };
}

describe("extension bundles", () => {
	it("allows separate installations of the same host version but rejects mismatched versions", async () => {
		const { root, json } = testWorkspace();
		json("package.json", {});
		json("manifest.yaml", {
			version: 1,
			runtime_config: "settings.yaml",
			extensions: ["./one", "./two"],
		});
		json("settings.yaml", {
			pi: {
				default_model_profile: "test",
				model_profiles: [{ id: "test", provider: "test", model_id: "test" }],
			},
		});
		const host = "@leitwerk-dev/process-sdk";
		const install = (dir: string, version: string) =>
			json(`${dir}/node_modules/${host}/package.json`, { name: host, version });
		for (const name of ["one", "two"]) {
			json(`${name}/package.json`, { name, version: "1.0.0", dependencies: { [host]: "*" } });
			install(name, "0.4.0");
		}
		const build = () =>
			buildExtensionBundle(path.join(root, "manifest.yaml"), path.join(root, "bundle"));
		expect((await build()).hostPackages).toEqual([{ name: host, version: "0.4.0" }]);
		install("two", "0.5.0");
		await expect(build()).rejects.toThrow("Conflicting host versions");
	});

	it("resolves nested dependencies of a named source and refuses incompatible flat installs", async () => {
		const { root, json } = testWorkspace();
		json("package.json", {});
		json("manifest.yaml", { version: 1, runtime_config: "settings/config.yaml" });
		const configure = (...sources: string[]) =>
			json("settings/config.yaml", {
				pi: {
					default_model_profile: "test",
					model_profiles: [{ id: "test", provider: "test", model_id: "test" }],
				},
				extension_loading: { sources: ["plugin", ...sources] },
			});
		const plugin = {
			name: "plugin",
			version: "1.0.0",
			dependencies: { helper: "^2" },
			optionalDependencies: { "missing-platform-helper": "*" },
		};
		json("node_modules/plugin/package.json", plugin);
		json("node_modules/plugin/node_modules/helper/package.json", {
			name: "helper",
			version: "2.0.0",
		});
		json("node_modules/helper/package.json", { name: "helper", version: "1.0.0" });
		json("other/package.json", { name: "other", version: "1.0.0", dependencies: { helper: "^1" } });
		const build = () =>
			buildExtensionBundle(path.join(root, "manifest.yaml"), path.join(root, "bundle"));
		configure(pathToFileURL(path.join(root, "node_modules/plugin/package.json")).href);
		const bundle = await build();
		expect(bundle.packages).toEqual([
			{ name: "helper", version: "2.0.0", path: "node_modules/helper" },
			{ name: "plugin", version: "1.0.0", path: "node_modules/plugin" },
		]);
		expect(JSON.stringify(bundle.sources)).not.toContain(root);
		configure("../other/package.json");
		await expect(build()).rejects.toThrow("Conflicting installed versions of helper");
		json("node_modules/plugin/package.json", {
			...plugin,
			dependencies: { "missing-library": "*" },
		});
		await expect(build()).rejects.toThrow("missing-library is not installed");
	});

	it("keeps installed host sources in configuration order and checks their versions", async () => {
		const input = await fixture();
		const output = path.join(input.root, "bundle");
		await writeFile(
			path.join(input.root, "config.yaml"),
			"extension_loading:\n  sources: ['@leitwerk-dev/example-provider']\n",
			{ flag: "a" },
		);
		// Use a private installation so no package is written through the fixture's node_modules link.
		const config = path.join(input.root, "nested");
		const provider = path.join(config, "node_modules/@leitwerk-dev/example-provider");
		await mkdir(path.join(provider, "dist"), { recursive: true });
		await writeFile(path.join(config, "package.json"), "{}");
		const install = (version: string) =>
			writeFile(
				path.join(provider, "package.json"),
				JSON.stringify({
					name: "@leitwerk-dev/example-provider",
					version,
					type: "module",
					leitwerk: { extension: { import: "./dist/index.js" } },
				}),
			);
		await install("9.9.9");
		await writeFile(
			path.join(provider, "dist/index.js"),
			"export default { manifest: { id: 'fixture_provider', version: '1' } };",
		);
		await writeFile(
			input.composition,
			"version: 1\nworkspace_root: nested\nruntime_config: config.yaml\nextensions: [./extension]\n",
		);
		const bundle = await buildExtensionBundle(input.composition, output);
		expect(bundle.sources.map((source) => source.packageName)).toEqual([
			"@leitwerk-dev/example-provider",
			"@example/path-extension",
		]);
		expect(bundle.hostPackages).toContainEqual({
			name: "@leitwerk-dev/example-provider",
			version: "9.9.9",
		});
		await expect(input.check(output)).rejects.toThrow(
			"@leitwerk-dev/example-provider is not installed",
		);
		const loaded = loadConfig(path.join(input.root, "config.yaml"));
		if (!loaded.ok) throw new Error(loaded.error);
		await checkExtensionBundle(output, loaded.config, config);
		await install("9.9.8");
		await expect(checkExtensionBundle(output, loaded.config, config)).rejects.toThrow(
			"version mismatch",
		);
	});

	it("produces the same digest for equal inputs and preserves ordered provenance", async () => {
		const first = await fixture();
		const a = await buildExtensionBundle(first.composition, path.join(first.root, "one"));
		const b = await buildExtensionBundle(first.composition, path.join(first.root, "two"));
		expect(b.digest).toBe(a.digest);
		await first.check(path.join(first.root, "two"));
		expect(a.sources).toEqual([
			{ source: "extension", packageName: "@example/path-extension", path: "extension" },
		]);
	});

	it.each([
		["a missing import", "import 'not-in-the-bundle';", /not-in-the-bundle/],
		["invalid syntax", "export default { manifest: { id: 'x', version: }; };", /Unexpected token/],
	])("fails boot for %s", async (_label, source, error) => {
		const input = await fixture({ source });
		const output = path.join(input.root, "bundle");
		await buildExtensionBundle(input.composition, output);
		await expect(input.check(output)).rejects.toThrow(error);
	});

	it("rejects a declared resource that is not packaged", async () => {
		const input = await fixture({ missingResource: true });
		await expect(
			buildExtensionBundle(input.composition, path.join(input.root, "bundle")),
		).rejects.toThrow("declares missing resource 'unpacked.txt'");
	});
});
