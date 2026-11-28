import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { commitAndPushWorkBranch, repositoryHasChanges } from "./finalization-git.js";

import { createGitFixture, runGit } from "./git-fixture.test-fixture.js";

const copyWorkspace = createGitFixture(createTemplate);

function git(cwd: string, ...args: string[]): string {
	return runGit(cwd, args);
}

function commit(repo: string, message: string, ...options: string[]) {
	git(
		repo,
		"-c",
		"user.name=Test",
		"-c",
		"user.email=test@example.com",
		"commit",
		"-m",
		message,
		...options,
	);
}

function createTemplate(templateRoot: string) {
	const remoteDir = path.join(templateRoot, "remote.git");
	git(templateRoot, "init", "--bare", remoteDir);
	const seedDir = path.join(templateRoot, "seed");
	git(templateRoot, "clone", remoteDir, seedDir);
	git(seedDir, "config", "user.name", "Test User");
	git(seedDir, "config", "user.email", "test@example.com");
	writeFileSync(path.join(seedDir, "README.md"), "# Example\n");
	git(seedDir, "add", ".");
	git(seedDir, "commit", "-m", "seed");
	git(seedDir, "branch", "-M", "main");
	git(seedDir, "push", "origin", "main");
	const repoDir = path.join(templateRoot, "workspace");
	git(templateRoot, "clone", remoteDir, repoDir);
	git(repoDir, "checkout", "-b", "feature/test", "origin/main");
	rmSync(seedDir, { recursive: true, force: true });
}

function createWorkspace() {
	const { root } = copyWorkspace();
	const remoteDir = path.join(root, "remote.git");
	const repoDir = path.join(root, "workspace");
	git(repoDir, "remote", "set-url", "origin", remoteDir);
	return { remoteDir, repoDir };
}

describe("commitAndPushWorkBranch", () => {
	it.each([
		"staged",
		"unstaged",
		"untracked",
		"committed",
	])("detects %s changes before publication", (kind) => {
		const { repoDir } = createWorkspace();
		expect(repositoryHasChanges(repoDir, "main")).toBe(false);
		writeFileSync(path.join(repoDir, kind === "untracked" ? "new.txt" : "README.md"), "Changed\n");
		if (kind === "staged" || kind === "committed") git(repoDir, "add", ".");
		if (kind === "committed") commit(repoDir, "change");
		expect(repositoryHasChanges(repoDir, "main")).toBe(true);
	});
	it.each([undefined, true])("publishes only the feature branch (signoff: %s)", (signoff) => {
		const { remoteDir, repoDir } = createWorkspace();
		const mainSha = git(remoteDir, "rev-parse", "refs/heads/main");
		writeFileSync(path.join(repoDir, "feature.txt"), "remote change\n");

		const result = commitAndPushWorkBranch({
			repoPath: repoDir,
			workBranch: "feature/test",
			commitMessage: "feat: publish remote change",
			gitIdentity: { name: "Leitwerk Bot", email: "leitwerk-bot@noreply.example.test" },
			...(signoff ? { signoff } : {}),
		});

		expect(result.pushTarget).toBe("origin/feature/test");
		expect(git(remoteDir, "rev-parse", "refs/heads/main")).toBe(mainSha);
		expect(git(remoteDir, "rev-parse", "refs/heads/feature/test")).toBe(result.headSha);
		expect(git(remoteDir, "show", "refs/heads/feature/test:feature.txt")).toBe("remote change");
		expect(git(remoteDir, "log", "-1", "--format=%B", "refs/heads/feature/test")).toBe(
			signoff
				? "feat: publish remote change\n\nSigned-off-by: Leitwerk Bot <leitwerk-bot@noreply.example.test>"
				: "feat: publish remote change",
		);
		expect(
			git(remoteDir, "log", "-1", "--format=%an%n%ae%n%cn%n%ce", "refs/heads/feature/test"),
		).toBe(
			"Leitwerk Bot\nleitwerk-bot@noreply.example.test\nLeitwerk Bot\nleitwerk-bot@noreply.example.test",
		);
		expect(git(repoDir, "status", "--short")).toBe("");
	});

	it("requires an explicit Git link update before publishing an out-of-sync submodule", () => {
		const { remoteDir, repoDir } = createWorkspace();
		git(
			repoDir,
			"-c",
			"protocol.file.allow=always",
			"submodule",
			"add",
			"-b",
			"main",
			remoteDir,
			"child",
		);
		commit(repoDir, "Add dependency");
		const before = git(repoDir, "rev-parse", "HEAD");
		const child = path.join(repoDir, "child");
		commit(child, "New dependency revision", "--allow-empty");
		const childHead = git(child, "rev-parse", "HEAD");
		writeFileSync(path.join(repoDir, "feature.txt"), "new change\n");
		const publish = () =>
			commitAndPushWorkBranch({
				repoPath: repoDir,
				workBranch: "feature/test",
				commitMessage: "Publish change",
				gitIdentity: { name: "Leitwerk Bot", email: "bot@example.test" },
				protectSubmodules: true,
			});
		expect(publish).toThrow("Cannot automatically stage an out-of-sync or untracked submodule");
		expect(git(repoDir, "rev-parse", "HEAD")).toBe(before);
		expect(git(repoDir, "diff", "--cached")).toBe("");
		git(repoDir, "add", "child");
		const result = publish();
		expect(git(remoteDir, "rev-parse", `${result.headSha}:child`)).toBe(childHead);
	});

	it("allows force-with-lease publication of amended history when allowHistoryRewrite is enabled", () => {
		const { remoteDir, repoDir } = createWorkspace();
		writeFileSync(path.join(repoDir, "feature.txt"), "feature change\n");
		const initial = commitAndPushWorkBranch({
			repoPath: repoDir,
			workBranch: "feature/test",
			commitMessage: "feat: initial unsigned commit",
			gitIdentity: { name: "Leitwerk Bot", email: "bot@example.test" },
			expectedRemoteHead: null,
		});
		git(repoDir, "commit", "--amend", "--no-edit", "--signoff");
		const amendedHead = git(repoDir, "rev-parse", "HEAD");
		expect(amendedHead).not.toBe(initial.headSha);

		expect(() =>
			commitAndPushWorkBranch({
				repoPath: repoDir,
				workBranch: "feature/test",
				commitMessage: "fix: repair checks",
				gitIdentity: { name: "Leitwerk Bot", email: "bot@example.test" },
				expectedRemoteHead: initial.headSha,
			}),
		).toThrow("Ordinary publication must preserve the captured remote head");

		const published = commitAndPushWorkBranch({
			repoPath: repoDir,
			workBranch: "feature/test",
			commitMessage: "fix: repair checks",
			gitIdentity: { name: "Leitwerk Bot", email: "bot@example.test" },
			expectedRemoteHead: initial.headSha,
			allowHistoryRewrite: true,
		});
		expect(published.headSha).toBe(amendedHead);
		expect(git(remoteDir, "rev-parse", "feature/test")).toBe(amendedHead);
		expect(git(remoteDir, "log", "-1", "--format=%B", amendedHead)).toContain("Signed-off-by:");
	});

	it("rejects an unexpected checked-out branch", () => {
		const repoDir = mkdtempSync(path.join(tmpdir(), "coding-feature-mismatch-"));
		onTestFinished(() => rmSync(repoDir, { recursive: true, force: true }));
		git(repoDir, "init", "--initial-branch=feature/test");
		expect(() =>
			commitAndPushWorkBranch({
				repoPath: repoDir,
				workBranch: "feature/other",
				commitMessage: "feat: publish remote change",
				gitIdentity: { name: "Leitwerk Bot", email: "bot@example.test" },
			}),
		).toThrow(/feature\/other.*feature\/test/);
	});
});
