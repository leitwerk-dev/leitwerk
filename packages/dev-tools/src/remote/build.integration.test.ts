import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { testWorkspace } from "../../test-workspace.js";
import { loadDevelopmentComposition } from "../composition.js";
import { buildPackages, runDevelopment } from "../development.js";
import { packageDirectory } from "../workspace.js";
import { remoteWorkspace } from "./build.js";

beforeEach(() =>
	vi.stubEnv("PATH", `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH}`),
);
afterEach(() => vi.unstubAllEnvs());

it.each([
	"build",
	"dev:test",
])("%s builds the same workspace and standalone packages in dependency order", async (command) => {
	const { root, json } = testWorkspace();
	json("package.json", { workspaces: ["other"] });
	json("other/package.json", { name: "other", scripts: { build: "exit 1" } });
	json("selected/package.json", { workspaces: ["shared", "unselected"] });
	json("node_modules/@leitwerk-dev/server/package.json", { version: "1.0.0" });
	json("custom.yaml", {
		version: 1,
		workspace_root: "./selected",
		runtime_config: "./config.yaml",
		extensions: ["./selected/consumer", "installed"],
	});
	json("config.yaml", {});
	json("node_modules/installed/package.json", { name: "installed", scripts: { build: "exit 1" } });
	json("node_modules/installed/dist/index.js", "installed");
	json("selected/unselected/package.json", {
		name: "unselected",
		leitwerk: { extension: { source: "./index.js", import: "./dist/index.js" } },
		scripts: { build: "mkdir dist && cp index.js dist/index.js" },
	});
	json("selected/unselected/index.js", "workspace only");
	json("selected/consumer/package.json", {
		name: "consumer",
		optionalDependencies: { shared: "*", missing: "*" },
		scripts: {
			build: "mkdir dist && cp ../shared/dist/index.js dist/index.js",
			"build:ext-ui": "cp dist/index.js dist/ui.js",
		},
	});
	json("selected/shared/package.json", {
		name: "shared",
		scripts: { build: "mkdir -p dist && cp index.js dist/index.js" },
	});
	json("selected/shared/index.js", "shared code");
	symlinkSync(path.join(root, "selected/shared"), path.join(root, "node_modules/shared"));

	const options = { workspaceRoot: root, compositionPath: "custom.yaml" };
	if (command === "build") {
		await runDevelopment("build", options);
	} else {
		const revision = await remoteWorkspace(options).build();
		expect(revision.manifest.sources).toEqual(["consumer", "installed"]);
		const files = revision.manifest.files.map((file) => file.path);
		expect(files).toContain("node_modules/consumer/dist/ui.js");
		expect(files.some((file) => file.startsWith("node_modules/unselected/"))).toBe(false);
	}
	expect(existsSync(path.join(root, "selected/consumer/dist/ui.js"))).toBe(true);
	expect(existsSync(path.join(root, "selected/unselected/dist/index.js"))).toBe(true);
});

it("builds in-checkout extensions once outside Turbo and skips installed packages", async () => {
	const { root, json } = testWorkspace();
	json("package.json", { workspaces: ["packages/*"] });
	json("manifest.yaml", {
		version: 1,
		runtime_config: "config.yaml",
		extensions: ["./custom-extension", "./packages/builtin", "installed"],
	});
	json("config.yaml", {});
	json("custom-extension/package.json", { name: "custom", scripts: { build: "mkdir dist" } });
	json("packages/builtin/package.json", { name: "builtin", scripts: { build: "exit 1" } });
	json("node_modules/installed/package.json", { name: "installed", scripts: { build: "exit 1" } });

	const composition = loadDevelopmentComposition(path.join(root, "manifest.yaml"), root);
	await buildPackages(composition.externalPackages);
	expect(existsSync(path.join(root, "custom-extension/dist"))).toBe(true);
});

it.each(["../extension", "./custom-extension"])("type-checks standalone %s", async (dir) => {
	const { root, json } = testWorkspace();
	const checkout = path.join(root, "core");
	const extension = path.resolve(checkout, dir);
	json("core/package.json", {
		workspaces: ["packages/*"],
		scripts: { build: `npm run build --prefix ${dir}`, "build:ext-ui": "true" },
	});
	json("core/scripts/build-composed.ts", "fixture");
	json("core/leitwerk.composition.yaml", {
		version: 1,
		workspace_root: ".",
		runtime_config: "./config.yaml",
		extensions: [dir],
	});
	json("core/config.yaml", {});
	json("core/tsconfig.json", { files: [], references: [{ path: "packages/server" }] });
	json("core/packages/server/tsconfig.json", {
		compilerOptions: { composite: true, skipLibCheck: true, types: [] },
		files: ["index.ts"],
	});
	json("core/packages/server/index.ts", "server");
	json("core/packages/server/migrations/0001.json", {});
	// Core UI relies on Svelte tooling and isn't a standalone tsc project.
	json("core/packages/ui/tsconfig.json", { include: ["src"] });
	json("core/packages/ui/src/App.svelte", "UI");
	mkdirSync(path.join(checkout, "node_modules/@leitwerk-dev"), { recursive: true });
	for (const [pkg, entry] of Object.entries({
		server: "index.js",
		worker: "worker-entry.js",
		ui: "index.html",
	})) {
		json(`core/packages/${pkg}/package.json`, { name: `@leitwerk-dev/${pkg}`, version: "1.0.0" });
		json(`core/packages/${pkg}/dist/${entry}`, pkg);
		symlinkSync(
			path.join(checkout, "packages", pkg),
			path.join(checkout, "node_modules/@leitwerk-dev", pkg),
		);
	}
	symlinkSync(
		packageDirectory("typescript", import.meta.dirname),
		path.join(checkout, "node_modules/typescript"),
	);
	json(path.join(extension, "package.json"), {
		name: "example",
		scripts: {
			build: `node ${path.relative(extension, checkout)}/node_modules/typescript/bin/tsc -p .`,
		},
	});
	json(path.join(extension, "tsconfig.json"), {
		compilerOptions: { noCheck: true, outDir: "dist", skipLibCheck: true, types: [] },
		files: ["index.ts"],
	});
	const source = path.join(extension, "index.ts");
	const workspace = remoteWorkspace({ workspaceRoot: checkout });
	writeFileSync(source, 'export const value: number = "broken";');
	await expect(workspace.build()).rejects.toThrow();
	writeFileSync(source, "export const value: number = 1;");
	const revision = await workspace.build();
	expect(revision.manifest.sources).toEqual(["example"]);

	writeFileSync(
		path.join(checkout, "packages/server/index.ts"),
		'export const port: number = "broken";',
	);
	await expect(workspace.build()).rejects.toThrow();
}, 30_000);
