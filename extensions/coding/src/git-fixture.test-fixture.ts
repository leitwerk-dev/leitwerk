import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveGitBinary } from "@leitwerk-dev/process-sdk/git-binary";
import { afterAll, onTestFinished } from "vitest";

/** @internal */
export function runGit(cwd: string, args: string[], env = process.env): string {
	return execFileSync(resolveGitBinary(), args, {
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		env,
	}).trim();
}

/** Copy immutable Git templates; callers rewire origins to the private copies. @internal */
export function createGitFixture<T, K>(build: (root: string, key?: K) => T) {
	const templatesRoot = mkdtempSync(join(tmpdir(), "coding-git-templates-"));
	const templates = new Map<K | undefined, { root: string; data: T }>();
	afterAll(() => rmSync(templatesRoot, { recursive: true, force: true }));
	return (key?: K) => {
		let template = templates.get(key);
		if (!template) {
			const root = mkdtempSync(join(templatesRoot, "template-"));
			template = { root, data: build(root, key) };
			templates.set(key, template);
		}
		const root = mkdtempSync(join(tmpdir(), "coding-git-fixture-"));
		onTestFinished(() => rmSync(root, { recursive: true, force: true }));
		// Copy checkouts and remotes, never sharing mutable Git state between tests.
		cpSync(template.root, root, { recursive: true });
		return { root, data: template.data };
	};
}

/** Seed a bare remote and give each test private developer and worker clones. @internal */
export function createBranchFixture(base: string, work: string, files: Record<string, string>) {
	const paths = (root: string) => ({
		bare: join(root, "remote.git"),
		dev: join(root, "developer"),
		local: join(root, "workspace"),
	});
	const copy = createGitFixture((root) => {
		const { bare, dev, local } = paths(root);
		runGit(root, ["init", "--bare", bare]);
		runGit(root, ["clone", bare, dev]);
		for (const [file, content] of Object.entries(files)) writeFileSync(join(dev, file), content);
		runGit(dev, ["add", "."]);
		runGit(dev, ["-c", "user.name=Test", "-c", "user.email=test@test", "commit", "-m", "seed"]);
		runGit(dev, ["branch", "-M", base]);
		runGit(dev, ["push", "origin", base]);
		runGit(root, ["clone", "-b", base, bare, local]);
		if (work !== base) runGit(local, ["switch", "-c", work, `origin/${base}`]);
		return runGit(dev, ["rev-parse", "HEAD"]);
	});
	return () => {
		const { root, data: baselineSha } = copy();
		const { bare, dev, local } = paths(root);
		for (const dir of [dev, local]) runGit(dir, ["remote", "set-url", "origin", bare]);
		return { root, bare, dev, local, baselineSha };
	};
}
