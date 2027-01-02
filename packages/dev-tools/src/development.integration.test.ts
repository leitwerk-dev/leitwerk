import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { testWorkspace } from "../test-workspace.js";
import { coreStatus, prepareCheckout } from "./core-checkout.js";
import { runDevelopment } from "./development.js";
import { packageDirectory, readJson } from "./workspace.js";

beforeEach(() =>
	vi.stubEnv("PATH", `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH}`),
);
afterEach(() => vi.unstubAllEnvs());
function fixture() {
	const { root, json } = testWorkspace();
	json("package.json", {
		name: "example-workspace",
		version: "1.0.0",
		private: true,
		workspaces: ["extensions/*"],
	});
	json("extensions/example/package.json", { name: "example-extension", version: "1.0.0" });
	json("extra/package.json", { name: "extra" });
	writeFileSync(
		path.join(root, "leitwerk.composition.yaml"),
		"version: 1\nruntime_config: ./leitwerk.yaml\nextensions: [./extensions/example, ./extra]\n",
	);
	writeFileSync(path.join(root, "leitwerk.yaml"), "{}\n");
	return { root, json, options: { workspaceRoot: root } };
}
const git = (cwd: string, ...args: string[]) =>
	execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

function commit(seed: string, message: string) {
	git(
		seed,
		"-c",
		"user.name=Development Test",
		"-c",
		"user.email=test@example.test",
		"-c",
		"commit.gpgsign=false",
		"commit",
		"-s",
		"--allow-empty",
		"-m",
		message,
	);
	return git(seed, "rev-parse", "HEAD");
}

function npm(cwd: string, ...args: string[]) {
	return execFileSync("npm", [...args, "--offline", "--ignore-scripts", "--silent"], {
		cwd,
		encoding: "utf8",
	}).trim();
}

function coreFixture() {
	const { root, json, options } = fixture();
	json("seed/package.json", {
		name: "core-fixture",
		version: "1.0.0",
		private: true,
		workspaces: ["packages/*"],
		scripts: { build: "git rev-parse --show-toplevel > node_modules/built-from" },
	});
	json("seed/packages/sdk/package.json", { name: "@leitwerk-dev/example-sdk", version: "1.0.0" });
	json("seed/packages/tools/package.json", { name: "@leitwerk-dev/dev-tools", version: "1.0.0" });
	const seed = path.join(root, "seed");
	for (const cwd of [root, seed]) npm(cwd, "install", "--package-lock-only");
	writeFileSync(path.join(seed, "README.md"), "original\n");
	writeFileSync(path.join(seed, ".gitignore"), "node_modules/\n");
	writeFileSync(path.join(seed, "packages/sdk/index.js"), 'module.exports = "source";');
	git(seed, "init", "-b", "main");
	git(seed, "add", ".");
	const source = commit(seed, "fixture");
	git(seed, "switch", "-c", "release");
	const revision = commit(
		seed,
		`chore(release): v1.0.0\n\nRelease-Source: ${source}\nRelease-Previous: v0.9.9`,
	);
	git(seed, "switch", "main");
	commit(seed, "newer main");
	writeFileSync(path.join(root, "leitwerk-base.lock.yaml"), `public_git_sha: ${revision}\n`);
	return { root, json, options: { ...options, repository: seed }, seed, source, revision };
}

// Exercise npm's real, installed-package layout without a registry.
function withRelease(name: string) {
	const workspace = coreFixture();
	const { root, json } = workspace;
	const bin = name === "@leitwerk-dev/dev-tools" ? { "leitwerk-dev": "dist/cli.js" } : undefined;
	json("published/package.json", { name, version: "1.0.0", bin });
	if (bin) {
		mkdirSync(path.join(root, "published/dist"));
		writeFileSync(
			path.join(root, "published/dist/cli.js"),
			'#!/usr/bin/env node\nconsole.log("installed");\n',
		);
	}
	const tarball = npm(root, "pack", "./published");
	json("package.json", {
		...readJson(path.join(root, "package.json")),
		dependencies: { [name]: `file:${tarball}` },
	});
	npm(root, "install", "--package-lock-only");
	return workspace;
}

describe("extension development commands", () => {
	it("falls back to workspace builds only when no composition was specified or found", async () => {
		const { root, json } = testWorkspace();
		json("package.json", { workspaces: ["example"] });
		json("example/package.json", { name: "example", scripts: { build: "mkdir dist" } });
		await expect(
			runDevelopment("build", { workspaceRoot: root, compositionPath: "missing.yaml" }),
		).rejects.toThrow("missing.yaml");
		await runDevelopment("build", { workspaceRoot: root });
		expect(existsSync(path.join(root, "example/dist"))).toBe(true);
	});

	it("checks release dependencies of composition-only extensions before running their scripts", async () => {
		const { root, json, options } = fixture();
		json("extra/package.json", {
			name: "extra",
			dependencies: { "@leitwerk-dev/example-sdk": "1.0.0" },
			scripts: { build: "mkdir dist" },
		});
		json("linked/package.json", { name: "@leitwerk-dev/example-sdk" });
		mkdirSync(path.join(root, "extra/node_modules/@leitwerk-dev"), { recursive: true });
		symlinkSync(
			path.join(root, "linked"),
			path.join(root, "extra/node_modules/@leitwerk-dev/example-sdk"),
		);
		await expect(runDevelopment("build", options)).rejects.toThrow(
			"linked to source in release mode",
		);
		expect(existsSync(path.join(root, "extra/dist"))).toBe(false);
	});

	it.each([
		".",
		"..",
		"@example/..",
		"@../example",
		"../outside",
	])("rejects package name %s before building or changing dependency links", async (name) => {
		const { root, json, options } = fixture();
		json("extensions/example/package.json", {
			name,
			scripts: { build: "node build.cjs" },
		});
		writeFileSync(
			path.join(root, "extensions/example/build.cjs"),
			"require('node:fs').writeFileSync('unexpected-build', 'built')",
		);
		json("node_modules/retained/package.json", { name: "retained" });
		await expect(runDevelopment("build", options)).rejects.toThrow("valid package name");
		expect(existsSync(path.join(root, "extensions/example/unexpected-build"))).toBe(false);
		expect(existsSync(path.join(root, "node_modules/retained/package.json"))).toBe(true);
		expect(existsSync(path.join(root, ".leitwerk/development.json"))).toBe(false);
	});

	it("uses installed packages with an unrelated retained checkout and hidden package metadata", async () => {
		const { root, json, options } = fixture();
		json("package.json", {
			private: true,
			workspaces: ["extensions/*"],
			devDependencies: { "@leitwerk-dev/example-sdk": "1.0.0" },
		});
		json("node_modules/@leitwerk-dev/example-sdk/package.json", {
			name: "@leitwerk-dev/example-sdk",
			exports: { ".": "./index.js" },
		});
		mkdirSync(path.join(root, ".leitwerk-base"));
		await runDevelopment("core:status", options);
		expect(packageDirectory("@leitwerk-dev/example-sdk", root)).toBe(
			path.join(root, "node_modules/@leitwerk-dev/example-sdk"),
		);
		expect(existsSync(path.join(root, ".leitwerk/development.json"))).toBe(false);
		expect(existsSync(path.join(root, ".leitwerk-base/.git"))).toBe(false);
	});

	it("rejects interrupted selections and source links in release mode", async () => {
		const { root, json, options } = fixture();
		json(".leitwerk/development.json", { mode: "switching" });
		await expect(runDevelopment("build", options)).rejects.toThrow("did not finish");
		json(".leitwerk/development.json", { mode: "release" });
		json("package.json", { devDependencies: { "@leitwerk-dev/example-sdk": "1.0.0" } });
		json("sdk/package.json", { name: "@leitwerk-dev/example-sdk" });
		mkdirSync(path.join(root, "node_modules/@leitwerk-dev"), { recursive: true });
		symlinkSync(path.join(root, "sdk"), path.join(root, "node_modules/@leitwerk-dev/example-sdk"));
		await expect(runDevelopment("build", options)).rejects.toThrow(
			"linked to source in release mode",
		);
	});

	it("builds workspace dependencies before consumers, including literal and object workspace patterns", async () => {
		const { root, json, options } = fixture();
		json("package.json", { workspaces: { packages: ["extensions/*", "shared"] } });
		json("extensions/example/package.json", {
			name: "example",
			dependencies: { shared: "*" },
			scripts: { build: "node build.cjs" },
		});
		json("shared/package.json", { name: "shared", scripts: { build: "node build.cjs" } });
		const record = path.join(root, "order.jsonl");
		for (const [dir, label] of [
			["extensions/example", "example"],
			["shared", "shared"],
		])
			writeFileSync(
				path.join(root, dir, "build.cjs"),
				`require('node:fs').appendFileSync(${JSON.stringify(record)}, ${JSON.stringify(`${label}\n`)})`,
			);
		await runDevelopment("build", options);
		expect(readFileSync(record, "utf8")).toBe("shared\nexample\n");
		expect(existsSync(path.join(root, ".leitwerk-base"))).toBe(false);
	});

	it("starts at the locked release's mainline source and checks resolution from both workspaces", async () => {
		const { root, json, options, source, revision } = coreFixture();
		await runDevelopment("core:use-local", options);
		const checkout = path.join(root, ".leitwerk-base");
		const extension = path.join(root, "extensions/example");
		expect(git(checkout, "rev-parse", "HEAD")).toBe(source);
		expect(realpathSync(path.join(root, "node_modules/@leitwerk-dev"))).toBe(
			path.join(checkout, "node_modules/@leitwerk-dev"),
		);
		expect(existsSync(path.join(extension, "node_modules/@leitwerk-dev"))).toBe(false);
		expect(
			execFileSync(process.execPath, ["-p", "require('@leitwerk-dev/example-sdk')"], {
				cwd: extension,
				encoding: "utf8",
			}).trim(),
		).toBe("source");

		const adaptation = commit(checkout, "local adaptation");
		writeFileSync(path.join(checkout, "README.md"), "work in progress");
		const status = coreStatus(root, checkout);
		expect(status).toContain(revision);
		expect(status).toContain(`development ${adaptation} (dirty)`);
		expect(status).toContain(`${source} (1 ahead, 0 behind)`);

		json("extra/node_modules/@leitwerk-dev/example-sdk/package.json", {
			name: "@leitwerk-dev/example-sdk",
		});
		await expect(runDevelopment("core:status", options)).rejects.toThrow(
			"does not resolve to local source",
		);
	}, 30_000);

	it("keeps the extension's Git environment out of core selection and status", async () => {
		const { root, options, source } = coreFixture();
		git(root, "init", "-b", "extension");
		const head = commit(root, "extension");
		vi.stubEnv("GIT_DIR", path.join(root, ".git"));
		vi.stubEnv("GIT_WORK_TREE", root);
		vi.stubEnv("GIT_INDEX_FILE", path.join(root, ".git/index"));

		await runDevelopment("core:use-local", options);
		const checkout = path.join(root, ".leitwerk-base");
		expect(readFileSync(path.join(checkout, "node_modules/built-from"), "utf8").trim()).toBe(
			checkout,
		);
		expect(coreStatus(root, checkout)).toContain(`Checkout: development ${source}`);
		expect(git(root, "rev-parse", "HEAD")).toBe(head);
		expect(git(root, "status", "--porcelain", "--untracked-files=no")).toBe("");
	}, 30_000);

	it("keeps the pin when a release marker points outside main or disagrees with the parent", async () => {
		const { root, seed, options, revision, source } = coreFixture();
		for (const [branch, marker] of [
			["release", revision],
			["main", source],
		]) {
			git(seed, "switch", branch);
			const pin = commit(seed, `chore(release): v1.0.1\n\nRelease-Source: ${marker}`);
			writeFileSync(path.join(root, "leitwerk-base.lock.yaml"), `public_git_sha: ${pin}\n`);
			const checkout = await prepareCheckout(root, path.join(root, marker), options);
			expect(git(checkout, "rev-parse", "HEAD")).toBe(pin);
		}
	}, 30_000);

	it.each([
		"https://example-token@localhost/core",
		"https://localhost/core?token=example-token",
		"git+ssh://git:example-token@localhost/core",
	])("rejects credentials before Git can record or print the clone URL (%#)", async (repository) => {
		vi.stubEnv("GIT_ALLOW_PROTOCOL", "file");
		const { root } = fixture();
		const attempt = prepareCheckout(root, path.join(root, "core"), {
			repository,
			revision: "main",
		});
		await expect(attempt).rejects.toThrow("credential-free");
		await expect(attempt).rejects.not.toThrow("example-token");
	});

	it("keeps the SSH user on Git's SSH transports", async () => {
		const { root } = fixture();
		const seed = path.join(root, "extra");
		git(seed, "init", "-b", "main");
		const revision = commit(seed, "fixture");
		// Rewrite the transport to a real local remote without contacting an SSH server.
		vi.stubEnv("GIT_ALLOW_PROTOCOL", "file");
		vi.stubEnv("GIT_CONFIG_COUNT", "1");
		vi.stubEnv("GIT_CONFIG_KEY_0", `url.${seed}.insteadOf`);
		for (const scheme of ["ssh", "git+ssh", "ssh+git"]) {
			const repository = `${scheme}://git@localhost/core`;
			vi.stubEnv("GIT_CONFIG_VALUE_0", repository);
			const checkout = await prepareCheckout(root, path.join(root, scheme), {
				repository,
				revision,
			});
			expect(git(checkout, "config", "remote.origin.url")).toBe(repository);
		}
	}, 30_000);

	it("leaves no retained checkout after a failed fetch", async () => {
		const { root, options } = coreFixture();
		await expect(
			runDevelopment("core:use-local", { ...options, revision: "missing-ref" }),
		).rejects.toThrow("git fetch");
		expect(existsSync(path.join(root, ".leitwerk-base"))).toBe(false);
		await runDevelopment("core:status", options);
	}, 30_000);

	it("protects a checkout under a workspace's node_modules from npm ci, including through an alias", async () => {
		const { root, json, options } = fixture();
		json("package-lock.json", { packages: {} });
		const checkout = path.join(root, "extensions/example/node_modules/core");
		mkdirSync(checkout, { recursive: true });
		git(checkout, "init");
		symlinkSync(checkout, path.join(root, ".leitwerk-base"));
		await expect(runDevelopment("core:use-local", options)).rejects.toThrow(
			"separate Git checkout",
		);
		expect(existsSync(path.join(checkout, ".git"))).toBe(true);
		expect(existsSync(path.join(root, ".leitwerk"))).toBe(false);
	});

	it("rejects stale core links in the npm lock before installing or cloning", async () => {
		const { root, json, options } = fixture();
		json("package-lock.json", {
			packages: {
				"node_modules/@leitwerk-dev/example-sdk": {
					link: true,
					resolved: ".leitwerk-base/packages/sdk",
				},
			},
		});
		for (const command of ["core:use-local", "core:use-release"] as const)
			await expect(runDevelopment(command, options)).rejects.toThrow(
				"regenerate package-lock.json",
			);
		expect(existsSync(path.join(root, ".leitwerk"))).toBe(false);
		expect(existsSync(path.join(root, ".leitwerk-base"))).toBe(false);
	});

	it("keeps the installed launcher usable if the developer moves the checkout", async () => {
		const { root, options } = withRelease("@leitwerk-dev/dev-tools");
		await runDevelopment("core:use-local", options);
		const checkout = path.join(root, ".leitwerk-base");
		expect(packageDirectory("@leitwerk-dev/dev-tools", root)).toBe(
			path.join(checkout, "packages/tools"),
		);
		renameSync(checkout, path.join(root, "moved"));
		const cli = path.join(root, "node_modules/.bin/leitwerk-dev");
		expect(execFileSync(cli, { encoding: "utf8" }).trim()).toBe("installed");
		await runDevelopment("core:use-release", options);
		expect(realpathSync(cli)).toBe(
			path.join(root, "node_modules/@leitwerk-dev/dev-tools/dist/cli.js"),
		);
	}, 30_000);

	it("restores the installed launcher if the selected composition cannot load", async () => {
		const { root, options } = withRelease("@leitwerk-dev/dev-tools");
		const manifest = path.join(root, "leitwerk.composition.yaml");
		writeFileSync(manifest, "version: 1\nruntime_config: ./missing.yaml\n");
		await expect(runDevelopment("core:use-local", options)).rejects.toThrow("missing.yaml");
		expect(realpathSync(path.join(root, "node_modules/.bin/leitwerk-dev"))).toBe(
			path.join(root, "node_modules/@leitwerk-dev/dev-tools/dist/cli.js"),
		);
		await expect(runDevelopment("core:status", options)).rejects.toThrow("did not finish");
		await runDevelopment("core:use-release", options);
		await runDevelopment("core:status", options);
	}, 30_000);

	it("refuses to hide a released package that core does not own", async () => {
		const name = "@leitwerk-dev/another-package";
		const { root, options } = withRelease(name);
		await expect(runDevelopment("core:use-local", options)).rejects.toThrow(name);
		expect(packageDirectory(name, root)).toBe(path.join(root, "node_modules", name));
	}, 30_000);

	it("rejects a package installed only under a composed extension when core lacks it", async () => {
		const { json, options } = coreFixture();
		json("extra/node_modules/@leitwerk-dev/missing/package.json", {
			name: "@leitwerk-dev/missing",
		});
		await expect(runDevelopment("core:use-local", options)).rejects.toThrow(
			"@leitwerk-dev/missing",
		);
	}, 30_000);

	it("clones an explicit revision, preserves branches and edits on reuse, then restores release dependencies", async () => {
		const { root, options, revision } = withRelease("@leitwerk-dev/example-sdk");
		const before = readFileSync(path.join(root, "package-lock.json"), "utf8");
		const selection = { ...options, revision, checkout: "core-source" };
		await runDevelopment("core:use-local", selection);
		const checkout = path.join(root, "core-source");
		expect(git(checkout, "rev-parse", "HEAD")).toBe(revision);
		git(checkout, "switch", "-c", "task/retained");
		writeFileSync(path.join(checkout, "README.md"), "retained edit\n");
		await runDevelopment("core:use-local", options);
		expect(git(checkout, "branch", "--show-current")).toBe("task/retained");
		await runDevelopment("core:status", options);
		expect(
			packageDirectory("@leitwerk-dev/example-sdk", path.join(root, "extensions/example")),
		).toBe(path.join(checkout, "packages/sdk"));
		writeFileSync(path.join(root, "package-lock.json"), `${before}\n`);
		await expect(runDevelopment("build", options)).rejects.toThrow("Dependencies changed");
		writeFileSync(path.join(root, "package-lock.json"), before);
		await runDevelopment("core:use-release", options);
		await runDevelopment("core:status", options);
		expect(readFileSync(path.join(checkout, "README.md"), "utf8")).toBe("retained edit\n");
		expect(git(checkout, "branch", "--show-current")).toBe("task/retained");
		expect(packageDirectory("@leitwerk-dev/example-sdk", root)).toBe(
			path.join(root, "node_modules/@leitwerk-dev/example-sdk"),
		);
		expect(
			existsSync(path.join(root, "extensions/example/node_modules/@leitwerk-dev/example-sdk")),
		).toBe(false);
		expect(readFileSync(path.join(root, "package-lock.json"), "utf8")).toBe(before);
	}, 30_000);
});
