import {
	PlanBranchChangedError,
	planBranch,
	planHead,
	planPath,
	publishPlanFile,
	readPlan,
	syncImplementationCheckout,
	withPlanGit,
} from "@leitwerk-dev/coding/plan-review-git";
import { formatFeedbackReply } from "@leitwerk-dev/coding/repository-change-publication";
import type { RepositoryChangeState } from "@leitwerk-dev/coding/repository-change-state";
import {
	type GitLabDeliveryObservation,
	type GitLabFeedback,
	type GitLabMergeRequest,
	gitlabExternal,
} from "@leitwerk-dev/gitlab";
import {
	automaticTurn,
	type FlowAutomaticRunContext,
	llmTurn,
	requiredOutcomeMarkdown,
	requiredString,
} from "@leitwerk-dev/process-sdk";
import type { GitLabRepoChangeParams } from "./params.js";

type Params = GitLabRepoChangeParams;
type State = RepositoryChangeState;
type Context = FlowAutomaticRunContext<Params, State>;
interface ReviewState {
	draft: string;
	reviewSummary?: string;
	parent?: string;
	mergeRequestIid?: number;
	mergeSha?: string;
	feedback?: GitLabFeedback[];
	feedbackCursor?: number;
	observation?: GitLabDeliveryObservation;
	lastObservationKey?: string;
}
const review = (state: State): ReviewState =>
	(state.extensionState?.gitlabPlanReview as ReviewState | undefined) ?? { draft: "" };
const patch = (state: State, next: Partial<ReviewState>): State => ({
	...state,
	extensionState: { ...state.extensionState, gitlabPlanReview: { ...review(state), ...next } },
});
const branch = (params: Params) => planBranch(params.issueNumber ?? 0);
const path = (params: Params, stage: "pending" | "approved") =>
	planPath(params.issueNumber ?? 0, stage);
const call = <T>(ctx: Context, name: string, args: Record<string, unknown> = {}) =>
	ctx.callIntegrationTool(`gitlab_${name}`, { projectKey: "repo", ...args }) as Promise<T>;
const identity = (ctx: Context) => {
	const value = ctx.projects.find((project) => project.key === "repo")?.metadata?.[
		"leitwerk.gitIdentity"
	] as { name?: unknown; email?: unknown } | undefined;
	if (!value || typeof value.name !== "string" || typeof value.email !== "string")
		throw new Error("Pinned GitLab Git identity is unavailable");
	return { name: value.name, email: value.email };
};
const requireIssue = (
	params: Params,
): Params & { origin: "issue"; issueNumber: number; planLabel: string } => {
	const issueNumber = params.origin === "issue" ? params.issueNumber : undefined;
	const planLabel = params.origin === "issue" ? params.planLabel : undefined;
	if (params.origin !== "issue" || !planLabel || !issueNumber)
		throw new Error("GitLab plan review requires a labeled issue launch");
	return { ...params, origin: "issue", issueNumber, planLabel };
};

export function gitlabPlanReview() {
	const begin = "prepare_gitlab_plan_review";
	const publish = "publish_gitlab_plan_review";
	const wait = "await_gitlab_plan_review";
	const reconcile = "reconcile_gitlab_plan_review";
	const load = "load_gitlab_plan_feedback";
	const revise = "revise_gitlab_plan";
	const approve = "import_approved_gitlab_plan";
	return {
		entryTurnId: begin,
		enabled: (params: Params) => params.origin === "issue" && !!params.planLabel,
		storeDraft: (state: State, draft: string) => patch(state, { draft }),
		turns: {
			[begin]: automaticTurn<Params, State>({
				description: "Prepare GitLab plan review",
				run: (ctx) => {
					const params = requireIssue(ctx.params);
					const parent = withPlanGit({ key: "repo", repoLocator: params.repoLocator }, (git) =>
						planHead(git, params.baseBranch),
					);
					if (!parent) throw new Error("The GitLab plan target branch does not exist");
					return { outcome: "ready", params: { parent } };
				},
				outcomes: {
					ready: {
						description: "Plan base captured",
						parameters: { parent: requiredString("Plan base commit") },
						to: publish,
						effect: ({ ctx, event }) => ({
							state: patch(ctx.state, { parent: String(event.params.parent) }),
						}),
					},
				},
			}),
			[publish]: automaticTurn<Params, State>({
				description: "Publish GitLab plan review MR",
				integrationTools: [
					"gitlab_ensure_plan_merge_request",
					"gitlab_get_plan_merge_request",
					"gitlab_reply_plan_feedback",
				],
				run: async (ctx) => {
					const params = requireIssue(ctx.params);
					const current = review(ctx.state);
					const head = branch(params);
					const parent = current.parent;
					if (!parent) throw new Error("Plan publication has no parent revision");
					const before = current.mergeRequestIid
						? await call<GitLabMergeRequest>(ctx, "get_plan_merge_request", {
								iid: current.mergeRequestIid,
								head,
								base: params.baseBranch,
							})
						: undefined;
					if (before && before.state !== "opened") return { outcome: "terminal" };
					let revision: string;
					try {
						revision = withPlanGit({ key: "repo", repoLocator: params.repoLocator }, (git) =>
							publishPlanFile({
								git,
								branch: head,
								parent,
								...(before ? { expected: parent } : {}),
								path: path(params, "pending"),
								markdown: current.draft,
								identity: identity(ctx),
								message: `docs: update GitLab plan for issue #${params.issueNumber}`,
							}),
						);
					} catch (error) {
						if (before && error instanceof PlanBranchChangedError) return { outcome: "refresh" };
						throw error;
					}
					const mr =
						before ??
						(await call<GitLabMergeRequest>(ctx, "ensure_plan_merge_request", {
							title: `docs: plan for issue #${params.issueNumber}`,
							body: `Review the implementation plan for [issue #${params.issueNumber}](${params.issueUrl}).`,
							head,
							base: params.baseBranch,
						}));
					const missedAcknowledgments: number[] = [];
					for (const item of current.feedback ?? []) {
						try {
							await call(ctx, "reply_plan_feedback", {
								iid: mr.iid,
								head,
								base: params.baseBranch,
								discussionId: item.discussionId,
								body: formatFeedbackReply({
									published: revision !== current.parent,
									publishedMessage: `I updated the plan in \`${revision.slice(0, 8)}\`.`,
									unpublishedMessage: "I reviewed the feedback and kept the plan unchanged.",
									explanation: current.reviewSummary,
								}),
								writeKey: `gitlab:${ctx.process.id}:plan-feedback:${item.id}:${item.createdAt}`,
							});
						} catch {
							missedAcknowledgments.push(item.id);
						}
					}
					ctx.reportProgress({
						title: "Plan publication",
						...(missedAcknowledgments.length
							? {
									summary: `The plan was published, but GitLab feedback acknowledgments failed for notes ${missedAcknowledgments.join(", ")}.`,
								}
							: {}),
						steps: [{ id: "publish", label: "Publish plan merge request", status: "completed" }],
						links: [
							{
								id: `plan-mr-${mr.iid}`,
								label: `Plan merge request !${mr.iid}`,
								url: mr.web_url,
								kind: "pull_request",
							},
						],
					});
					return { outcome: "published", params: { iid: mr.iid, parent: revision } };
				},
				outcomes: {
					terminal: { description: "Return to GitLab plan review wait", parameters: {}, to: wait },
					refresh: { description: "Reload concurrent plan changes", parameters: {}, to: load },
					published: {
						description: "Plan MR published",
						parameters: {
							iid: { type: "number", required: true, description: "Plan MR IID" },
							parent: requiredString("Published plan revision"),
						},
						to: wait,
						effect: ({ ctx, event }) => ({
							state: patch(ctx.state, {
								mergeRequestIid: Number(event.params.iid),
								parent: String(event.params.parent),
								draft: "",
								feedback: [],
								reviewSummary: undefined,
							}),
						}),
					},
				},
			}),
			[wait]: automaticTurn<Params, State>({
				description: "Wait for GitLab plan review",
				waitFor: () => false,
				run: () => {
					throw new Error("GitLab plan review waits for MR events");
				},
				outcomes: {
					waiting: {
						description: "Wait for plan MR review",
						parameters: {},
						effect: () => ({ processPatch: { lifecycleStatus: "waiting" } }),
					},
				},
				externalActions: {
					gitlab_plan_updated: {
						id: "gitlab_plan_updated",
						label: "GitLab plan MR updated",
						source: gitlabExternal.mergeRequest<Params, State>(({ params, state }) => {
							const p = requireIssue(params);
							const iid = review(state).mergeRequestIid;
							if (!iid) throw new Error("Plan MR is unavailable");
							return {
								profile: p.gitlabProfile,
								origin: p.gitlabOrigin,
								projectId: p.projectId,
								iid,
								afterKey: review(state).lastObservationKey,
								feedback: { afterId: review(state).feedbackCursor ?? 0, quietPeriodMs: 120_000 },
							};
						}),
						to: reconcile,
						effect: ({ event, state }) => {
							const observation = event as GitLabDeliveryObservation;
							return {
								state: patch(state, {
									observation,
									lastObservationKey: observation.observationKey,
									feedbackCursor: Math.max(
										review(state).feedbackCursor ?? 0,
										...(observation.feedback ?? []).map((item) => item.id),
									),
								}),
							};
						},
					},
					gitlab_plan_source_cancelled: {
						id: "gitlab_plan_source_cancelled",
						label: "GitLab source issue cancelled",
						source: gitlabExternal.issueCancelled<Params, State>(({ params, state }) => {
							const p = requireIssue(params);
							const iid = review(state).mergeRequestIid;
							if (!iid) throw new Error("Plan MR is unavailable");
							return {
								profile: p.gitlabProfile,
								origin: p.gitlabOrigin,
								projectId: p.projectId,
								issueIid: p.issueNumber,
								iid,
								triggerLabel: p.planLabel,
							};
						}),
						lifecycleStatus: "aborted",
					},
				},
			}),
			[reconcile]: automaticTurn<Params, State>({
				description: "Reconcile GitLab plan review",
				waitFor: ({ state }) => !!review(state).observation,
				run: (ctx) => {
					const event = review(ctx.state).observation;
					if (!event) return { outcome: "waiting" };
					if (event.mr.state === "merged") {
						if (!event.mr.merge_commit_sha) throw new Error("Merged plan MR has no merge commit");
						return { outcome: "merged", params: { sha: event.mr.merge_commit_sha } };
					}
					if (event.mr.state !== "opened") return { outcome: "closed" };
					if (event.feedback?.length) return { outcome: "feedback" };
					return { outcome: "waiting" };
				},
				outcomes: {
					waiting: {
						description: "No actionable plan review change",
						parameters: {},
						to: wait,
						effect: ({ ctx }) => ({ state: patch(ctx.state, { observation: undefined }) }),
					},
					closed: {
						description: "Plan MR closed without merge",
						parameters: {},
						lifecycleStatus: "aborted",
					},
					feedback: { description: "Plan MR feedback settled", parameters: {}, to: load },
					merged: {
						description: "Plan MR merged",
						parameters: { sha: requiredString("Plan merge commit") },
						to: approve,
						effect: ({ ctx, event }) => ({
							state: patch(ctx.state, {
								mergeSha: String(event.params.sha),
								observation: undefined,
							}),
						}),
					},
				},
			}),
			[load]: automaticTurn<Params, State>({
				description: "Load GitLab plan feedback",
				integrationTools: [
					"gitlab_get_plan_merge_request",
					"gitlab_list_plan_merge_request_feedback",
				],
				run: async (ctx) => {
					const p = requireIssue(ctx.params);
					const current = review(ctx.state);
					const iid = current.mergeRequestIid;
					if (!iid) throw new Error("Plan MR is unavailable");
					const mr = await call<GitLabMergeRequest>(ctx, "get_plan_merge_request", {
						iid,
						head: branch(p),
						base: p.baseBranch,
					});
					if (mr.state !== "opened") return { outcome: "terminal" };
					const feedback = await call<GitLabFeedback[]>(ctx, "list_plan_merge_request_feedback", {
						iid,
						head: branch(p),
						base: p.baseBranch,
					});
					const batch = feedback.filter(
						(item) =>
							item.id <= (current.feedbackCursor ?? 0) &&
							(
								ctx.state.extensionState?.gitlabPlanReview as ReviewState | undefined
							)?.observation?.feedback?.some((candidate) => candidate.id === item.id),
					);
					if (!batch.length) return { outcome: "terminal" };
					return {
						outcome: "ready",
						params: {
							draft: withPlanGit({ key: "repo", repoLocator: p.repoLocator }, (git) =>
								readPlan(git, mr.sha, path(p, "pending")),
							),
							parent: mr.sha,
							feedback: JSON.stringify(batch),
						},
					};
				},
				outcomes: {
					terminal: {
						description: "Return to GitLab plan review wait",
						parameters: {},
						to: wait,
						effect: ({ ctx }) => ({ state: patch(ctx.state, { observation: undefined }) }),
					},
					ready: {
						description: "Plan feedback loaded",
						parameters: {
							draft: requiredString("Current plan"),
							parent: requiredString("Reviewed revision"),
							feedback: requiredString("Review feedback"),
						},
						to: revise,
						effect: ({ ctx, event }) => ({
							state: patch(ctx.state, {
								draft: String(event.params.draft),
								parent: String(event.params.parent),
								feedback: JSON.parse(String(event.params.feedback)),
							}),
						}),
					},
				},
			}),
			[revise]: llmTurn<Params, State>({
				description: "Revise plan from GitLab feedback",
				executionPurpose: "coding.planning",
				availableTools: ["read", "grep", "find", "ls"],
				context: "fresh",
				prompt: ({ state, prompts }) =>
					[
						`Revise the implementation plan using eligible GitLab merge request discussion feedback. Keep changes limited to the plan. Call plan_revised with complete Markdown and a short explanation for reviewers.`,
						`Original request:\n${prompts.initial}`,
						`Current plan:\n${review(state).draft}`,
						`Feedback:\n${JSON.stringify(review(state).feedback)}`,
					].join("\n\n"),
				publishedProduct: "gitlab-plan-draft",
				turnResultMarkdown: requiredOutcomeMarkdown,
				outcomes: {
					plan_revised: {
						description: "Save revised plan",
						parameters: { reviewSummary: requiredString("Plan revision summary") },
						to: publish,
						effect: ({ ctx, event }) => ({
							state: patch(ctx.state, {
								draft: event.turnResultMarkdown ?? "",
								reviewSummary: String(event.params.reviewSummary).trim(),
								feedback: [],
							}),
						}),
					},
				},
			}),
			[approve]: automaticTurn<Params, State>({
				description: "Import approved GitLab plan",
				waitFor: ({ state }) => !!review(state).mergeSha,
				integrationTools: ["gitlab_get_plan_merge_request"],
				run: async (ctx) => {
					const p = requireIssue(ctx.params);
					const current = review(ctx.state);
					const iid = current.mergeRequestIid;
					if (!iid || !current.mergeSha) throw new Error("Approved plan receipt is missing");
					const mr = await call<GitLabMergeRequest>(ctx, "get_plan_merge_request", {
						iid,
						head: branch(p),
						base: p.baseBranch,
					});
					if (mr.state !== "merged" || mr.merge_commit_sha !== current.mergeSha)
						throw new Error("Plan merge could not be verified");
					const mergeSha = current.mergeSha;
					const result = withPlanGit({ key: "repo", repoLocator: p.repoLocator }, (git) => {
						const markdown = readPlan(git, mergeSha, path(p, "pending"));
						const target = planHead(git, p.baseBranch);
						if (!target) throw new Error("Plan target branch is missing");
						git(["merge-base", "--is-ancestor", mergeSha, target]);
						const commit = publishPlanFile({
							git,
							branch: p.workBranch,
							parent: mergeSha,
							path: path(p, "approved"),
							markdown,
							remove: path(p, "pending"),
							identity: identity(ctx),
							message: `docs: approve GitLab plan for issue #${p.issueNumber}`,
						});
						return { markdown, commit };
					});
					syncImplementationCheckout(ctx.repo.get("repo"), result.commit);
					return { outcome: "approved", params: { plan: result.markdown } };
				},
				outcomes: {
					approved: {
						description: "Merged plan imported",
						parameters: { plan: requiredString("Approved plan") },
						publishedProduct: "plan",
						turnResultMarkdownParameter: "plan",
						to: "implement",
						effect: ({ ctx }) => ({
							emit: [
								{
									type: "plan_approved",
									data: {
										externalId: ctx.process.externalId,
										planRevision: ctx.process.planRevision,
									},
								},
							],
						}),
					},
				},
			}),
		},
	};
}
