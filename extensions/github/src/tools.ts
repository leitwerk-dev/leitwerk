import { existingObject, matchesPatch } from "@leitwerk-dev/coding/repository-host";
import {
	type IntegrationToolExecutionContext,
	numberArg,
	objectArg,
	projectParameters,
	type ServerExtensionAPI,
	stringArg,
} from "@leitwerk-dev/process-sdk";
import { resolveGitHubProjectBinding } from "./binding.js";
import type { GitHubIntegration } from "./capability.js";
import { assertGitHubRepository, matchesGitHubPullRequest } from "./client.js";

const object = (value: unknown) => objectArg(value, "Expected an object");

export function registerGitHubTools(api: ServerExtensionAPI, integration: GitHubIntegration) {
	const target = (ctx: IntegrationToolExecutionContext) => {
		const binding = resolveGitHubProjectBinding(ctx);
		assertGitHubRepository(
			integration.client(binding.profile).profile,
			binding.owner,
			binding.repo,
		);
		return binding;
	};
	api.tool({
		name: "github_resolve_git_identity",
		description: "Resolve the configured GitHub Git identity",
		parameters: projectParameters(),
		async execute(ctx) {
			const t = target(ctx);
			return integration.client(t.profile).resolveGitIdentity(t.profile);
		},
	});
	for (const name of [
		"github_ensure_label",
		"github_update_issue",
		"github_add_issue_comment",
		"github_add_pull_request_feedback_reaction",
		"github_reply_to_pull_request_feedback",
		"github_add_pull_request_comment",
		"github_update_pull_request",
	] as const) {
		const pullRequest =
			name === "github_add_pull_request_comment" || name === "github_update_pull_request";
		const update = name === "github_update_issue" || name === "github_update_pull_request";
		api.tool({
			name,
			description: pullRequest
				? update
					? "Update a GitHub pull request"
					: "Comment on a GitHub pull request"
				: "Reconcile GitHub delivery in the current process project",
			parameters: pullRequest
				? projectParameters(
						{
							pullRequestNumber: { type: "integer" },
							...(update
								? { patch: { type: "object" } }
								: { body: { type: "string" }, writeKey: { type: "string" } }),
						},
						["pullRequestNumber", update ? "patch" : "body"],
					)
				: {
						type: "object",
						properties: {
							projectKey: { type: "string" },
							issueNumber: { type: "integer" },
							pullRequestNumber: { type: "integer" },
							name: { type: "string" },
							patch: { type: "object" },
							body: { type: "string" },
							feedbackKind: { type: "string" },
							feedbackId: { type: "integer" },
							writeKey: { type: "string" },
						},
						required: ["projectKey"],
					},
			async execute(ctx, args) {
				const input = object(args);
				const t = target(ctx);
				const client = integration.client(t.profile);
				const key =
					!(pullRequest && update) && typeof input.writeKey === "string"
						? stringArg(input, "writeKey")
						: ctx.idempotencyKey;
				const signal = pullRequest ? ctx.signal : undefined;
				const marker = `<!-- leitwerk-write:${ctx.process.id}:${key} -->`;
				const issueNumber = () =>
					numberArg(
						input,
						pullRequest || input.issueNumber == null ? "pullRequestNumber" : "issueNumber",
					);
				const inlineFeedbackId =
					name === "github_reply_to_pull_request_feedback" && input.feedbackKind === "inline"
						? numberArg(input, "feedbackId")
						: undefined;
				let inlineReplyTarget = inlineFeedbackId;
				const findComment = async () => {
					const replies =
						name === "github_reply_to_pull_request_feedback"
							? await client.listFeedbackReplies(
									t.owner,
									t.repo,
									issueNumber(),
									stringArg(input, "feedbackKind"),
								)
							: await client.listIssueComments(t.owner, t.repo, issueNumber(), signal);
					if (inlineFeedbackId !== undefined) {
						const feedback = replies.find((comment) => comment.id === inlineFeedbackId);
						const parent = feedback && object(feedback).in_reply_to_id;
						// GitHub accepts replies only on the top-level review comment.
						// Keep the root for reconciliation if the feedback is deleted after the write.
						if (typeof parent === "number") inlineReplyTarget = parent;
					}
					return (
						replies.find(
							(comment) =>
								String(comment.body).includes(marker) &&
								(inlineReplyTarget === undefined ||
									object(comment).in_reply_to_id === inlineReplyTarget),
						) ?? null
					);
				};
				const result = await ctx.externalWrites.ensure(
					{
						writeType: pullRequest ? (update ? "github.update_pr" : "github.comment") : name,
						dedupKey: key,
					},
					{
						reconcile: async (phase): Promise<object | null> =>
							existingObject(async () => {
								if (name === "github_ensure_label")
									return (
										(await client.listLabels(t.owner, t.repo)).find(
											(label) => label.name === stringArg(input, "name"),
										) ?? null
									);
								if (update) {
									const current = await client[pullRequest ? "getPullRequest" : "getIssue"](
										t.owner,
										t.repo,
										issueNumber(),
										signal,
									);
									return current &&
										(phase === "already_recorded" || matchesPatch(current, object(input.patch)))
										? current
										: null;
								}
								if (name === "github_add_pull_request_feedback_reaction")
									return (
										(
											await client.listFeedbackReactions(
												t.owner,
												t.repo,
												stringArg(input, "feedbackKind"),
												numberArg(input, "feedbackId"),
											)
										).find(
											(reaction) =>
												reaction.content === "eyes" &&
												reaction.user.login.toLowerCase() === client.profile.botLogin.toLowerCase(),
										) ?? null
									);
								return findComment();
							}),
						execute: async (): Promise<object> => {
							if (name === "github_ensure_label")
								return client.createLabel(t.owner, t.repo, stringArg(input, "name"));
							if (update)
								return pullRequest
									? object(
											await client.updatePullRequest(
												t.owner,
												t.repo,
												issueNumber(),
												object(input.patch),
												signal,
											),
										)
									: client.updateIssue(t.owner, t.repo, issueNumber(), object(input.patch));
							if (name === "github_add_pull_request_feedback_reaction")
								return object(
									await client.addFeedbackReaction(
										t.owner,
										t.repo,
										stringArg(input, "feedbackKind"),
										numberArg(input, "feedbackId"),
									),
								);
							const body = `${stringArg(input, "body")}\n\n${marker}`;
							return object(
								await (name === "github_add_issue_comment" || pullRequest
									? client.addIssueComment(t.owner, t.repo, issueNumber(), body, signal)
									: client.replyFeedback(
											t.owner,
											t.repo,
											issueNumber(),
											stringArg(input, "feedbackKind"),
											inlineReplyTarget ?? numberArg(input, "feedbackId"),
											body,
										)),
							);
						},
						toMetadata: (value) =>
							pullRequest
								? { owner: t.owner, repo: t.repo, pullRequestNumber: issueNumber() }
								: { value },
					},
				);
				if (name === "github_ensure_label") return { name: stringArg(input, "name") };
				return result;
			},
		});
	}

	api.tool<Record<string, unknown>>({
		name: "github_set_issue_label",
		description: "Add or remove one label on the bound GitHub issue",
		modelVisible: false,
		parameters: projectParameters({
			issueNumber: { type: "integer" },
			label: { type: "string" },
			present: { type: "boolean" },
		}),
		async execute(ctx, input) {
			const t = target(ctx);
			const client = integration.client(t.profile);
			const number = numberArg(input, "issueNumber");
			const label = stringArg(input, "label");
			const present = input.present;
			if (String(number) !== ctx.project?.externalId || typeof present !== "boolean")
				throw new Error("Label changes require a bound issue and a desired label state");
			const receipt = { name: label, present };
			return ctx.externalWrites.ensure(
				{ writeType: "github.set_issue_label", dedupKey: ctx.idempotencyKey },
				{
					reconcile: async () => {
						const issue = await client.getIssue(t.owner, t.repo, number, ctx.signal);
						return issue.labels.some(({ name }) => name === label) === present ? receipt : null;
					},
					execute: () => client.setIssueLabel(t.owner, t.repo, number, label, present),
					toMetadata: () => receipt,
				},
			);
		},
	});
	api.tool<Record<string, unknown>>({
		name: "github_ensure_pull_request",
		description: "Create a GitHub pull request unless the branch pair already has one",
		parameters: projectParameters({
			title: { type: "string" },
			body: { type: "string" },
			head: { type: "string" },
			base: { type: "string" },
		}),
		async execute(ctx, input) {
			const t = target(ctx);
			const client = integration.client(t.profile);
			const head = stringArg(input, "head");
			const base = stringArg(input, "base");
			const planHead = ctx.project?.metadata?.["leitwerk.githubPlanBranch"];
			if (
				(head !== ctx.project?.workBranch && head !== planHead) ||
				base !== ctx.project?.baseBranch
			)
				throw new Error("Pull request branches must match the process project");
			const body = stringArg(input, "body");
			// The marker identifies the plan PR even if it closes before a lost create is reconciled.
			const planMarker = head === planHead ? `<!-- leitwerk-plan:${ctx.process.id} -->` : undefined;
			const find = async () => {
				const candidates = (await client.listPullRequests(t.owner, t.repo, "all")).filter(
					(candidate) => matchesGitHubPullRequest(candidate, t.owner, t.repo, head, base),
				);
				if (!planMarker) return candidates[0] ?? null;
				return (
					candidates.find((candidate) => candidate.body?.includes(planMarker)) ??
					candidates.find((candidate) => candidate.state === "open") ??
					null
				);
			};
			return ctx.externalWrites.ensure(
				{
					writeType: "github.ensure_pr",
					dedupKey: planMarker ? `github:${ctx.process.id}:plan-pr` : ctx.idempotencyKey,
				},
				{
					reconcile: () => existingObject(find),
					execute: () =>
						client.createPullRequest(t.owner, t.repo, {
							title: stringArg(input, "title"),
							body: planMarker ? `${body}\n\n${planMarker}` : body,
							head,
							base,
						}),
					toMetadata: (pr) => ({ number: pr.number, url: pr.html_url }),
				},
			);
		},
	});
	for (const [name, description, numberName, method] of [
		[
			"github_get_issue",
			"Read a GitHub issue in the current process project",
			"issueNumber",
			"getIssue",
		],
		[
			"github_get_pull_request",
			"Read a GitHub pull request in the current process project",
			"pullRequestNumber",
			"getPullRequest",
		],
	] as const) {
		api.tool<Record<string, unknown>>({
			name,
			description,
			parameters: projectParameters({ [numberName]: { type: "integer" } }),
			async execute(ctx, input) {
				const t = target(ctx);
				return integration
					.client(t.profile)
					[method](t.owner, t.repo, numberArg(input, numberName), ctx.signal);
			},
		});
	}
	api.tool<Record<string, unknown>>({
		name: "github_list_pull_request_feedback",
		description: "Read GitHub pull request conversation, reviews, and inline comments",
		parameters: projectParameters({ pullRequestNumber: { type: "integer" } }),
		async execute(ctx, input) {
			const t = target(ctx);
			const client = integration.client(t.profile);
			const prNumber = numberArg(input, "pullRequestNumber");
			const project = ctx.project;
			const issueNumber = Number(project?.externalId);
			if (
				project &&
				Number.isSafeInteger(issueNumber) &&
				issueNumber > 0 &&
				project.workBranch === `leitwerk/issue-${issueNumber}`
			) {
				const pr = await client.getPullRequest(t.owner, t.repo, prNumber, ctx.signal);
				if (matchesGitHubPullRequest(pr, t.owner, t.repo, project.workBranch, project.baseBranch))
					return client.listActionablePullRequestFeedback(t.owner, t.repo, prNumber, {
						signal: ctx.signal,
						sourceIssueNumber: issueNumber,
					});
			}
			return client.listActionablePullRequestFeedback(t.owner, t.repo, prNumber, {
				signal: ctx.signal,
			});
		},
	});
	api.tool<Record<string, unknown>>({
		name: "github_list_plan_pull_request_feedback",
		description: "Read eligible feedback on the source issue's plan pull request",
		modelVisible: false,
		parameters: projectParameters({ pullRequestNumber: { type: "integer" } }),
		async execute(ctx, input) {
			const t = target(ctx);
			const client = integration.client(t.profile);
			const issueNumber = Number(ctx.project?.externalId);
			const planBranch = ctx.project?.metadata?.["leitwerk.githubPlanBranch"];
			if (
				!Number.isSafeInteger(issueNumber) ||
				issueNumber < 1 ||
				planBranch !== `leitwerk/plan-${issueNumber}`
			)
				throw new Error("GitHub plan review has no bound source issue");
			const prNumber = numberArg(input, "pullRequestNumber");
			const pr = await client.getPullRequest(t.owner, t.repo, prNumber, ctx.signal);
			if (
				!ctx.project ||
				!matchesGitHubPullRequest(pr, t.owner, t.repo, planBranch, ctx.project.baseBranch)
			)
				throw new Error("Pull request branches must match the GitHub plan review");
			return client.listActionablePullRequestFeedback(t.owner, t.repo, prNumber, {
				signal: ctx.signal,
				sourceIssueNumber: issueNumber,
				includeEdits: true,
			});
		},
	});
	api.tool<Record<string, unknown>>({
		name: "github_get_ci_diagnostics",
		description:
			"Read failed check annotations and bounded Actions logs for the current request revision",
		parameters: projectParameters(
			{ pullRequestNumber: { type: "integer" }, headSha: { type: "string" } },
			["pullRequestNumber", "headSha"],
		),
		async execute(ctx, input) {
			const t = target(ctx);
			const client = integration.client(t.profile);
			const number = numberArg(input, "pullRequestNumber");
			const pr = await client.getPullRequest(t.owner, t.repo, number, ctx.signal);
			if (pr.head.ref !== ctx.project?.workBranch || pr.base.ref !== ctx.project.baseBranch)
				throw new Error("Pull request does not belong to the process branches");
			return client.getCiDiagnostics(
				t.owner,
				t.repo,
				number,
				stringArg(input, "headSha"),
				ctx.signal,
			);
		},
	});

	api.tool<Record<string, unknown>>({
		name: "github_get_checks",
		description: "Read GitHub Actions check runs for a commit",
		parameters: projectParameters({ headSha: { type: "string" } }),
		async execute(ctx, input) {
			const t = target(ctx);
			return integration
				.client(t.profile)
				.getCheckSummary(t.owner, t.repo, stringArg(input, "headSha"));
		},
	});
}
