import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repositoryGitArgs, repositoryGitSubprocessEnv } from "@leitwerk-dev/process-sdk";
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
			env: repositoryGitSubprocessEnv(key, { GIT_TERMINAL_PROMPT: "0" }),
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

export function publishPlanFile(input: {
	git: Git;
	branch: string;
	parent: string;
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
	const current = planHead(git, branch);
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
	git(["push", `--force-with-lease=${ref}:${expected ?? ""}`, "origin", `${sha}:${ref}`]);
	if (planHead(git, branch) !== sha) throw new Error(`Could not confirm plan push to ${branch}`);
	return sha;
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
	if (git(["rev-parse", "FETCH_HEAD"]).trim() !== sha)
		throw new Error("The implementation branch changed before the approved plan was imported");
	git(["merge", "--ff-only", sha]);
}
