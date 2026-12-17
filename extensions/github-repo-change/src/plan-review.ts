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
import type { RepositoryIssue, RepositoryPullRequest } from "@leitwerk-dev/coding/repository-host";
import {
	type GitHubFeedbackEvent,
	type GitHubFeedbackItem,
	githubExternal,
	githubFeedbackVersion,
	matchesGitHubPullRequest,
} from "@leitwerk-dev/github";
import {
	automaticTurn,
	type FlowAutomaticRunContext,
	llmTurn,
	requiredOutcomeMarkdown,
	requiredString,
} from "@leitwerk-dev/process-sdk";
import { type GitHubRepoChangeParams, isIssueOrigin } from "./params.js";

type Params = GitHubRepoChangeParams;
type State = RepositoryChangeState;
type Context = FlowAutomaticRunContext<Params, State>;

interface ReviewState {
	draft: string;
	reviewSummary?: string;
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
	body: string,
) {
	const missedAcknowledgments: number[] = [];
	// The plan is already published. A rejected reply must still let review resume.
	for (const item of feedback) {
		try {
			await call(ctx, "reply_to_pull_request_feedback", {
				pullRequestNumber,
				feedbackId: item.id,
				feedbackKind: item.kind,
				body,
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
	let revision: string;
	try {
		revision = withPlanGit(remote(ctx), (git) =>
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
		formatFeedbackReply({
			published: revision !== parent,
			publishedMessage: `I updated the plan in \`${revision.slice(0, 8)}\`.`,
			unpublishedMessage: "I reviewed the feedback and kept the plan unchanged.",
			explanation: current.reviewSummary,
		}),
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

	const turns = {
		[begin]: automaticTurn<Params, State>({
			description: "Prepare plan pull request",
			run: (ctx) => {
				const parent = withPlanGit(remote(ctx), (git) => planHead(git, ctx.params.baseBranch));
				if (!parent) throw new Error("The plan target branch does not exist");
				return { outcome: "ready", params: { parent } };
			},
			outcomes: {
				ready: {
					description: "Plan base revision captured",
					parameters: { parent: requiredString("Plan base commit") },
					to: publish,
					effect: ({ ctx, event }) => ({
						state: patch(ctx.state, { parent: String(event.params.parent) }),
					}),
				},
			},
		}),
		[publish]: automaticTurn<Params, State>({
			description: "Publish plan pull request",
			integrationTools: [
				"github_ensure_pull_request",
				"github_get_pull_request",
				"github_reply_to_pull_request_feedback",
			],
			run: publishPlanPullRequest,
			outcomes: {
				terminal: { description: "Return to the GitHub review wait", to: wait, parameters: {} },
				refresh: {
					description: "Reload feedback against the updated plan branch",
					to: load,
					parameters: {},
				},
				published: {
					description: "Plan pull request published",
					parameters: {
						prNumber: { type: "number", required: true, description: "Plan PR number" },
					},
					to: wait,
					effect: ({ ctx, event }) => ({
						state: patch(ctx.state, {
							prNumber: Number(event.params.prNumber),
							draft: "",
							reviewSummary: undefined,
							feedback: [],
							feedbackIds: [],
						}),
					}),
				},
			},
		}),
		[wait]: automaticTurn<Params, State>({
			description: "Wait for GitHub plan review",
			waitFor: () => false,
			run: () => {
				throw new Error("Plan review waits for GitHub events");
			},
			outcomes: {
				waiting: {
					description: "Wait for the plan pull request",
					parameters: {},
					effect: () => ({ processPatch: { lifecycleStatus: "waiting" } }),
				},
			},
			externalActions: {
				github_plan_merged: {
					id: "github_plan_merged",
					label: "Plan pull request merged",
					source: githubExternal.pullRequestTerminal<Params, State>((ctx) => ({
						...sourceConfig(ctx),
						terminalOutcome: "merged",
					})),
					to: promote,
					effect: ({ state, event }) => {
						const { pullRequest } = event as { pullRequest: RepositoryPullRequest };
						if (
							pullRequest?.number !== review(state).prNumber ||
							!pullRequest?.merged ||
							!pullRequest.merge_commit_sha
						)
							throw new Error("Invalid plan pull request merge");
						return { state: patch(state, { mergeSha: pullRequest.merge_commit_sha }) };
					},
				},
				github_plan_closed: {
					id: "github_plan_closed",
					label: "Plan pull request closed",
					source: githubExternal.pullRequestTerminal<Params, State>((ctx) => ({
						...sourceConfig(ctx),
						terminalOutcome: "closed",
					})),
					lifecycleStatus: "aborted",
				},
				github_plan_cancelled: {
					id: "github_plan_cancelled",
					label: "Source issue cancelled",
					source: githubExternal.issueCancelled<Params, State>(({ params }) => {
						const source = issue(params);
						return {
							profile: source.githubProfile,
							owner: source.owner,
							repo: source.repo,
							issueNumber: source.issueNumber,
							triggerLabel: source.planLabel,
						};
					}),
					lifecycleStatus: "aborted",
				},
				github_plan_feedback: {
					id: "github_plan_feedback",
					label: "Review GitHub plan feedback",
					source: githubExternal.pullRequestFeedback<Params, State>((ctx) => {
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
					to: load,
					effect: ({ event, state }) => {
						const { feedbackIds, cursors } = event as GitHubFeedbackEvent;
						const versions = { ...review(state).feedbackVersions };
						for (const { kind, id, version } of feedbackIds)
							if (version) versions[`${kind}:${id}`] = version;
						return {
							state: patch(state, { ...cursors, feedbackIds, feedbackVersions: versions }),
						};
					},
				},
			},
		}),
		[load]: automaticTurn<Params, State>({
			description: "Read plan feedback",
			waitFor: ({ state }) => !!review(state).feedbackIds?.length,
			integrationTools: ["github_get_pull_request", "github_list_plan_pull_request_feedback"],
			run: async (ctx) => {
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
			},
			outcomes: {
				terminal: { description: "Return to the GitHub review wait", to: wait, parameters: {} },
				ready: {
					description: "Plan feedback loaded",
					parameters: {
						draft: requiredString("Current plan"),
						parent: requiredString("Reviewed revision"),
						feedback: requiredString("Review comments"),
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
			description: "Revise plan from GitHub feedback",
			executionPurpose: "coding.planning",
			availableTools: ["read", "grep", "find", "ls"],
			context: "fresh",
			prompt: ({ state, prompts }) => {
				const current = review(state);
				return [
					"Revise the implementation plan using the eligible GitHub review feedback. Preserve relevant reviewer edits and keep repository changes limited to the plan text.",
					"Call plan_revised with the full plan as Markdown and a few sentences for reviewers. Name the sections or decisions that changed and explain why. If the plan stayed the same, explain how it already covers the feedback. Omit mentions and secrets.",
					`Original request:\n${prompts.initial}`,
					`Current plan:\n${current.draft}`,
					`Review feedback:\n${JSON.stringify(current.feedback)}`,
				].join("\n\n");
			},
			publishedProduct: "github-plan-draft",
			turnResultMarkdown: requiredOutcomeMarkdown,
			outcomes: {
				plan_revised: {
					description: "Save the revised plan and the explanation for its GitHub reviewers",
					parameters: {
						reviewSummary: requiredString(
							"What changed in the plan and why, or why it stayed the same",
						),
					},
					to: publish,
					effect: ({ ctx, event }) => ({
						state: patch(ctx.state, {
							draft: event.turnResultMarkdown ?? "",
							reviewSummary: String(event.params.reviewSummary).trim(),
						}),
					}),
				},
			},
		}),
		[promote]: automaticTurn<Params, State>({
			description: "Import approved GitHub plan",
			waitFor: ({ state }) => !!review(state).mergeSha,
			integrationTools: ["github_get_pull_request"],
			run: async (ctx) => {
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
			},
			outcomes: {
				approved: {
					description: "Merged plan imported",
					parameters: {
						plan: requiredString("Merged plan"),
						commit: requiredString("Approved plan commit"),
					},
					publishedProduct: "plan",
					turnResultMarkdownParameter: "plan",
					to: relabel,
					effect: ({ ctx, event }) => ({
						state: patch(ctx.state, { approvedCommit: String(event.params.commit) }),
					}),
				},
			},
		}),
		[relabel]: automaticTurn<Params, State>({
			description: "Apply GitHub implementation label",
			integrationTools: ["github_get_issue", "github_ensure_label", "github_set_issue_label"],
			run: async (ctx) => {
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
			},
			outcomes: {
				cancelled: {
					description: "Source issue cancelled",
					parameters: {},
					lifecycleStatus: "aborted",
				},
				ready: {
					description: "Implementation label confirmed",
					parameters: {},
					to: "implement",
					effect: ({ ctx }) => ({
						emit: [{ type: "plan_approved", data: { planRevision: ctx.process.planRevision } }],
					}),
				},
			},
		}),
	};

	return {
		entryTurnId: begin,
		turns,
		enabled: (params: Params) => isIssueOrigin(params) && !!params.planLabel,
		storeDraft: (state: State, draft: string) => patch(state, { draft }),
	};
}
