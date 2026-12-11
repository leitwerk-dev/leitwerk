import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repositoryGitArgs, repositoryGitCommitEnv } from "@leitwerk-dev/process-sdk";
import { resolveGitBinary } from "@leitwerk-dev/process-sdk/git-binary";

export class PlanBranchChangedError extends Error {}

type Git = (args: readonly string[], input?: string) => string;

export function planPath(issue: number, stage: "pending" | "approved") {
	return `docs/plans/${stage}/${issue}.md`;
}

export function planBranch(issue: number) {
	return `leitwerk/plan-${issue}`;
}

function gitAt(cwd: string, key: string): Git {
	return (args, input) =>
		execFileSync(resolveGitBinary(), repositoryGitArgs(args), {
			cwd,
			input,
			env: repositoryGitCommitEnv(key),
			encoding: "utf8",
			stdio: ["pipe", "pipe", "pipe"],
			timeout: 60_000,
			maxBuffer: 4 * 1024 * 1024,
		});
}

export function withPlanGit<T>(
	project: { key: string; repoLocator: string },
	run: (git: Git) => T,
): T {
	const remote = project.repoLocator;
	const dir = mkdtempSync(join(tmpdir(), "leitwerk-plan-"));
	try {
		const git = gitAt(dir, project.key);
		git(["clone", "--no-checkout", "--", remote, "."]);
		return run(git);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

export function planHead(git: Git, branch: string): string | undefined {
	const ref = `refs/heads/${branch}`;
	return git(["ls-remote", "--refs", "origin", ref]).trim().split("\t")[0] || undefined;
}

export function readPlan(git: Git, sha: string, path: string) {
	if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error("Invalid plan revision");
	const entries = git(["ls-tree", sha, "--", path]).trim();
	if (!/^100644 blob [a-f0-9]{40}\t/.test(entries))
		throw new Error(`Expected a regular plan file at ${path}`);
	const content = git(["show", `${sha}:${path}`]);
	if (!content.trim()) throw new Error(`Plan at ${path} is empty`);
	return content;
}

function fetchBranchHead(git: Git, branch: string): string {
	git(["fetch", "--no-tags", "origin", `refs/heads/${branch}`]);
	// The branch can move between ls-remote and fetch. Check the commit Git actually fetched.
	return git(["rev-parse", "FETCH_HEAD"]).trim();
}

function publishedPlanStatus(git: Git, branch: string, sha: string, expected?: string) {
	const observed = planHead(git, branch);
	if (expected === undefined || !observed || observed === sha || observed === expected)
		return { head: observed, published: observed === sha };

	// A reviewer can build on the published revision before verification runs.
	const head = fetchBranchHead(git, branch);
	try {
		git(["merge-base", "--is-ancestor", sha, head]);
		return { head, published: true };
	} catch (error) {
		if (error instanceof Error && "status" in error && error.status === 1)
			return { head, published: false };
		throw error;
	}
}

export function publishPlanFile(input: {
	git: Git;
	branch: string;
	parent: string;
	// Only revisions of an existing plan PR have an expected remote head.
	expected?: string;
	path: string;
	markdown: string;
	remove?: string;
	identity: { name: string; email: string };
	message: string;
}) {
	const { git, branch, parent, expected, path, markdown, remove, identity, message } = input;
	if (!markdown.trim()) throw new Error("Cannot publish an empty plan");
	const ref = `refs/heads/${branch}`;
	const observed = planHead(git, branch);
	// The temporary clone may predate the commit reported by ls-remote.
	const current =
		expected !== undefined && observed && observed !== expected
			? fetchBranchHead(git, branch)
			: observed;
	git(["read-tree", parent]);
	if (remove) {
		if (git(["ls-files", "--", path]).trim())
			throw new Error(`Approved plan already exists at ${path}`);
		git(["update-index", "--force-remove", "--", remove]);
	}
	const blob = git(["hash-object", "-w", "--stdin"], markdown).trim();
	git(["update-index", "--add", "--cacheinfo", `100644,${blob},${path}`]);
	const tree = git(["write-tree"]).trim();
	if (current !== expected) {
		// A retry may find the same plan tree published by a prior attempt on this parent.
		if (current && git(["show", "-s", "--format=%T %P", current]).trim() === `${tree} ${parent}`)
			return current;
		throw new PlanBranchChangedError(`Branch ${branch} changed before plan publication`);
	}
	if (current && git(["rev-parse", `${parent}^{tree}`]).trim() === tree) return current;
	const sha = git([
		"-c",
		`user.name=${identity.name}`,
		"-c",
		`user.email=${identity.email}`,
		"commit-tree",
		tree,
		"-p",
		parent,
		"-m",
		`${message}\n\nSigned-off-by: ${identity.name} <${identity.email}>`,
	]).trim();
	let pushFailure: { error: unknown } | undefined;
	try {
		git(["push", `--force-with-lease=${ref}:${expected ?? ""}`, "origin", `${sha}:${ref}`]);
	} catch (error) {
		// The remote can accept the commit even when Git reports a lost response.
		pushFailure = { error };
	}
	let confirmation: ReturnType<typeof publishedPlanStatus>;
	try {
		confirmation = publishedPlanStatus(git, branch, sha, expected);
	} catch (error) {
		throw pushFailure ? pushFailure.error : error;
	}
	if (confirmation.published) return sha;
	if (pushFailure ? confirmation.head !== expected : expected !== undefined)
		throw new PlanBranchChangedError(`Branch ${branch} changed during plan publication`, {
			cause: pushFailure?.error,
		});
	if (pushFailure) throw pushFailure.error;
	throw new Error(`Could not confirm plan push to ${branch}`);
}

export function syncImplementationCheckout(
	project: { key: string; fsPath: string; workBranch: string },
	sha: string,
) {
	const git = gitAt(project.fsPath, project.key);
	if (
		git(["branch", "--show-current"]).trim() !== project.workBranch ||
		git(["status", "--porcelain"]).trim()
	)
		throw new Error("The implementation checkout must be clean and on its work branch");
	const ref = `refs/heads/${project.workBranch}`;
	git(["fetch", "origin", `${ref}:refs/remotes/origin/${project.workBranch}`]);
	// Start implementation from the exact commit that moved the merged plan into the approved folder.
	if (git(["rev-parse", "FETCH_HEAD"]).trim() !== sha)
		throw new Error("The implementation branch changed before the approved plan was imported");
	git(["merge", "--ff-only", sha]);
}
