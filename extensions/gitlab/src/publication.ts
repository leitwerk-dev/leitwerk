import {
	type MergeRequestTitleUpdate,
	type PublicationContext,
	type PublicationEvidence,
	type PublicationParams,
	type PublicationRequest,
	type PublicationSource,
	type PublicationState,
	publicationRequestCopy,
	type PublicationReconciliationContext as RemoteContext,
	type RepositoryChangePublicationAdapter,
	resolvePullRequestGitIdentity,
} from "@leitwerk-dev/coding/repository-change-publication";
import { TurnPreparationSupersededError } from "@leitwerk-dev/process-sdk";
import { prepareGitLabCiFailure } from "./ci-failure-preparation.js";
import { CI_FAILURE_SUPERSEDED_MESSAGE, CI_FAILURE_TOOL } from "./ci-failure-transfer.js";
import type { GitLabMergeRequest } from "./client.js";
import type { GitLabDeliveryObservation, GitLabSourceConfig } from "./external.js";
import { gitlabMaintenanceSource } from "./maintenance.js";
import { registerGitLabPublicationMaintenance } from "./publication-maintenance.js";

const HISTORY_REWRITE_AUTHORIZATION = "Leitwerk: allow commit rewrite";

/** @public */
export interface GitLabPublicationParams extends PublicationParams {
	/** @internal */
	gitlabProfile: string;

	/** @internal */
	projectId: number;

	/** @internal */
	origin: string;

	/** @internal */
	issueNumber?: number | null;

	/** @internal */
	issueUrl?: string | null;

	/** @internal */
	triggerLabel?: string | null;

	/** @internal */
	doneLabel?: string | null;
}
/** @internal */
export function assertGitLabBranchBinding(
	mr: GitLabMergeRequest,
	params: Partial<GitLabPublicationParams>,
	projectId = params.projectId,
): void {
	if (
		mr.source_project_id !== projectId ||
		mr.target_project_id !== projectId ||
		mr.source_branch !== params.workBranch ||
		mr.target_branch !== params.baseBranch
	)
		throw new Error("GitLab maintenance branch binding changed");
}

/** @internal */
export const gitlabPublicationRequest = (mr: GitLabMergeRequest): PublicationRequest => ({
	number: mr.iid,
	html_url: mr.web_url,
	merged: mr.state === "merged",
	merge_commit_sha: mr.merge_commit_sha,
});
const callFor =
	(ctx: Pick<PublicationContext<unknown>, "callIntegrationTool">) =>
	<T>(name: string, args: Record<string, unknown> = {}) =>
		ctx.callIntegrationTool(name, { projectKey: "repo", ...args }) as Promise<T>;

/** Shared observation policy for direct and coordinated GitLab delivery. @internal */
export function gitlabPublicationSource(
	params: GitLabPublicationParams & {
		/** @internal */
		gitlabOrigin: string;
	},
	current: PublicationState,
): GitLabSourceConfig {
	if (!current.prNumber || !current.headSha)
		throw new Error("Merge request delivery state is incomplete");
	return {
		profile: params.gitlabProfile,
		origin: params.gitlabOrigin,
		projectId: params.projectId,
		iid: current.prNumber,
		pollInterval: "30s",
		afterKey: current.observationKey,
		feedback: { afterId: current.conversationCursor, quietPeriodMs: 120000 },
		delivery: {
			headSha: current.headSha,
			owner: params.owner,
			repo: params.repo,
			headBranch: params.workBranch,
			baseBranch: params.baseBranch,
			lastConflictKey: current.lastConflictKey,
		},
	};
}

/** @public */
export function gitlabPublicationEvidenceForRequest(
	state: PublicationState,
	event: GitLabDeliveryObservation,
): PublicationEvidence {
	const current = state;
	if (!current.prNumber || !current.headSha)
		throw new Error("Merge request delivery state is incomplete");
	const key = { observationKey: event.observationKey, remoteHeadSha: event.mr.sha };
	if (event.mr.iid !== current.prNumber) throw new Error("Stale GitLab merge request evidence");
	if (event.mr.state === "merged" || event.mr.state === "closed")
		return { kind: "terminal", request: gitlabPublicationRequest(event.mr), ...key };
	if (event.conflict) return { kind: "conflict", conflict: event.conflict, ...key };
	if (event.feedback?.length)
		return {
			kind: "feedback",
			// Leave concurrent CI evidence available after feedback that needs no code change.
			feedbackIds: event.feedback.map((n) => ({
				kind: "inline",
				id: n.id,
				discussionId: n.discussionId,
				...(n.body.split(/\r?\n/, 1)[0].trim() === HISTORY_REWRITE_AUTHORIZATION
					? { requestsHistoryRewrite: true }
					: {}),
			})),
			conversationCursor: Math.max(current.conversationCursor, ...event.feedback.map((n) => n.id)),
			reviewCursor: 0,
			inlineCursor: 0,
			remoteHeadSha: event.mr.sha,
		};
	if (
		event.pipeline?.status === "failed" &&
		(event.pipeline.sha === event.mr.sha || event.pipelineSourceHead === event.mr.sha)
	)
		return { kind: "failure", pipeline: { ...event.pipeline, number: event.pipeline.id }, ...key };
	return { kind: "observed", ...key };
}
/** Shared GitLab publication and repair operations. @public */
export function createGitLabPublicationAdapter<P extends Partial<GitLabPublicationParams>>(
	sources: PublicationSource<P>[],
	namespace = "gitlabRepoChange",
	describeRequest = (ctx: PublicationContext<P>) =>
		publicationRequestCopy(ctx, ctx.params.origin === "issue" ? String(ctx.params.issueUrl) : null),
): RepositoryChangePublicationAdapter<P> {
	async function finalizeIssue(ctx: RemoteContext<P>, pr: PublicationRequest | null) {
		if (ctx.params.origin !== "issue") return;
		const call = callFor(ctx);
		await call("gitlab_finalize_source_issue", {
			issueNumber: ctx.params.issueNumber,
			merged: pr?.merged ?? false,
			triggerLabel: ctx.params.triggerLabel,
			doneLabel: ctx.params.doneLabel,
			writeKey: `gitlab:${ctx.process.id}:${pr?.merged ? "complete-source-issue" : pr ? "remove-source-trigger" : "no-changes-trigger"}`,
		});
		await call("gitlab_add_issue_comment", {
			issueNumber: ctx.params.issueNumber,
			body: !pr
				? "No repository changes were needed. No merge request was opened."
				: pr.merged
					? `Merged ${pr.html_url}${pr.merge_commit_sha ? ` at ${pr.merge_commit_sha}` : ""}.`
					: `Leitwerk stopped because ${pr.html_url} was closed without merge.`,
			writeKey: `gitlab:${ctx.process.id}:${pr ? `${pr.merged ? "merged" : "closed"}-mr-comment` : "no-changes-comment"}`,
		});
	}
	const adapter: RepositoryChangePublicationAdapter<P> = {
		maintenance: {
			source: gitlabMaintenanceSource(),
			ownershipTool: "gitlab_assert_maintenance",
			register: (api, process) => registerGitLabPublicationMaintenance(api, process, adapter),
		},
		namespace,
		prepareSubmodules: true,
		feedbackDiscussionReplies: true,
		async prepareCiFailure(ctx, current, projectKey, reconciledHead) {
			if (reconciledHead !== current.headSha)
				throw new TurnPreparationSupersededError(CI_FAILURE_SUPERSEDED_MESSAGE, {
					projectKey,
					pipelineId: current.pipeline?.number,
					reason: "head_changed",
					reconciledHead,
				});
			const report = (status: "in_progress" | "completed") =>
				ctx.reportProgress({
					title: "Preparing GitLab CI repair",
					steps: [{ id: "ci_traces", label: "Download complete failed-job traces", status }],
				});
			report("in_progress");
			const prepared = await prepareGitLabCiFailure(ctx, current, projectKey);
			if (prepared.status === "superseded") {
				throw new TurnPreparationSupersededError(
					"GitLab CI failure is no longer current for the bound merge request",
					{
						projectKey,
						reason: prepared.reason,
						expected: prepared.expected,
						actual: prepared.actual,
					},
				);
			}
			report("completed");
			return prepared.manifest;
		},
		useInitialCommitSubject: true,
		allowFeedbackHistoryRewrite: true,
		label: "GitLab MR",
		ids: {
			deliver: "deliver_change",
			feedback: "revise_from_merge_request_feedback",
			ciRepair: "repair_gitlab_pipeline",
			operator: "ci_operator_action",
		},
		sources,
		tools: {
			delivery: [
				"gitlab_assert_maintenance",
				"gitlab_ensure_merge_request",
				"gitlab_update_bound_merge_request_title",
				"gitlab_observe_merge_request",
				"gitlab_comment",
				"gitlab_reply",
				"gitlab_get_identity",
				"gitlab_acknowledge_feedback",
				"gitlab_add_issue_comment",
				"gitlab_finalize_source_issue",
			],
			feedback: [
				"gitlab_observe_merge_request",
				"gitlab_get_changes",
				"gitlab_list_merge_request_feedback",
			],
			ci: [CI_FAILURE_TOOL, "gitlab_observe_merge_request"],
		},
		identity: (ctx) => {
			if (!ctx.params.gitlabProfile) throw new Error("GitLab repository binding is not resolved");
			return resolvePullRequestGitIdentity(ctx, "gitlab", ctx.params.gitlabProfile, false);
		},
		async ensureRequest(ctx, initialSubject) {
			if (!initialSubject) throw new Error("Initial commit subject is required for the MR title");
			return gitlabPublicationRequest(
				await callFor(ctx)<GitLabMergeRequest>("gitlab_ensure_merge_request", {
					...describeRequest(ctx),
					title: initialSubject,
				}),
			);
		},
		async updateTitle(ctx, input) {
			return callFor(ctx)<MergeRequestTitleUpdate>("gitlab_update_bound_merge_request_title", {
				...input,
			});
		},
		async observeTerminal(ctx, current) {
			const project = ctx.projects.find((project) => project.key === ctx.repo.get("repo").key);
			if (!current.prNumber && !(project?.metadata?.gitlab as { iid?: number } | undefined)?.iid)
				return null;
			const { mr } = await callFor(ctx)<GitLabDeliveryObservation>("gitlab_observe_merge_request");
			if (mr.state === "opened") assertGitLabBranchBinding(mr, ctx.params);
			return mr.state === "opened" ? null : gitlabPublicationRequest(mr);
		},
		reconcileTerminal: (ctx, _current, pr) => finalizeIssue(ctx, pr),
		unchanged: (ctx) => finalizeIssue(ctx, null),
		async linkIssue(ctx, current) {
			if (ctx.params.origin === "issue")
				await callFor(ctx)("gitlab_add_issue_comment", {
					issueNumber: ctx.params.issueNumber,
					body: `Leitwerk opened merge request ${current.prUrl}.`,
					writeKey: `gitlab:${ctx.process.id}:source-mr-link:${current.prNumber}`,
				});
		},
		async acknowledge(ctx, current) {
			for (const feedback of current.feedbackIds)
				await callFor(ctx)("gitlab_acknowledge_feedback", { noteId: feedback.id });
		},
		async reply(ctx, current) {
			for (const feedback of current.feedbackIds) {
				if (!feedback.discussionId) throw new Error("GitLab feedback discussion is missing");
				await callFor(ctx)("gitlab_reply", {
					discussionId: feedback.discussionId,
					body: `Review follow-up published at ${current.headSha?.slice(0, 8) ?? "the current revision"}.`,
					writeKey: `gitlab:${ctx.process.id}:feedback-reply:${feedback.id}:${current.headSha}`,
				});
			}
		},
		async head(ctx) {
			return (await callFor(ctx)<GitLabDeliveryObservation>("gitlab_observe_merge_request")).mr.sha;
		},
		async afterRebase(ctx, current) {
			await callFor(ctx)("gitlab_comment", {
				body: `Merge conflict repair completed at ${current.headSha}; base ${current.conflict?.baseSha}.`,
				writeKey: `rebase:${ctx.process.id}:${current.lastConflictKey}:${current.headSha}`,
			});
		},
		commitMessage: (kind) =>
			kind === "feedback" ? "fix: address GitLab review feedback" : "fix: repair GitLab pipeline",
		prompt(kind, current) {
			return kind === "feedback"
				? `Address the unseen GitLab feedback for MR !${current.prNumber}: ${JSON.stringify(current.feedbackIds)}. Read the full discussions with gitlab_list_merge_request_feedback, inspect the checkout, and make only justified changes. Call changes_ready when ready to publish, no_changes with an explicit diagnosis when no change is needed, or cannot_repair for operator action.`
				: `Diagnose GitLab pipeline ${current.pipeline?.number} for head ${current.headSha}. Inspect the CI evidence prepared in the workspace before making repository repairs. Call changes_ready to publish, no_changes with a justified diagnosis, or cannot_repair when operator action is needed.`;
		},
	};
	return adapter;
}
