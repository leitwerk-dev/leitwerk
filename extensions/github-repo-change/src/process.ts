import {
	createPullRequestChangeProcess,
	publicationObject as object,
	type PublicationSource,
	pullRequestPublicationDefaults,
	readPublicationState,
} from "@leitwerk-dev/coding/repository-change-publication";
import type { RepositoryChangeState } from "@leitwerk-dev/coding/repository-change-state";
import {
	type GitHubPullRequest,
	githubCheckEvidenceKey,
	type GitHubIssueWatcherEvent,
	githubExternal,
	githubIssueWatcherSource,
} from "@leitwerk-dev/github";
import type { createGitHubRepoChangeLauncher } from "./launcher.js";
import {
	type GitHubRepoChangeParams,
	githubRepoChangeParamsCodec,
	isIssueOrigin,
} from "./params.js";
import { verifyRecoveryPullRequest } from "./startup-recovery.js";
import { githubPlanReview } from "./plan-review.js";
import { planBranch } from "./plan-review-git.js";

const remote = (state: RepositoryChangeState) => readPublicationState(state, "githubRepoChange");

/** @public */
export function createGitHubRepoChangeProcess(
	launcher: ReturnType<typeof createGitHubRepoChangeLauncher>,
	docker: boolean,
) {
	const sharedSources = pullRequestPublicationDefaults<GitHubRepoChangeParams>(
		"github",
		"GitHub",
		githubExternal,
		(params) => params.githubProfile,
		(params) => (isIssueOrigin(params) ? params : undefined),
		"name",
		{
			id: "repair_github_checks",
			label: "GitHub checks",
			tools: ["github_get_ci_diagnostics", "github_update_pull_request"],
			prompt: (current) =>
				`Diagnose failed GitHub checks for request #${current.prNumber}, head ${current.headSha}. Use github_get_ci_diagnostics with pullRequestNumber and headSha to inspect failed check annotations and bounded Actions job logs before changing anything. Fix repository causes, commit history policy failures on the work branch (such as missing DCO Signed-off-by trailers, by amending or rebasing commits with --signoff), or pull request metadata (such as updating a non-conventional PR title, or refreshing the PR description when repairs materially change the diff while keeping any existing issue link and Leitwerk process footer, with github_update_pull_request). Call changes_ready for repository or branch commit changes, no_changes when only PR metadata changed or after an explicit provider restart or a justified diagnosis that no repository change is needed, or cannot_repair when operator action is required.`,
		},
		{
			updatePullRequestTool: "github_update_pull_request",
			feedbackDiscussionReplies: true,
			feedbackSourceIssueNumber: (params) =>
				isIssueOrigin(params) && params.workBranch === `leitwerk/issue-${params.issueNumber}`
					? params.issueNumber
					: undefined,
		},
	);
	const { requirePr } = sharedSources;
	const failedPipeline = githubExternal.checks<GitHubRepoChangeParams, RepositoryChangeState>(
		({ params, state }) => ({
			profile: params.githubProfile,
			owner: params.owner,
			repo: params.repo,
			prNumber: requirePr(state).prNumber,
			headSha: requirePr(state).headSha,
			afterKey: remote(state).pipeline?.evidenceKey as string | undefined,
		}),
	);

	const sources: PublicationSource<GitHubRepoChangeParams>[] = [
		sharedSources.conflict(
			githubExternal.pullRequestState(({ params, state }) => ({
				profile: params.githubProfile,
				owner: params.owner,
				repo: params.repo,
				prNumber: requirePr(state).prNumber,
				headSha: requirePr(state).headSha,
				lastConflictKey: remote(state).lastConflictKey,
				feedbackCursor: 0,
				eventKinds: ["merge_conflict"],
				pollInterval: "30s",
			})),
		),
		sharedSources.feedback,
		{
			id: "github_failure_repair",
			operatorId: "github_failure_operator",
			kind: "failure",
			label: "Repair failed GitHub checks",
			source: failedPipeline,
			read: ({ state, event }) => {
				const checks = object(object(event).checks);
				const current = requirePr(state);
				if (checks.headSha !== current.headSha) throw new Error("Stale GitHub check evidence");
				const failed = Array.isArray(checks.failed) ? checks.failed : [];
				return {
					kind: "failure",
					pipeline: {
						number: 0,
						status: "failure",
						...checks,
						evidenceKey: githubCheckEvidenceKey(current.headSha, failed),
					},
				};
			},
		},
		...sharedSources.terminal,
		sharedSources.cancelled,
	];
	return createPullRequestChangeProcess("github", "GitHub", docker, {
		paramsCodec: githubRepoChangeParamsCodec,
		launcher: launcher.launcher,
		workflow: launcher.workflow,
		planReview: githubPlanReview(),
		publication: {
			...sharedSources.adapter,
			sources,
			async reconcileTerminal(ctx, current, request) {
				const { recoveryHeadSha } = object(request);
				if (recoveryHeadSha !== undefined) {
					const pr = (await ctx.callIntegrationTool("github_get_pull_request", {
						projectKey: "repo",
						pullRequestNumber: request.number,
					})) as GitHubPullRequest;
					verifyRecoveryPullRequest(pr, ctx.params, ctx.process.id, current);
					if (
						pr.state !== "closed" ||
						pr.merged !== request.merged ||
						pr.head.sha !== recoveryHeadSha
					)
						throw new Error(
							"Tracked GitHub pull request changed before delivery. Retry only if it is closed at the recorded head with the same merge status. Otherwise review the process and any linked issue manually.",
						);
				}
				await sharedSources.adapter.reconcileTerminal(ctx, current, request);
			},
		},
		watcher: {
			source: githubIssueWatcherSource,
			preparationChecks: launcher.preparationChecks,
			async resolveLaunchConfig(event: GitHubIssueWatcherEvent) {
				const launch = await launcher.launcher.resolveIssueLaunchConfig(event);
				if (!event.planLabel) return launch;
				return {
					...launch,
					params: { ...launch.params, planLabel: event.planLabel },
					projects: launch.projects?.map((project) => ({
						...project,
						metadata: {
							...project.metadata,
							"leitwerk.githubPlanBranch": planBranch(event.issue.number),
						},
					})),
				};
			},
		},
	});
}
