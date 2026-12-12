import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { trimToNull, type WorkerErrorClass } from "@leitwerk-dev/domain";
import { repositoryGitArgs, repositoryGitSubprocessEnv } from "@leitwerk-dev/process-sdk";
import { resolveGitBinary } from "@leitwerk-dev/process-sdk/git-binary";
import {
	pushWasRejected,
	type RepositoryPublicationReceipt,
	readPublicationReceipt,
	readRepositoryBinding,
	repositoryBindingMatches,
	savePublicationReceipt,
} from "./repository-publication-receipt.js";
import { assertSafeSubmoduleStaging } from "./submodule-staging.js";

/** @public */
export interface GitIdentity {
	/** @public */
	name: string;
	/** @public */
	email: string;
}

/** @internal */
export class DeterministicGitError extends Error {
	/** @internal */
	readonly errorClass: WorkerErrorClass = "git_error";

	/** @internal */
	constructor(message: string) {
		super(message);
		this.name = "DeterministicGitError";
	}
}

/** @internal */
export class RemoteBranchChangedError extends DeterministicGitError {
	constructor() {
		super("The remote source branch changed before publication; reconcile and validate again");
	}
}

interface GitExecResult {
	ok: boolean;
	stdout: string;
	stderr: string;
}

function gitConfigIdentityEnv(projectKey: string): NodeJS.ProcessEnv {
	const env = repositoryGitSubprocessEnv(projectKey, { GIT_TERMINAL_PROMPT: "0" });
	for (const key of [
		"GIT_AUTHOR_NAME",
		"GIT_AUTHOR_EMAIL",
		"GIT_AUTHOR_DATE",
		"GIT_COMMITTER_NAME",
		"GIT_COMMITTER_EMAIL",
		"GIT_COMMITTER_DATE",
	])
		delete env[key];
	return env;
}

function gitIdentityArgs(identity: GitIdentity): string[] {
	const name = trimToNull(identity.name);
	const email = trimToNull(identity.email);
	if (!name || !email || /[\r\n\0]/.test(name) || /[\r\n\0]/.test(email)) {
		throw new DeterministicGitError("Git identity requires a valid name and email");
	}
	return ["-c", `user.name=${name}`, "-c", `user.email=${email}`];
}

function repositoryGit(projectKey: string, repoPath: string) {
	function runGit(args: readonly string[], identity?: GitIdentity): GitExecResult {
		const trustedArgs = identity ? [...gitIdentityArgs(identity), ...args] : args;
		try {
			const stdout = execFileSync(resolveGitBinary(), repositoryGitArgs(trustedArgs), {
				cwd: repoPath,
				encoding: "utf8",
				env: gitConfigIdentityEnv(projectKey),
				stdio: ["ignore", "pipe", "pipe"],
			});
			return { ok: true, stdout, stderr: "" };
		} catch (error) {
			const execError = error as {
				stdout?: string | Buffer;
				stderr?: string | Buffer;
				message?: string;
			};
			return {
				ok: false,
				stdout: execError.stdout?.toString() ?? "",
				stderr: execError.stderr?.toString() ?? trimToNull(execError.message) ?? "",
			};
		}
	}

	function checkedGit(
		args: readonly string[],
		failureMessage: string,
		identity?: GitIdentity,
	): string {
		const result = runGit(args, identity);
		if (!result.ok) {
			const detail = trimToNull(result.stderr) ?? trimToNull(result.stdout) ?? "unknown git error";
			throw new DeterministicGitError(`${failureMessage}: ${detail}`);
		}
		return result.stdout.trim();
	}

	function git(...args: string[]): string {
		return checkedGit(args, `git ${args.join(" ")} failed in '${repoPath}'`);
	}

	function gitOrNull(...args: string[]): string | null {
		const result = runGit(args);
		return result.ok ? trimToNull(result.stdout) : null;
	}

	const workingTreeStatus = () => git("status", "--porcelain", "--ignore-submodules=dirty");

	function conflictedFiles(): string[] {
		return (gitOrNull("diff", "--name-only", "--diff-filter=U") ?? "")
			.split(/\r?\n/)
			.map((line) => line.trim())
			.filter(Boolean);
	}

	function mergeInProgress(): boolean {
		const gitDir = git("rev-parse", "--git-dir");
		return existsSync(path.resolve(repoPath, gitDir, "MERGE_HEAD"));
	}

	function assertGitIdentity(identity: GitIdentity): void {
		if (
			!runGit(["var", "GIT_AUTHOR_IDENT"], identity).ok ||
			!runGit(["var", "GIT_COMMITTER_IDENT"], identity).ok
		) {
			throw new DeterministicGitError("Git author/committer identity is not configured");
		}
	}

	function commitIfDirty(commitMessage: string, identity: GitIdentity, signoff = false): string {
		if (!workingTreeStatus()) return git("rev-parse", "HEAD");
		assertGitIdentity(identity);
		checkedGit(["add", "--all"], "Failed to stage the completed change");
		checkedGit(
			["commit", "--no-gpg-sign", ...(signoff ? ["--signoff"] : []), "-m", commitMessage],
			"Commit failed",
			identity,
		);
		const remaining = workingTreeStatus();
		if (remaining)
			throw new DeterministicGitError(`Commit left uncommitted changes:\n${remaining}`);
		return git("rev-parse", "HEAD");
	}

	function pushAndVerify(
		branch: string,
		expectedHeadSha: string,
		expectedRemoteHead?: string | null,
		allowHistoryRewrite = false,
	): string {
		const ref = `refs/heads/${branch}`;
		const pushTarget = `origin/${branch}`;
		const observed = git("ls-remote", "--heads", "origin", ref).split(/\s+/)[0] || null;
		const lease = expectedRemoteHead === undefined ? observed : expectedRemoteHead;
		const directory = git("rev-parse", "--absolute-git-dir");
		const binding = readRepositoryBinding(git, branch);
		if (binding.origin !== binding.pushOrigin)
			throw new DeterministicGitError("Fetch and push endpoints must match for publication");
		const previous = readPublicationReceipt(directory);
		if (!repositoryBindingMatches(previous, binding))
			throw new DeterministicGitError("Repository publication receipt binding changed");
		const receipt: RepositoryPublicationReceipt = {
			...binding,
			expectedHead: lease,
			candidate: expectedHeadSha,
			status: "attempting",
		};
		// Recover a successful push whose acknowledgement was lost.
		if (observed === expectedHeadSha) {
			const recovered =
				previous?.candidate === expectedHeadSha && previous.status !== "rejected"
					? previous
					: receipt;
			savePublicationReceipt(directory, { ...recovered, status: "accepted" });
			return pushTarget;
		}
		if (previous?.status === "attempting")
			throw new DeterministicGitError(
				"A prior publication is unresolved; retain local work and reconcile its exact candidate first",
			);
		if (previous?.status === "accepted" && previous.candidate === expectedHeadSha)
			throw new RemoteBranchChangedError();
		if (observed !== lease) throw new RemoteBranchChangedError();
		if (
			lease &&
			!allowHistoryRewrite &&
			!runGit(["merge-base", "--is-ancestor", lease, expectedHeadSha]).ok
		)
			throw new DeterministicGitError(
				"Ordinary publication must preserve the captured remote head",
			);
		savePublicationReceipt(directory, receipt);
		const pushed = runGit([
			"push",
			"--porcelain",
			"--no-follow-tags",
			"--recurse-submodules=no",
			`--force-with-lease=${ref}:${lease ?? ""}`,
			"origin",
			`${expectedHeadSha}:${ref}`,
		]);
		if (!pushed.ok) {
			if (pushWasRejected(pushed.stdout))
				savePublicationReceipt(directory, { ...receipt, status: "rejected" });
			const latest = git("ls-remote", "--heads", "origin", ref).split(/\s+/)[0] || null;
			if (latest === expectedHeadSha) {
				savePublicationReceipt(directory, { ...receipt, status: "accepted" });
				return pushTarget;
			}
			if (latest !== lease) throw new RemoteBranchChangedError();
			throw new DeterministicGitError(`Failed to push HEAD to '${pushTarget}': ${pushed.stderr}`);
		}
		savePublicationReceipt(directory, { ...receipt, status: "accepted" });
		const remoteHead = gitOrNull("ls-remote", "--heads", "origin", ref)?.split(/\s+/)[0]?.trim();
		if (remoteHead !== expectedHeadSha) throw new RemoteBranchChangedError();
		return pushTarget;
	}

	return {
		runGit,
		git,
		workingTreeStatus,
		conflictedFiles,
		mergeInProgress,
		commitIfDirty,
		pushAndVerify,
	};
}

/** Inspect staged, unstaged, untracked, and already committed unpublished changes. @public */
export function repositoryHasChanges(
	repoPath: string,
	baseBranch: string,
	projectKey = "repo",
): boolean {
	const { git, workingTreeStatus } = repositoryGit(projectKey, repoPath);
	return Boolean(workingTreeStatus() || git("diff", "--name-only", `origin/${baseBranch}...HEAD`));
}

export function firstPublishedCommitSubject(
	projectKey: string,
	repoPath: string,
	baseBranch: string,
	headSha: string,
): string {
	const { git } = repositoryGit(projectKey, repoPath);
	const first = git(
		"rev-list",
		"--reverse",
		"--first-parent",
		`origin/${baseBranch}..${headSha}`,
	).split("\n", 1)[0];
	if (!first)
		throw new DeterministicGitError("No published change commit to title the merge request");
	return git("show", "-s", "--format=%s", first);
}

/** Identify a verified push from an earlier delivery attempt. @internal */
export function hasWorkBranchPublicationReceipt(
	input: { projectKey: string; repoPath: string; workBranch: string },
	headSha: string,
): boolean {
	const { git } = repositoryGit(input.projectKey, input.repoPath);
	const receipt = readPublicationReceipt(git("rev-parse", "--absolute-git-dir"));
	return (
		receipt?.status === "accepted" &&
		receipt.candidate === headSha &&
		receipt.expectedHead !== headSha &&
		repositoryBindingMatches(receipt, readRepositoryBinding(git, input.workBranch))
	);
}

/** Commit the current workspace change and non-force push only the feature branch. */
/** @public */
export function commitAndPushWorkBranch(input: {
	/** @public */ projectKey?: string;
	/** @public */
	repoPath: string;
	/** @public */
	workBranch: string;
	/** @public */
	commitMessage: string;
	/** @public */
	gitIdentity: GitIdentity;
	/** Append a Git Signed-off-by trailer (`git commit --signoff`). @public */
	signoff?: boolean;
	/** Captured remote head; null requires branch creation. @internal */
	expectedRemoteHead?: string | null;
	/** Require explicit staging of submodule Git link changes. @internal */
	protectSubmodules?: boolean;
	/** Allow pushing rewritten branch history (guarded by --force-with-lease) during CI repair. @internal */
	allowHistoryRewrite?: boolean;
}) {
	const repoPath = path.resolve(input.repoPath);
	const { runGit, git, conflictedFiles, mergeInProgress, commitIfDirty, pushAndVerify } =
		repositoryGit(input.projectKey ?? "repo", repoPath);
	if (!existsSync(repoPath) || !runGit(["rev-parse", "--git-dir"]).ok) {
		throw new DeterministicGitError(
			`Repository workspace '${repoPath}' does not exist or is not a git repository`,
		);
	}
	const branch = git("branch", "--show-current");
	if (branch !== input.workBranch) {
		throw new DeterministicGitError(
			`Expected '${repoPath}' to be checked out on '${input.workBranch}', but found '${branch || "detached HEAD"}'`,
		);
	}
	if (!trimToNull(input.commitMessage)) {
		throw new DeterministicGitError("A generated commit message is required before publication");
	}
	const conflicts = conflictedFiles();
	if (mergeInProgress() || conflicts.length > 0) {
		throw new DeterministicGitError(
			`Cannot publish a work branch with unresolved conflicts: ${conflicts.join(", ") || "merge in progress"}`,
		);
	}
	if (input.protectSubmodules) assertSafeSubmoduleStaging((args) => git(...args));
	const headSha = commitIfDirty(input.commitMessage, input.gitIdentity, input.signoff === true);
	return {
		/** @public */
		headSha,
		/** @internal */
		pushTarget: pushAndVerify(
			input.workBranch,
			headSha,
			input.expectedRemoteHead,
			input.allowHistoryRewrite === true,
		),
	};
}
