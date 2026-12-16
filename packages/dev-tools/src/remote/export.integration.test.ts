import { mkdir, rename, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { testWorkspace } from "../../test-workspace.js";
import { loadWorkspaceComposition } from "../composition.js";
import { exportRevision } from "./export.js";
import { sha256 } from "./protocol.js";

describe("remote development export", () => {
	it("ships a changed core dependency alongside the server, worker, UI and extension only in local mode", async () => {
		const { root, json } = testWorkspace();
		json("package.json", { workspaces: ["extension"] });
		json("manifest.yaml", {
			version: 1,
			runtime_config: "./config.yaml",
			extensions: ["./extension"],
		});
		json("config.yaml", { extension_loading: { sources: ["@leitwerk-dev/demo"] } });
		json("extension/package.json", {
			name: "example",
			dependencies: { "@leitwerk-dev/domain": "*" },
		});
		json("extension/dist/extension.js", "code");
		const modules = "node_modules/@leitwerk-dev";
		const checkout = path.join(root, "checkout");
		for (const [pkg, entry] of Object.entries({
			server: "index.js",
			worker: "worker-entry.js",
			ui: "index.html",
			demo: "index.js",
			domain: "index.js",
		})) {
			// A sibling workspace has an older installation without the checkout's migrations.
			json(`${modules}/${pkg}/package.json`, { name: `@leitwerk-dev/${pkg}`, version: "0.1.0" });
			json(`checkout/${modules}/${pkg}/package.json`, {
				name: `@leitwerk-dev/${pkg}`,
				dependencies: pkg === "server" ? { "@leitwerk-dev/domain": "*" } : {},
			});
			json(`checkout/${modules}/${pkg}/dist/${entry}`, pkg);
		}
		json(`checkout/${modules}/server/migrations/0001.json`, {});
		const composition = loadWorkspaceComposition(path.join(root, "manifest.yaml"));
		const release = await exportRevision(composition, "base");
		expect(release.manifest.sources).toEqual(["@leitwerk-dev/demo", "example"]);
		expect(release.manifest.files.map((f) => f.path)).toEqual([
			"node_modules/example/dist/extension.js",
			"node_modules/example/package.json",
		]);
		const first = await exportRevision(composition, "base", checkout);
		const domain = `${modules}/domain/dist/index.js`;
		expect(first.manifest.files.map((f) => f.path)).toEqual(
			expect.arrayContaining([
				domain,
				`${modules}/demo/dist/index.js`,
				`${modules}/server/migrations/0001.json`,
				`${modules}/worker/dist/worker-entry.js`,
				`${modules}/ui/dist/index.html`,
				"node_modules/example/dist/extension.js",
			]),
		);
		json(`checkout/${domain}`, "changed");
		const second = await exportRevision(composition, "base", checkout);
		expect(
			second.manifest.files.filter((f) => !first.blobs.has(f.sha256)).map((f) => f.path),
		).toEqual([domain]);

		// Uploaded packages and local core share one node_modules directory.
		json("extension/package.json", { name: "example", dependencies: { helper: "^1" } });
		json("node_modules/helper/package.json", { name: "helper", version: "1.0.0" });
		json(`checkout/${modules}/server/package.json`, {
			name: "@leitwerk-dev/server",
			dependencies: { helper: "^2" },
		});
		json("checkout/node_modules/helper/package.json", { name: "helper", version: "2.0.0" });
		await expect(exportRevision(composition, "base", checkout)).rejects.toThrow(
			/conflicting.*helper/i,
		);
	});

	it("does not silently replace a local built-in bugfix with the image's version", async () => {
		const { root, json } = testWorkspace();
		json("package.json", {});
		json("manifest.yaml", {
			version: 1,
			runtime_config: "config.yaml",
			extensions: ["./patch", "./extension"],
		});
		json("config.yaml", {});
		json("patch/package.json", { name: "@leitwerk-dev/demo" });
		json("patch/dist/index.js", "patched");
		json("extension/package.json", { name: "example" });
		json("extension/dist/index.js", "other");
		const composition = loadWorkspaceComposition(path.join(root, "manifest.yaml"));
		await expect(exportRevision(composition, "base")).rejects.toThrow("core:use-local");
	});

	it("resolves package paths and declared entry files relative to the runtime config", async () => {
		const { root, json } = testWorkspace();
		vi.stubEnv("HOME", root);
		onTestFinished(() => vi.unstubAllEnvs());
		json("package.json", {});
		json("manifest.yaml", {
			version: 1,
			runtime_config: "settings/config.yaml",
			extensions: ["./third"],
		});
		// The composition's path takes precedence over a same-name installed source.
		json("node_modules/three/package.json", { name: "three" });
		const configure = (...sources: string[]) =>
			json("settings/config.yaml", { extension_loading: { sources } });
		for (const [dir, name] of [
			["first path", "one"],
			["second", "two"],
			["third", "three"],
		]) {
			json(`${dir}/package.json`, { name, leitwerk: { extension: { import: "./dist/index.js" } } });
			json(`${dir}/dist/index.js`, "code");
		}
		configure(
			pathToFileURL(path.join(root, "first path")).href,
			"~/second/package.json",
			"three",
			"../third/dist/index.js",
		);
		const input = loadWorkspaceComposition(path.join(root, "manifest.yaml"));
		const { manifest } = await exportRevision(input, "base");
		expect(manifest.sources).toEqual(["one", "two", "three"]);
		json("third/dist/other.js", "different entry");
		configure("../third/dist/other.js");
		await expect(exportRevision(input, "base")).rejects.toThrow("declared extension");
	});

	it("ships installed peers from their owner and skips absent optional peers and image packages", async () => {
		const { root, json } = testWorkspace();
		json("package.json", { workspaces: ["local", "unrelated"] });
		// This workspace package is not resolvable from the extension.
		json("unrelated/package.json", { name: "absent", version: "1.0.0" });
		json("unrelated/dist/index.js", "unrelated");
		json("manifest.yaml", {
			version: 1,
			runtime_config: "config.yaml",
			extensions: ["./extension"],
		});
		json("config.yaml", {});
		json("extension/package.json", {
			name: "example",
			peerDependencies: {
				helper: "^2",
				feature: "*",
				absent: "*",
				"@leitwerk-dev/process-sdk": "*",
				"@earendil-works/pi-ai": "*",
			},
			peerDependenciesMeta: { absent: { optional: true }, feature: { optional: true } },
		});
		json("extension/dist/index.js", "code");
		json("local/package.json", { name: "helper", version: "1.0.0" });
		json("local/dist/index.js", "old");
		json("extension/node_modules/helper/package.json", { name: "helper", version: "2.0.0" });
		json("extension/node_modules/helper/index.js", "new");
		json("node_modules/feature/package.json", { name: "feature", version: "1.0.0" });
		json("node_modules/feature/index.js", "optional");
		const input = loadWorkspaceComposition(path.join(root, "manifest.yaml"));
		const { manifest } = await exportRevision(input, "base");
		expect(manifest.files.map((file) => file.path)).toEqual([
			"node_modules/example/dist/index.js",
			"node_modules/example/package.json",
			"node_modules/feature/index.js",
			"node_modules/feature/package.json",
			"node_modules/helper/index.js",
			"node_modules/helper/package.json",
		]);
		for (const kind of ["dependencies", "peerDependencies"]) {
			json("extension/package.json", { name: "example", [kind]: { absent: "^2" } });
			await expect(exportRevision(input, "base")).rejects.toThrow("absent is not installed");
		}
	});

	it("ships only the built files of an installed extension reached first as a dependency", async () => {
		const { root, json } = testWorkspace();
		json("package.json", {});
		json("manifest.yaml", { version: 1, runtime_config: "config.yaml" });
		json("config.yaml", {});
		json("a/package.json", { name: "a", dependencies: { b: "*" } });
		json("a/dist/index.js", "a");
		json("node_modules/b/package.json", { name: "b", version: "1.0.0" });
		json("node_modules/b/dist/index.js", "b");
		json("node_modules/b/src/extra.js", "private");
		const input = loadWorkspaceComposition(path.join(root, "manifest.yaml"));
		for (const sources of [
			["./a", "b"],
			["b", "./a"],
		]) {
			json("config.yaml", { extension_loading: { sources } });
			const { manifest } = await exportRevision(input, "base");
			expect(manifest.files.map((file) => file.path)).toEqual([
				"node_modules/a/dist/index.js",
				"node_modules/a/package.json",
				"node_modules/b/dist/index.js",
				"node_modules/b/package.json",
			]);
		}
	});

	it("packs JavaScript from a dependency that shares a built-in name, excluding sources and maps", async () => {
		const { root, json } = testWorkspace();
		json("package.json", {});
		json("manifest.yaml", {
			version: 1,
			runtime_config: "config.yaml",
			extensions: ["./extension"],
		});
		json("config.yaml", {});
		json("extension/package.json", { name: "example", dependencies: { string_decoder: "*" } });
		json("extension/dist/index.js", "code");
		json("node_modules/string_decoder/package.json", {
			name: "string_decoder",
			version: "1.0.0",
			main: "./src/index.js",
			files: ["src"],
			scripts: { prepack: "exit 1" },
		});
		json("node_modules/string_decoder/src/index.js", "runtime");
		json("node_modules/string_decoder/src/index.ts", "source");
		json("node_modules/string_decoder/src/index.js.map", "map");
		const { manifest } = await exportRevision(
			loadWorkspaceComposition(path.join(root, "manifest.yaml")),
			"base",
		);
		expect(manifest.files.filter((f) => f.path.includes("/src/")).map((f) => f.path)).toEqual([
			"node_modules/string_decoder/src/index.js",
		]);
	});

	it("freezes only compiled code, runtime metadata and declared resources", async () => {
		const { root, json } = testWorkspace();
		json("package.json", { workspaces: ["extension"] });
		json("manifest.yaml", {
			version: 1,
			runtime_config: "./config.yaml",
			extensions: ["./extension"],
		});
		json("config.yaml", { extensions: { config: "secret" } });
		json("extension/package.json", {
			name: "@demo/example",
			type: "module",
			scripts: { build: "secret" },
			leitwerk: {
				extension: { source: "./src/main.ts", import: "./dist/main.js" },
				pi: { resources: { prompts: ["./prompts"], skills: ["./skills"] } },
				skills: "./pack.json",
			},
		});
		json("extension/pack.json", {});
		json("extension/skills/SKILL.md", "skill");
		for (const entry of [
			"dist/main.js",
			"dist/main.js.map",
			"dist/.env",
			"dist/token.key",
			"src/main.ts",
			"prompts/one.md",
			"secrets.json",
		]) {
			const file = path.join(root, "extension", entry);
			await mkdir(path.dirname(file), { recursive: true });
			await writeFile(
				file,
				entry === "dist/main.js" ? "old" : entry === "prompts/one.md" ? "prompt" : "secret",
			);
		}
		const exportFiles = () =>
			exportRevision(loadWorkspaceComposition(path.join(root, "manifest.yaml")), "base");
		const { manifest, blobs } = await exportFiles();
		expect(manifest.sources).toEqual(["@demo/example"]);
		expect(manifest.files.map((f) => f.path)).toEqual(
			["dist/main.js", "pack.json", "package.json", "prompts/one.md", "skills/SKILL.md"].map(
				(name) => `node_modules/@demo/example/${name}`,
			),
		);
		await writeFile(path.join(root, "extension/dist/main.js"), "new");
		expect(blobs.get(sha256("old"))?.toString()).toBe("old");
		expect(Buffer.concat([...blobs.values()]).toString()).not.toContain("secret");
		const source = path.join(root, "extension/src/main.ts");
		const moved = path.join(root, "extension/src/renamed.ts");
		await rename(source, moved);
		await expect(exportFiles()).rejects.toThrow("missing its declared extension source");
		await rename(moved, source);
		await symlink(path.join(root, "config.yaml"), path.join(root, "extension/dist/bad.js"));
		await expect(exportFiles()).rejects.toThrow("links");
	});
});
