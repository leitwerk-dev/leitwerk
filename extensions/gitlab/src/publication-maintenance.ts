import {
	applyPublicationEvidence,
	createPublicationSelection,
	type PublicationEvidence,
	type PublicationReconciliationContext,
	type PublicationState,
	patchPublicationState,
	publicationFinished,
	type RepositoryChangePublicationAdapter,
	readPublicationState,
	requirePublicationParams,
} from "@leitwerk-dev/coding/repository-change-publication";
import type { RepositoryChangeState } from "@leitwerk-dev/coding/repository-change-state";
import { conflictKey } from "@leitwerk-dev/coding/repository-rebase";
import type { ExtensionProcessDefinition, ServerExtensionAPI } from "@leitwerk-dev/process-sdk";
import { CI_FAILURE_SUPERSEDED_MESSAGE } from "./ci-failure-transfer.js";
import {
	assertGitLabBranchBinding,
	gitLabMergeabilityPending,
	gitLabMergeRepairReason,
} from "./client.js";
import { type GitLabMaintenanceContext, registerGitLabMaintainedProcess } from "./maintenance.js";
import {
	currentGitLabFailure,
	type GitLabPublicationParams,
	gitlabPublicationEvidenceForRequest,
	gitlabPublicationPipeline,
	gitlabPublicationRequest,
} from "./publication.js";

type Pipeline = PublicationState["pipeline"];
function matchesFailedPipeline(a: Pipeline, b: Pipeline, projectId: number) {
	return (
		a?.status === "failed" &&
		a.number === b?.number &&
		(a.project_id ?? projectId) === (b?.project_id ?? projectId)
	);
}

function adoptRemoteHead(value: PublicationState, headSha: string) {
	return {
		workBaselineSha: value.workBaselineSha ?? value.headSha,
		lastPublishedHeadSha: value.lastPublishedHeadSha ?? value.headSha,
		headSha,
		conflict: null,
		lastConflictKey: null,
		// A result verified against an older tree cannot acknowledge a rewritten source.
		delivery: { ...value.delivery, feedbackResult: null },
	};
}

/** The publication adapter retains repair policy and budgets; maintenance owns its delivery edges. @internal */
export function registerGitLabPublicationMaintenance<P extends Partial<GitLabPublicationParams>>(
	api: ServerExtensionAPI,
	process: ExtensionProcessDefinition<P, RepositoryChangeState>,
	adapter: RepositoryChangePublicationAdapter<P>,
): void {
	const namespace = (key: string) =>
		adapter.repositories ? `${adapter.namespace}:${key}` : adapter.namespace;
	const current = (ctx: GitLabMaintenanceContext<P, RepositoryChangeState>, key: string) =>
		readPublicationState(ctx.state, namespace(key));
	const repositories = (ctx: GitLabMaintenanceContext<P, RepositoryChangeState>) =>
		adapter.repositories?.(ctx.params) ?? [{ key: "repo", params: ctx.params }];
	const params = (ctx: GitLabMaintenanceContext<P, RepositoryChangeState>, key: string) =>
		requirePublicationParams(
			repositories(ctx).find((repo) => repo.key === key)?.params ?? ctx.params,
		);
	const patch = (
		ctx: GitLabMaintenanceContext<P, RepositoryChangeState>,
		key: string,
		value: Parameters<typeof patchPublicationState>[2],
	) => patchPublicationState(ctx.state, namespace(key), value);
	const selection = createPublicationSelection(() => adapter.namespace);
	const select = (state: RepositoryChangeState, key: string) =>
		adapter.repositories ? selection.select(state, key) : state;
	const results = (ctx: GitLabMaintenanceContext<P, RepositoryChangeState>) =>
		repositories(ctx).map(({ key }) => ({ key, current: current(ctx, key) }));
	const reconciliationContext = (
		ctx: GitLabMaintenanceContext<P, RepositoryChangeState>,
		key: string,
	): PublicationReconciliationContext<P> => ({
		...ctx,
		params: params(ctx, key),
		state: select(ctx.state, key),
		callIntegrationTool: (name, args) =>
			ctx.callIntegrationTool(name, { ...args, projectKey: key }),
	});
	registerGitLabMaintainedProcess(api, {
		processId: process.id,
		paramsCodec: process.paramsCodec,
		stateCodec: process.stateCodec,
		idleTurnId: adapter.ids.deliver,
		currentBinding: (ctx) => (adapter.repositories ? selection.activeKey(ctx.state) : "repo"),
		settings: (ctx, binding) => ({
			cursor: current(ctx, binding.projectKey).conversationCursor,
			quietPeriodMs: 120_000,
			pollInterval: "30s",
		}),
		observe(ctx, binding, observed) {
			const key = binding.projectKey;
			let value = current(ctx, key);
			const p = params(ctx, key);
			if (publicationFinished(value)) return { state: ctx.state };
			if (observed.mr.state === "opened")
				assertGitLabBranchBinding(observed.mr, binding.projectId, p);
			// Observations never change an active worker's baseline or checkout.
			if (
				!ctx.process.currentExecution &&
				!value.delivery.adjustment &&
				observed.mr.sha !== value.headSha
			) {
				value = { ...value, ...adoptRemoteHead(value, observed.mr.sha), pipeline: null };
				ctx = { ...ctx, state: patch(ctx, key, value) };
			}
			if (
				ctx.process.selectedTurnId === adapter.ids.deliver &&
				!ctx.process.currentExecution &&
				!value.delivery.adjustment &&
				!value.delivery.feedbackResult
			) {
				if (value.feedbackIds.length)
					return { state: select(ctx.state, key), action: "maintenance_feedback" };
				if (value.conflict && value.repairReason === "rebase")
					return { state: select(ctx.state, key), action: "maintenance_conflict" };
				if (value.repairPending && value.repairReason === "ci" && value.pipeline)
					return { state: select(ctx.state, key), action: "maintenance_ci" };
			}
			// Preserve staged legacy evidence without replaying its old Deliver execution.
			let evidence: PublicationEvidence;
			if (value.pendingEvidence) {
				evidence = value.pendingEvidence;
				value = { ...value, pendingEvidence: null };
			} else {
				if (
					value.delivery.adjustment ||
					value.delivery.feedbackResult ||
					value.feedbackIds.length ||
					!value.headSha ||
					!value.prNumber
				)
					return { state: ctx.state };
				let event = observed;
				if (
					observed.mr.state === "opened" &&
					!observed.targetIntegrated &&
					observed.mr.sha === value.headSha &&
					observed.targetHead &&
					(observed.mr.has_conflicts ||
						["conflict", "need_rebase"].includes(observed.mr.detailed_merge_status ?? ""))
				) {
					const conflict = {
						owner: p.owner,
						repo: p.repo,
						prNumber: value.prNumber,
						headBranch: p.workBranch,
						baseBranch: p.baseBranch,
						headSha: value.headSha,
						baseSha: observed.targetHead,
						url: observed.mr.web_url,
					};
					if (conflictKey(conflict) !== value.lastConflictKey) event = { ...observed, conflict };
				}
				evidence = gitlabPublicationEvidenceForRequest(value, event);
			}
			if (evidence.kind === "terminal")
				return {
					state: patch(ctx, key, {
						delivery: { terminalPullRequest: evidence.request },
					}),
				};
			const dispatch = (action: string, operator = false) => ({
				state: select(
					patch(ctx, key, {
						...applyPublicationEvidence(p, value, evidence, !operator),
						repairPending: !operator,
						// Dispatch does not consume feedback; publication/no-change acknowledgement does.
						...(evidence.kind === "feedback"
							? { conversationCursor: value.conversationCursor }
							: {}),
					}),
					key,
				),
				action,
			});
			if (evidence.kind === "feedback" || evidence.kind === "conflict")
				return dispatch(`maintenance_${evidence.kind}`);
			// Labels, mergeability and target-head changes do not create a new CI failure.
			// Keeping the last pipeline status also admits a retry that runs and fails again.
			if (
				evidence.kind === "failure" &&
				!matchesFailedPipeline(value.pipeline, evidence.pipeline, binding.projectId)
			) {
				const operator = value.ciRecoveryCycles >= 3;
				return dispatch(operator ? "maintenance_operator" : "maintenance_ci", operator);
			}
			return {
				state: patch(ctx, key, {
					...value,
					observationKey: observed.observationKey,
					pipeline: gitlabPublicationPipeline(observed),
					...(observed.pipeline?.status === "success" ? { ciRecoveryCycles: 0 } : {}),
				}),
			};
		},
		needsFeedbackForRecovery: (ctx, binding, failure) => {
			const value = current(ctx, binding.projectKey);
			return (
				failure.turnId === adapter.ids.feedback &&
				!value.reconciliationRequired &&
				value.feedbackIds.length > 0
			);
		},
		recoverParked(ctx, binding, observed, failure) {
			const key = binding.projectKey;
			const value = current(ctx, key);
			const p = params(ctx, key);
			if (publicationFinished(value) || observed.mr.state !== "opened") return null;

			if (failure.turnId === adapter.ids.feedback) {
				assertGitLabBranchBinding(observed.mr, binding.projectId, p);
				const headChanged = observed.mr.sha !== value.headSha;
				if (
					!value.reconciliationRequired &&
					value.feedbackIds.length > 0 &&
					Array.isArray(observed.feedback)
				) {
					const unresolvedIds = new Set(observed.feedback.map((note) => note.id));
					if (value.feedbackIds.some((item) => unresolvedIds.has(item.id))) return null;
					const conversationCursor = Math.max(
						value.conversationCursor,
						...value.feedbackIds.map((item) => item.id),
					);
					const pipeline = gitlabPublicationPipeline(observed);
					const replacement = currentGitLabFailure(observed);
					return {
						state: patch(ctx, key, {
							...(headChanged ? adoptRemoteHead(value, observed.mr.sha) : {}),
							conversationCursor,
							feedbackIds: [],
							repairPending: false,
							delivery: { ...value.delivery, adjustment: null, feedbackResult: null },
							// Leave a replacement failed pipeline unhandled so the next observation can dispatch it.
							pipeline: replacement ? (headChanged ? null : value.pipeline) : pipeline,
							observationKey: observed.observationKey,
						}),
						reason: `MR !${binding.iid} feedback was resolved externally; returned to watching`,
					};
				}
				if (
					value.feedbackIds.length === 0 &&
					value.repairReason === "rebase" &&
					value.conflict !== null &&
					!value.reconciliationRequired &&
					!gitLabMergeabilityPending(observed.mr) &&
					!gitLabMergeRepairReason(observed.mr)
				) {
					return {
						state: patch(ctx, key, {
							...(headChanged ? adoptRemoteHead(value, observed.mr.sha) : {}),
							conflict: null,
							repairPending: false,
							...(headChanged ? { pipeline: null } : {}),
							delivery: { ...value.delivery, adjustment: null },
							observationKey: observed.observationKey,
						}),
						reason: `MR !${binding.iid} merge conflict was resolved externally; returned to watching`,
					};
				}
				return null;
			}

			if (failure.turnId !== adapter.ids.ciRepair || failure.phase !== "preparation") return null;
			const isSupersededFailure =
				failure.failureCode === "preparation_superseded" ||
				(failure.failureCode === null &&
					failure.errorSummary ===
						`Turn '${failure.turnId}' preparation failed: ${CI_FAILURE_SUPERSEDED_MESSAGE}`);
			if (!isSupersededFailure) return null;

			assertGitLabBranchBinding(observed.mr, binding.projectId, p);

			const pipeline = gitlabPublicationPipeline(observed);
			const headChanged = observed.mr.sha !== value.headSha;
			if (!headChanged && matchesFailedPipeline(pipeline, value.pipeline, binding.projectId))
				return null;
			const replacement = currentGitLabFailure(observed);
			const reason =
				pipeline?.status === "success"
					? `Superseded GitLab CI repair recovered: MR !${binding.iid} pipeline ${pipeline.number} succeeded`
					: replacement
						? `Superseded GitLab CI repair retired before evaluating pipeline ${replacement.number}`
						: `Superseded GitLab CI repair recovered: MR !${binding.iid} returned to watching`;
			return {
				state: patch(ctx, key, {
					...(headChanged ? adoptRemoteHead(value, observed.mr.sha) : {}),
					repairPending: false,
					ciRecoveryCycles:
						pipeline?.status === "success"
							? 0
							: value.repairPending
								? Math.max(0, value.ciRecoveryCycles - 1)
								: value.ciRecoveryCycles,
					// Leave a replacement unhandled so the next observation can dispatch it.
					pipeline: replacement ? (headChanged ? null : value.pipeline) : pipeline,
					observationKey: observed.observationKey,
				}),
				reason,
			};
		},
		stopped: (ctx, binding) => {
			const value = current(ctx, binding.projectKey);
			let state = patch(ctx, binding.projectKey, {
				stopped: true,
				prNumber: value.prNumber ?? binding.iid,
				prUrl:
					value.prUrl ??
					ctx.projects.find((project) => project.key === binding.projectKey)?.externalUrl ??
					null,
				repairPending: false,
				feedbackIds: [],
				pendingEvidence: null,
				delivery: { adjustment: null, feedbackResult: null },
			});
			// Adopt an interrupted legacy repair without replaying its consumed CI evidence or budget.
			const activeKey = selection.activeKey(ctx.state);
			if (
				ctx.process.currentExecution &&
				ctx.process.selectedTurnId === adapter.ids.ciRepair &&
				activeKey &&
				activeKey !== binding.projectKey
			)
				state = patch({ ...ctx, state }, activeKey, { repairPending: true });
			return state;
		},
		terminal: (ctx, binding, observed) =>
			patch(ctx, binding.projectKey, {
				repairPending: false,
				pendingEvidence: null,
				delivery: { terminalPullRequest: gitlabPublicationRequest(observed.mr) },
			}),
		messages(ctx, binding) {
			const value = current(ctx, binding.projectKey);
			const outcome = value.delivery.feedbackResult;
			if (!outcome) return [];
			const projectUrl = value.prUrl?.split("/-/merge_requests/")[0];
			const head = value.headSha;
			const revision = head?.slice(0, 8) ?? "the current revision";
			const commit =
				head && projectUrl ? `[${revision}](${projectUrl}/-/commit/${head})` : revision;
			// Use one paragraph and escape a leading slash so GitLab cannot run a quick action.
			const paragraph = (text: string) => text.replace(/\s+/g, " ").replace(/^\//, "\\/");
			const titleDiscussion = value.feedbackIds.find(
				({ id }) => id === (outcome.updatedTitle ?? outcome.skippedTitle)?.noteId,
			)?.discussionId;
			const discussions = new Map<string, number>();
			for (const { discussionId, id } of value.feedbackIds) {
				if (!discussionId) throw new Error("GitLab feedback discussion is missing");
				discussions.set(discussionId, id);
			}
			return Array.from(discussions, ([discussionId, id]) => {
				const text = outcome.discussionReplies?.[discussionId];
				const reply = text === undefined ? undefined : paragraph(text);
				const isTitleDiscussion = titleDiscussion === discussionId;
				return {
					discussionId,
					writeKey: `gitlab:${ctx.process.id}:feedback-reply:${id}:${head}:${outcome.published ? "published" : "no-change"}`,
					body: [
						outcome.updatedTitle &&
							isTitleDiscussion &&
							`Verified merge request title: ${outcome.updatedTitle.title}.`,
						outcome.skippedTitle &&
							isTitleDiscussion &&
							`${outcome.skippedTitle.reason} The proposed title is ${outcome.skippedTitle.title}.`,
						outcome.published
							? `${reply ? "Published" : "Addressed"} in ${commit}.`
							: reply || outcome.updatedTitle || outcome.skippedTitle
								? "No repository change was published."
								: "No repository change was needed.",
						reply ?? ((!titleDiscussion || isTitleDiscussion) && paragraph(outcome.summary)),
					]
						.filter(Boolean)
						.join("\n\n"),
				};
			});
		},
		settled(ctx, binding) {
			const value = current(ctx, binding.projectKey);
			if (!value.delivery.feedbackResult) return ctx.state;
			return patch(ctx, binding.projectKey, {
				conversationCursor: Math.max(
					value.conversationCursor,
					...value.feedbackIds.map((note) => note.id),
				),
				feedbackIds: [],
				delivery: { stage: "awaiting", adjustment: null, feedbackResult: null },
			});
		},
		cancelled: async (ctx) =>
			adapter.sourceCancelled?.(reconciliationContext(ctx, repositories(ctx)[0]?.key ?? "repo")) ??
			false,
		completion(ctx) {
			const observed = results(ctx);
			if (!observed.every(({ current }) => publicationFinished(current))) return undefined;
			const changed = observed.filter(({ current }) => !current.noChanges);
			return changed.length > 0 &&
				changed.every(({ current }) => !current.delivery.terminalPullRequest?.merged)
				? "aborted"
				: "completed";
		},
		async complete(ctx) {
			const observed = results(ctx);
			if (adapter.reconcileAll)
				await adapter.reconcileAll(
					reconciliationContext(ctx, observed[0].key),
					observed,
					!observed.every(({ current }) => publicationFinished(current)),
				);
			else
				for (const { key, current } of observed)
					if (current.delivery.terminalPullRequest)
						await adapter.reconcileTerminal(
							reconciliationContext(ctx, key),
							current,
							current.delivery.terminalPullRequest,
						);
		},
	});
}
