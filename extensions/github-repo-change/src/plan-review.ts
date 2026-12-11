import type { RepositoryChangeState } from "@leitwerk-dev/coding/repository-change-state";
import {
	type GitHubFeedbackEvent,
	type GitHubFeedbackItem,
	githubExternal,
	githubFeedbackVersion,
	matchesGitHubPullRequest,
} from "@leitwerk-dev/github";
import {
	type FlowAutomaticRunContext,
	flow,
	type RepositoryIssue,
	type RepositoryPullRequest,
} from "@leitwerk-dev/process-sdk";
import { type GitHubRepoChangeParams, isIssueOrigin } from "./params.js";
import {
	PlanBranchChangedError,
	planBranch,
	planHead,
	planPath,
	publishPlanFile,
	readPlan,
	syncImplementationCheckout,
	withPlanGit,
} from "./plan-review-git.js";

type Params = GitHubRepoChangeParams;
type State = RepositoryChangeState;
type Context = FlowAutomaticRunContext<Params, State>;

interface ReviewState {
	draft: string;
	parent?: string;
	prNumber?: number;
	feedbackIds?: GitHubFeedbackEvent["feedbackIds"];
	feedback?: GitHubFeedbackItem[];
	feedbackVersions?: Record<string, string>;
	conversationCursor?: number;
	reviewCursor?: number;
	inlineCursor?: number;
	mergeSha?: string;
	approvedCommit?: string;
}

function review(state: State): ReviewState {
	return (state.extensionState?.githubPlanReview as ReviewState | undefined) ?? { draft: "" };
}

function patch(state: State, next: Partial<ReviewState>): State {
	return {
		...state,
		extensionState: { ...state.extensionState, githubPlanReview: { ...review(state), ...next } },
	};
}

function issue(params: Params) {
	if (!isIssueOrigin(params) || !params.planLabel)
		throw new Error("GitHub plan review requires an issue");
	return { ...params, planLabel: params.planLabel };
}

function remote(ctx: Context) {
	const project = ctx.repo.get("repo");
	return { key: project.key, repoLocator: ctx.params.repoLocator };
}

function identity(ctx: Context) {
	const value = ctx.projects.find((project) => project.key === "repo")?.metadata?.[
		"leitwerk.gitIdentity"
	] as { name?: unknown; email?: unknown } | undefined;
	if (
		typeof value?.name !== "string" ||
		typeof value.email !== "string" ||
		!value.name.trim() ||
		!value.email.trim() ||
		/[\r\n\0]/.test(value.name + value.email)
	)
		throw new Error("Pinned GitHub Git identity is unavailable");
	return { name: value.name, email: value.email };
}

function call<T>(ctx: Context, name: string, args: Record<string, unknown>) {
	return ctx.callIntegrationTool(`github_${name}`, { projectKey: "repo", ...args }) as Promise<T>;
}

async function request(ctx: Context) {
	const params = issue(ctx.params);
	const pr = await call<RepositoryPullRequest>(ctx, "get_pull_request", {
		pullRequestNumber: review(ctx.state).prNumber,
	});
	if (
		!matchesGitHubPullRequest(
			pr,
			params.owner,
			params.repo,
			planBranch(params.issueNumber),
			params.baseBranch,
		)
	)
		throw new Error("Plan pull request does not match the issue repository and branches");
	return pr;
}

function sourceConfig({ params, state }: { params: Params; state: State }) {
	const source = issue(params);
	const prNumber = review(state).prNumber;
	if (!prNumber) throw new Error("Plan pull request is unavailable");
	return {
		profile: source.githubProfile,
		owner: source.owner,
		repo: source.repo,
		prNumber,
		expectedBranches: { head: planBranch(source.issueNumber), base: source.baseBranch },
	};
}

async function acknowledgePlanFeedback(
	ctx: Context,
	pullRequestNumber: number,
	feedback: readonly GitHubFeedbackItem[],
) {
	const missedAcknowledgments: number[] = [];
	// The plan is already published. A rejected reply must still let review resume.
	for (const item of feedback) {
		try {
			await call(ctx, "reply_to_pull_request_feedback", {
				pullRequestNumber,
				feedbackId: item.id,
				feedbackKind: item.kind,
				body: "Leitwerk reviewed this feedback in the latest plan revision.",
				writeKey: `github:${ctx.process.id}:plan-feedback:${item.kind}:${item.id}${item.updatedAt ? `:${githubFeedbackVersion(item)}` : ""}`,
			});
		} catch {
			missedAcknowledgments.push(item.id);
		}
	}
	return missedAcknowledgments;
}

async function publishPlanPullRequest(ctx: Context) {
	const params = issue(ctx.params);
	const current = review(ctx.state);
	const head = planBranch(params.issueNumber);
	const parent = current.parent;
	if (!parent) throw new Error("Plan publication has no base commit");
	const before = current.prNumber ? await request(ctx) : undefined;
	if (before && before.state !== "open") return { outcome: "terminal" };
	try {
		withPlanGit(remote(ctx), (git) =>
			publishPlanFile({
				git,
				branch: head,
				parent,
				expected: current.prNumber ? current.parent : undefined,
				path: planPath(params.issueNumber, "pending"),
				markdown: current.draft,
				identity: identity(ctx),
				message: `docs: update plan for issue #${params.issueNumber}`,
			}),
		);
	} catch (error) {
		if (current.prNumber && error instanceof PlanBranchChangedError) return { outcome: "refresh" };
		throw error;
	}
	const pr =
		before ??
		(await call<RepositoryPullRequest>(ctx, "ensure_pull_request", {
			title: `docs: plan for issue #${params.issueNumber}`,
			body: `Review the implementation plan for [issue #${params.issueNumber}](${params.issueUrl}).`,
			head,
			base: params.baseBranch,
		}));
	const missedAcknowledgments = await acknowledgePlanFeedback(
		ctx,
		pr.number,
		current.feedback ?? [],
	);
	ctx.reportProgress({
		title: "Plan publication",
		...(missedAcknowledgments.length
			? {
					summary: `The plan was published, but Leitwerk could not post acknowledgments for GitHub feedback ${missedAcknowledgments.map((id) => `#${id}`).join(", ")}.`,
				}
			: {}),
		steps: [{ id: "publish_plan", label: "Publish plan pull request", status: "completed" }],
		links: [
			{
				id: `plan-pr-${pr.number}`,
				label: `Plan pull request #${pr.number}`,
				url: pr.html_url,
				kind: "pull_request",
			},
		],
	});
	return { outcome: "published", params: { prNumber: pr.number } };
}

export function githubPlanReview() {
	const begin = "prepare_plan_pull_request";
	const publish = "publish_plan_pull_request";
	const wait = "await_plan_pull_request";
	const load = "load_plan_feedback";
	const revise = "revise_plan_pull_request";
	const promote = "approve_merged_github_plan";
	const relabel = "activate_github_implementation";

	const fragment = flow
		.fragment<Params, State>("github_plan_review")
		.turn(
			flow
				.automatic<Params, State>(begin)
				.description("Prepare plan pull request")
				.run((ctx) => {
					const parent = withPlanGit(remote(ctx), (git) => planHead(git, ctx.params.baseBranch));
					if (!parent) throw new Error("The plan target branch does not exist");
					return { outcome: "ready", params: { parent } };
				})
				.outcome("ready", (outcome) =>
					outcome
						.description("Plan base revision captured")
						.requiredString("parent", "Plan base commit")
						.to(publish)
						.state(({ ctx, event }) => patch(ctx.state, { parent: String(event.params.parent) })),
				),
		)
		.turn(
			flow
				.automatic<Params, State>(publish)
				.description("Publish plan pull request")
				.integrationTools(
					"github_ensure_pull_request",
					"github_get_pull_request",
					"github_reply_to_pull_request_feedback",
				)
				.run(publishPlanPullRequest)
				.outcome("terminal", (outcome) =>
					outcome.description("Return to the GitHub review wait").to(wait),
				)
				.outcome("refresh", (outcome) =>
					outcome.description("Reload feedback against the updated plan branch").to(load),
				)
				.outcome("published", (outcome) =>
					outcome
						.description("Plan pull request published")
						.requiredNumber("prNumber", "Plan PR number")
						.to(wait)
						.state(({ ctx, event }) =>
							patch(ctx.state, {
								prNumber: Number(event.params.prNumber),
								draft: "",
								feedback: [],
								feedbackIds: [],
							}),
						),
				),
		)
		.turn(
			flow
				.automatic<Params, State>(wait)
				.description("Wait for GitHub plan review")
				.waitFor(() => false)
				.run(() => {
					throw new Error("Plan review waits for GitHub events");
				})
				.outcome("waiting", (outcome) =>
					outcome.description("Wait for the plan pull request").wait(),
				)
				.externalAction(
					"github_plan_merged",
					githubExternal.pullRequestTerminal<Params, State>((ctx) => ({
						...sourceConfig(ctx),
						terminalOutcome: "merged",
					})),
					(action) =>
						action
							.label("Plan pull request merged")
							.to(promote)
							.effect(({ state, event }) => {
								const { pullRequest } = event as { pullRequest: RepositoryPullRequest };
								if (
									pullRequest?.number !== review(state).prNumber ||
									!pullRequest?.merged ||
									!pullRequest.merge_commit_sha
								)
									throw new Error("Invalid plan pull request merge");
								return { state: patch(state, { mergeSha: pullRequest.merge_commit_sha }) };
							}),
				)
				.externalAction(
					"github_plan_closed",
					githubExternal.pullRequestTerminal<Params, State>((ctx) => ({
						...sourceConfig(ctx),
						terminalOutcome: "closed",
					})),
					(action) => action.label("Plan pull request closed").lifecycleStatus("aborted"),
				)
				.externalAction(
					"github_plan_cancelled",
					githubExternal.issueCancelled<Params, State>(({ params }) => {
						const source = issue(params);
						return {
							profile: source.githubProfile,
							owner: source.owner,
							repo: source.repo,
							issueNumber: source.issueNumber,
							triggerLabel: source.planLabel,
						};
					}),
					(action) => action.label("Source issue cancelled").lifecycleStatus("aborted"),
				)
				.externalAction(
					"github_plan_feedback",
					githubExternal.pullRequestFeedback<Params, State>((ctx) => {
						const current = review(ctx.state);
						return {
							...sourceConfig(ctx),
							quietPeriodMs: 120_000,
							sourceIssueNumber: issue(ctx.params).issueNumber,
							feedbackVersions: current.feedbackVersions ?? {},
							conversationCursor: current.conversationCursor ?? 0,
							reviewCursor: current.reviewCursor ?? 0,
							inlineCursor: current.inlineCursor ?? 0,
						};
					}),
					(action) =>
						action
							.label("Review GitHub plan feedback")
							.to(load)
							.effect(({ event, state }) => {
								const { feedbackIds, cursors } = event as GitHubFeedbackEvent;
								const versions = { ...review(state).feedbackVersions };
								for (const { kind, id, version } of feedbackIds)
									if (version) versions[`${kind}:${id}`] = version;
								return {
									state: patch(state, { ...cursors, feedbackIds, feedbackVersions: versions }),
								};
							}),
				),
		)
		.turn(
			flow
				.automatic<Params, State>(load)
				.description("Read plan feedback")
				.waitFor(({ state }) => !!review(state).feedbackIds?.length)
				.integrationTools("github_get_pull_request", "github_list_plan_pull_request_feedback")
				.run(async (ctx) => {
					const pr = await request(ctx);
					if (pr.state !== "open") return { outcome: "terminal" };
					// A comment edited after polling belongs to the next feedback batch.
					const feedback = (
						await call<GitHubFeedbackItem[]>(ctx, "list_plan_pull_request_feedback", {
							pullRequestNumber: pr.number,
						})
					).filter((feedback) =>
						review(ctx.state).feedbackIds?.some(
							(item) =>
								item.id === feedback.id &&
								item.kind === feedback.kind &&
								(!item.version || githubFeedbackVersion(feedback) === item.version),
						),
					);
					if (!feedback.length) return { outcome: "terminal" };
					const draft = withPlanGit(remote(ctx), (git) =>
						readPlan(git, pr.head.sha, planPath(issue(ctx.params).issueNumber, "pending")),
					);
					return {
						outcome: "ready",
						params: { draft, parent: pr.head.sha, feedback: JSON.stringify(feedback) },
					};
				})
				.outcome("terminal", (outcome) =>
					outcome.description("Return to the GitHub review wait").to(wait),
				)
				.outcome("ready", (outcome) =>
					outcome
						.description("Plan feedback loaded")
						.requiredString("draft", "Current plan")
						.requiredString("parent", "Reviewed revision")
						.requiredString("feedback", "Review comments")
						.to(revise)
						.state(({ ctx, event }) =>
							patch(ctx.state, {
								draft: String(event.params.draft),
								parent: String(event.params.parent),
								feedback: JSON.parse(String(event.params.feedback)),
							}),
						),
				),
		)
		.turn(
			flow
				.llm<Params, State>(revise)
				.description("Revise plan from GitHub feedback")
				.executionPurpose("coding.planning")
				.tools("read", "grep", "find", "ls")
				.freshPrimary()
				.buildPrompt(({ state, prompts }) => {
					const current = review(state);
					return `Revise the implementation plan using the eligible GitHub review feedback. Preserve relevant reviewer edits. Produce the complete replacement plan as Markdown. Keep repository changes limited to the plan text.\n\nOriginal request:\n${prompts.initial}\n\nCurrent plan:\n${current.draft}\n\nReview feedback:\n${JSON.stringify(current.feedback)}`;
				})
				.publish("github-plan-draft")
				.to(publish)
				.state(({ ctx }) => patch(ctx.state, { draft: ctx.output?.content ?? "" })),
		)
		.turn(
			flow
				.automatic<Params, State>(promote)
				.description("Import approved GitHub plan")
				.waitFor(({ state }) => !!review(state).mergeSha)
				.integrationTools("github_get_pull_request")
				.run(async (ctx) => {
					const params = issue(ctx.params);
					const pr = await request(ctx);
					const sha = review(ctx.state).mergeSha;
					if (!sha || sha !== pr.merge_commit_sha || !pr.merged)
						throw new Error("Plan merge could not be verified");
					const pending = planPath(params.issueNumber, "pending");
					const approved = planPath(params.issueNumber, "approved");
					const result = withPlanGit(remote(ctx), (git) => {
						const markdown = readPlan(git, sha, pending);
						const target = planHead(git, params.baseBranch);
						if (!target) throw new Error("The plan target branch does not exist");
						git(["merge-base", "--is-ancestor", sha, target]);
						const commit = publishPlanFile({
							git,
							branch: params.workBranch,
							parent: sha,
							path: approved,
							markdown,
							remove: pending,
							identity: identity(ctx),
							message: `docs: approve plan for issue #${params.issueNumber}`,
						});
						return { commit, markdown };
					});
					return {
						outcome: "approved",
						params: { plan: result.markdown, commit: result.commit },
						markdown: result.markdown,
					};
				})
				.outcome("approved", (outcome) =>
					outcome
						.description("Merged plan imported")
						.markdown("plan", { publish: true, description: "Merged plan" })
						.requiredString("commit", "Approved plan commit")
						.to(relabel)
						.state(({ ctx, event }) =>
							patch(ctx.state, { approvedCommit: String(event.params.commit) }),
						),
				),
		)
		.turn(
			flow
				.automatic<Params, State>(relabel)
				.description("Apply GitHub implementation label")
				.integrationTools("github_get_issue", "github_ensure_label", "github_set_issue_label")
				.run(async (ctx) => {
					const params = issue(ctx.params);
					const { approvedCommit, mergeSha } = review(ctx.state);
					if (!approvedCommit || !mergeSha) throw new Error("Approved plan receipt is missing");
					syncImplementationCheckout(ctx.repo.get("repo"), approvedCommit);
					const source = await call<RepositoryIssue>(ctx, "get_issue", {
						issueNumber: params.issueNumber,
					});
					if (source.state !== "open") return { outcome: "cancelled" };
					if (
						!source.labels.some(
							({ name }) => name === params.planLabel || name === params.triggerLabel,
						)
					)
						return { outcome: "cancelled" };
					// Add the new trigger first so a retry can resume after either label write.
					if (!source.labels.some(({ name }) => name === params.triggerLabel)) {
						await call(ctx, "ensure_label", {
							name: params.triggerLabel,
						});
						await call(ctx, "set_issue_label", {
							issueNumber: params.issueNumber,
							label: params.triggerLabel,
							present: true,
						});
					}
					if (source.labels.some(({ name }) => name === params.planLabel)) {
						await call(ctx, "set_issue_label", {
							issueNumber: params.issueNumber,
							label: params.planLabel,
							present: false,
						});
					}
					return { outcome: "ready" };
				})
				.outcome("cancelled", (outcome) =>
					outcome.description("Source issue cancelled").lifecycleStatus("aborted"),
				)
				.outcome("ready", (outcome) =>
					outcome
						.description("Implementation label confirmed")
						.to("implement")
						.effect(({ ctx }) => ({
							emit: [{ type: "plan_approved", data: { planRevision: ctx.process.planRevision } }],
						})),
				),
		);

	return {
		entryTurnId: begin,
		fragment,
		enabled: (params: Params) => isIssueOrigin(params) && !!params.planLabel,
		storeDraft: (state: State, draft: string) => patch(state, { draft }),
	};
}
