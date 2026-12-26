import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveGitBinary } from "@leitwerk-dev/process-sdk/git-binary";
import { describe, expect, it } from "vitest";
import { createGitFixture, runGit } from "../git-fixture.test-fixture.js";
import { reconcileRepository } from "../repository-reconciliation.js";
import {
	abortAbandonedRebase,
	prepareRebase,
	publishRebase,
	type RebaseInput,
	startRebase,
	verifyRebase,
} from "./git.js";

function git(path: string, ...args: string[]) {
	const env = { ...process.env };
	for (const name of [
		"GIT_AUTHOR_NAME",
		"GIT_AUTHOR_EMAIL",
		"GIT_AUTHOR_DATE",
		"GIT_COMMITTER_NAME",
		"GIT_COMMITTER_EMAIL",
		"GIT_COMMITTER_DATE",
	])
		delete env[name];
	return runGit(path, args, {
		...env,
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_EDITOR: "true",
	});
}
const copyRepositories = createGitFixture(createTemplate);

function createTemplate(root: string, conflicting = true) {
	git(root, "init", "--bare", "remote.git");
	git(root, "clone", "remote.git", "work");
	const path = join(root, "work");
	git(path, "config", "commit.gpgsign", "false");
	git(path, "config", "user.name", "Original Author");
	git(path, "config", "user.email", "author@example.test");
	function commitFile(file: string, content: string, message: string, ...args: string[]) {
		writeFileSync(join(path, file), content);
		git(path, "add", ".");
		git(path, "commit", "-m", message, ...args);
	}
	git(path, "checkout", "-b", "main");
	commitFile("file", "original\n", "initial");
	git(path, "checkout", "-b", "work");
	commitFile("file", "feature\n", "feature", "--signoff");
	const headSha = git(path, "rev-parse", "HEAD");
	git(path, "checkout", "main");
	commitFile(conflicting ? "file" : "other", "base\n", "base");
	const baseSha = git(path, "rev-parse", "HEAD");
	git(path, "checkout", "work");
	git(path, "push", "origin", "main", "work");
	return { headSha, baseSha };
}

function fixture(conflicting = true) {
	const { root, data: template } = copyRepositories(conflicting);
	const path = join(root, "work");
	git(path, "remote", "set-url", "origin", join(root, "remote.git"));
	const input: RebaseInput = {
		projectKey: "repo",
		path,
		workBranch: "work",
		conflict: {
			owner: "owner",
			repo: "repo",
			prNumber: 1,
			headBranch: "work",
			baseBranch: "main",
			headSha: template.headSha,
			baseSha: template.baseSha,
			url: "https://git.test/owner/repo/pulls/1",
		},
	};
	return { input, root, path };
}
function resolve(input: RebaseInput) {
	writeFileSync(join(input.path, "file"), "feature and base\n");
	git(input.path, "add", "file");
	git(input.path, "rebase", "--continue");
}
// Each scenario runs dozens of real Git subprocesses, including clones, fetches and rebases.
// Allow slow POSIX runners without raising the budget for ordinary unit tests.
describe("repository rebase with real remotes", { timeout: 60_000 }, () => {
	it("rejects changed origin and push endpoints after preparation", () => {
		const { input, path, root } = fixture(false);
		prepareRebase(input);
		git(path, "remote", "set-url", "--push", "origin", join(root, "elsewhere.git"));
		expect(() => publishRebase(input)).toThrow("origin changed");
		git(path, "config", "--unset", "remote.origin.pushurl");
		git(path, "remote", "set-url", "origin", join(root, "elsewhere.git"));
		expect(() => startRebase(input)).toThrow("origin changed");
	});
	it.each([false, true])("rejects a rewritten base (already prepared: %s)", (prepared) => {
		const { input, path } = fixture(false);
		if (prepared) prepareRebase(input);
		git(path, "push", "--force", "origin", `${git(path, "rev-parse", "main^")}:refs/heads/main`);
		expect(() => (prepared ? startRebase(input) : prepareRebase(input))).toThrow();
	});

	it("resumes an interrupted conflict, preserves authors and sign-offs, and retries publication after a lost response", () => {
		const { input, path, root } = fixture();
		git(path, "config", "user.name", "Repair Committer");
		git(path, "config", "user.email", "repair@example.test");
		expect(startRebase(input).status).toBe("rebasing");
		expect(() => verifyRebase(input)).toThrow("incomplete");
		// Older preparations remain resumable after a worker replacement.
		const file = join(path, ".git/leitwerk-rebase.json");
		const stored = JSON.parse(readFileSync(file, "utf8"));
		delete stored.originUrl;
		delete stored.originPushUrl;
		delete stored.baseBranch;
		writeFileSync(file, JSON.stringify(stored));
		expect(startRebase(input).originalHead).toBe(input.conflict.headSha);
		resolve(input);
		const resolved = readFileSync(join(path, "file"), "utf8");
		writeFileSync(join(path, "file"), "dirty");
		expect(() => publishRebase(input)).toThrow("clean worktree");
		writeFileSync(join(path, "file"), resolved);
		git(path, "checkout", "main");
		expect(() => publishRebase(input)).toThrow("tracked work branch");
		git(path, "checkout", "work");
		const result = verifyRebase(input);
		expect(result.changed).toBe(true);
		expect(git(path, "show", "-s", "--format=%an <%ae>")).toBe(
			"Original Author <author@example.test>",
		);
		expect(git(path, "show", "-s", "--format=%B")).toContain(
			"Signed-off-by: Original Author <author@example.test>",
		);
		expect(publishRebase(input).headSha).toBe(result.headSha);
		expect(git(join(root, "remote.git"), "rev-parse", "refs/heads/work")).toBe(result.headSha);
		expect(publishRebase(input).headSha).toBe(result.headSha);
		expect(git(join(root, "remote.git"), "rev-parse", "refs/heads/work")).toBe(result.headSha);
	});

	it("rejects remote changes before preparation and between publication check and push", () => {
		const { input, root, path } = fixture();
		startRebase(input);
		resolve(input);
		git(root, "clone", "--branch", "work", "remote.git", "other");
		const other = join(root, "other");
		git(other, "config", "user.name", "Other");
		git(other, "config", "user.email", "other@example.test");
		git(other, "commit", "--allow-empty", "-m", "concurrent");
		git(other, "push", "origin", "work");
		const concurrentHead = git(other, "rev-parse", "HEAD");
		expect(() => prepareRebase({ ...input, path: other })).toThrow("changed before repair");
		expect(() => publishRebase(input)).toThrow("Concurrent remote change");
		git(join(root, "remote.git"), "update-ref", "refs/heads/work", input.conflict.headSha);
		// Move the remote after leitwerk's precheck but before push advertises refs.
		// A plain force push would overwrite this update; the captured lease must not.
		const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
		const receivePack = join(root, "receive-pack");
		writeFileSync(
			receivePack,
			`#!/bin/sh\nset -e\n${quote(resolveGitBinary())} --git-dir=${quote(join(root, "remote.git"))} update-ref refs/heads/work ${concurrentHead}\nexec ${quote(resolveGitBinary())} receive-pack "$@"\n`,
			{ mode: 0o700 },
		);
		git(path, "config", "remote.origin.receivepack", quote(receivePack));
		expect(() => publishRebase(input)).toThrow();
		expect(git(join(root, "remote.git"), "rev-parse", "refs/heads/work")).toBe(concurrentHead);
	});
	it("does not rewrite a stale conflict report that merges cleanly", () => {
		const { input } = fixture(false);
		expect(startRebase(input).status).toBe("clean");
		expect(publishRebase(input)).toMatchObject({ headSha: input.conflict.headSha, changed: false });
	});
	it("rebases clean but behind branches and publishes with the original lease", () => {
		const { input, path, root } = fixture(false);
		input.conflict.reason = "behind";
		expect(startRebase(input).status).toBe("rebasing");
		const result = publishRebase(input);
		expect(git(join(root, "remote.git"), "rev-parse", "refs/heads/work")).toBe(result.headSha);
		expect(result.changed).toBe(true);
		expect(git(path, "merge-base", "--is-ancestor", input.conflict.baseSha, result.headSha)).toBe(
			"",
		);
		expect(readFileSync(join(path, "other"), "utf8")).toBe("base\n");
		expect(publishRebase(input).headSha).toBe(result.headSha);
		expect(git(join(root, "remote.git"), "rev-parse", "refs/heads/work")).toBe(result.headSha);
	});
	it("does not rewrite a behind report when the base is already incorporated", () => {
		const { input, path } = fixture(false);
		git(path, "rebase", "main");
		git(path, "push", "--force-with-lease", "origin", "work");
		input.conflict.headSha = git(path, "rev-parse", "HEAD");
		input.conflict.reason = "behind";
		expect(startRebase(input).status).toBe("clean");
		expect(publishRebase(input).changed).toBe(false);
	});
	it("retains the original head before rebase starts and rejects an aborted repair", () => {
		const { input, path } = fixture();
		prepareRebase(input);
		expect(git(path, "rev-parse", "refs/leitwerk/rebase-original")).toBe(input.conflict.headSha);
		expect(
			JSON.parse(readFileSync(join(path, ".git/leitwerk-rebase.json"), "utf8")).originalHead,
		).toBe(input.conflict.headSha);
		startRebase(input);
		git(path, "rebase", "--abort");
		expect(() => verifyRebase(input)).toThrow();
		expect(git(path, "rev-parse", "refs/leitwerk/rebase-original")).toBe(input.conflict.headSha);
	});
	it("aborts an abandoned Leitwerk-owned rebase so reconciliation can run", async () => {
		const { input, path } = fixture();
		expect(startRebase(input).status).toBe("rebasing");
		expect(existsSync(join(path, ".git/leitwerk-rebase.json"))).toBe(true);
		expect(
			abortAbandonedRebase({
				projectKey: input.projectKey,
				path: input.path,
				workBranch: input.workBranch,
			}),
		).toBe(true);
		expect(git(path, "rev-parse", "HEAD")).toBe(input.conflict.headSha);
		expect(existsSync(join(path, ".git/leitwerk-rebase.json"))).toBe(false);
		const reconciled = await reconcileRepository({
			projectKey: input.projectKey,
			repoPath: input.path,
			workBranch: input.workBranch,
			baseBranch: input.conflict.baseBranch,
			baselineSha: input.conflict.headSha,
			gitIdentity: { name: "Repair", email: "repair@example.test" },
		});
		expect(reconciled.status).toBe("unchanged");
	});
	it("does not abort an unrelated manual rebase", async () => {
		const { input, path } = fixture();
		try {
			git(path, "rebase", "main");
		} catch {
			// Expected conflict leaves a manual rebase in progress.
		}
		expect(
			abortAbandonedRebase({
				projectKey: input.projectKey,
				path: input.path,
				workBranch: input.workBranch,
			}),
		).toBe(false);
		expect(() =>
			reconcileRepository({
				projectKey: input.projectKey,
				repoPath: input.path,
				workBranch: input.workBranch,
				baseBranch: input.conflict.baseBranch,
				baselineSha: input.conflict.headSha,
				gitIdentity: { name: "Repair", email: "repair@example.test" },
			}),
		).toThrow(/unrelated rebase/);
	});
});
