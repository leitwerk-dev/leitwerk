import type {
	defineExternalActionSource,
	ExtensionProcessDefinition,
	ProcessWatcherDefinition,
} from "@leitwerk-dev/process-sdk";
import type { GitIdentity } from "./finalization-git.js";
import type { RepositoryIssueOriginParams } from "./repository-change-launch-internal.js";
import {
	createRepositoryChangeProcess,
	type RepositoryChangeProcessConfig,
} from "./repository-change-process.js";
import type {
	PublicationContext,
	PublicationEvidence,
	PublicationParams,
	PublicationRequest,
	PublicationSource,
	PublicationState,
	PublicationReconciliationContext as RemoteContext,
	RepositoryChangePublicationAdapter,
} from "./repository-change-publication.js";
import {
	createRepositoryChangePublication,
	feedbackReplyKey,
	formatFeedbackReply,
	publicationObject as object,
	publicationRequestCopy,
	readPublicationState,
} from "./repository-change-publication.js";
import type { RepositoryChangeState } from "./repository-change-state.js";
import type {
	RepositoryFeedbackSourceConfig,
	RepositoryIssueCancelledSourceConfig,
	RepositoryPullRequestSourceConfig,
} from "./repository-host/index.js";

/** Shared process defaults for SSH-backed pull-request publication. @internal */
export function createPullRequestChangeProcess<
	P extends PublicationParams & {
		/** @internal */
		sshCredentialRef: string;
	},
	E,
	C,
>(
	provider: string,
	label: string,
	docker: boolean,
	config: Pick<
		RepositoryChangeProcessConfig<P>,
		"paramsCodec" | "launcher" | "workflow" | "planReview"
	> & {
		/** @internal */ publication: RepositoryChangePublicationAdapter<P>;
		/** @internal */ watcher: Omit<
			ProcessWatcherDefinition<P, E, C>,
			"id" | "label" | "description"
		>;
	},
): ExtensionProcessDefinition<P, RepositoryChangeState> {
	const { watcher, publication: adapter, ...definition } = config;
	const { process } = createRepositoryChangeProcess({
		...definition,
		publication: createRepositoryChangePublication(adapter),
		runtime: { docker },
		watchers: [
			{
				...watcher,
				id: "use_leitwerk",
				label: `${label} issue discovery`,
				description: `Launch a remote repository change for ${label} issues carrying the trigger label`,
			},
		],
		processId: `${provider}_repo_change_process`,
		displayName: `${label} Repo Change`,
		repositoryCredentials: ({ params }) => [
			{ projectKey: "repo", kind: "git_ssh", credentialRef: params.sshCredentialRef },
		],
	});
	return process;
}

/** Tools implementing the shared pull-request publication protocol. @internal */
function pullRequestDeliveryTools(provider: string): string[] {
	return [
		"get_pull_request",
		"add_pull_request_comment",
		"resolve_git_identity",
		"ensure_pull_request",
		"add_issue_comment",
		"add_pull_request_feedback_reaction",
		"reply_to_pull_request_feedback",
		"get_issue",
		"ensure_label",
		"update_issue",
	].map((name) => `${provider}_${name}`);
}

const callFor =
	(ctx: Pick<PublicationContext<unknown>, "callIntegrationTool">, provider: string) =>
	<T>(name: string, args: Record<string, unknown>) =>
		ctx.callIntegrationTool(`${provider}_${name}`, { projectKey: "repo", ...args }) as Promise<T>;

/** @internal */
export async function resolvePullRequestGitIdentity<P>(
	ctx: PublicationContext<P>,
	provider: string,
	profile: string,
	allowLookup = true,
): Promise<GitIdentity> {
	const project = ctx.repo.get("repo");
	const metadata = ctx.projects.find((candidate) => candidate.key === project.key)?.metadata;
	const identity = object(metadata?.["leitwerk.gitIdentity"]);
	if (
		identity.provider === provider &&
		identity.profile === profile &&
		(!allowLookup || (typeof identity.login === "string" && identity.login.trim())) &&
		[identity.name, identity.email].every((value) => typeof value === "string" && value.trim())
	)
		return identity as unknown as GitIdentity;
	if (!allowLookup) throw new Error(`Pinned ${provider} Git identity is unavailable`);
	return callFor(ctx, provider)<GitIdentity>("resolve_git_identity", {});
}

/** @internal */
function readPullRequestFeedback(
	current: PublicationState,
	event: unknown,
): Extract<PublicationEvidence, { kind: "feedback" }> {
	const value = object(event);
	const cursors = object(value.cursors);
	return {
		kind: "feedback",
		conversationCursor: Number(cursors.conversationCursor ?? current.conversationCursor),
		reviewCursor: Number(cursors.reviewCursor ?? current.reviewCursor),
		inlineCursor: Number(cursors.inlineCursor ?? current.inlineCursor),
		feedbackIds: (value.feedbackIds ?? []) as PublicationState["feedbackIds"],
	};
}

/** @internal */
type SourceFactory<C> = ReturnType<typeof defineExternalActionSource<C>>;

/** Shared wiring for providers implementing the pull-request source protocol. @internal */
export function pullRequestPublicationDefaults<P extends PublicationParams>(
	provider: string,
	label: string,
	external: {
		/** @internal */
		pullRequestFeedback: SourceFactory<
			Omit<RepositoryFeedbackSourceConfig, "disabled" | "terminalOutcome">
		>;
		/** @internal */
		pullRequestTerminal: SourceFactory<Omit<RepositoryPullRequestSourceConfig, "disabled">>;
		/** @internal */
		issueCancelled: SourceFactory<RepositoryIssueCancelledSourceConfig>;
	},
	profile: (params: P) => string,
	issueOrigin: (params: P) => RepositoryIssueOriginParams | undefined,
	labelKey: "id" | "name",
	ci: {
		/** @internal */ id: string;
		/** @internal */ label: string;
		/** @internal */ tools: readonly string[];
		/** @internal */ prompt(current: PublicationState): string;
	},
	options?: {
		/** @internal */ updatePullRequestTool?: string;
		/** @internal */ feedbackSourceIssueNumber?(params: P): number | undefined;
		/** @internal */ feedbackDiscussionReplies?: boolean;
	},
) {
	const remote = (state: RepositoryChangeState) =>
		readPublicationState(state, `${provider}RepoChange`);
	/** @internal */
	function requirePr(state: RepositoryChangeState) {
		const value = remote(state);
		if (!value.headSha || !value.prNumber || !value.prUrl)
			throw new Error("Pull request delivery state is incomplete");
		return {
			...value,
			/** @internal */ headSha: value.headSha,
			/** @internal */ prNumber: value.prNumber,
			/** @internal */ prUrl: value.prUrl,
		};
	}
	const feedback: PublicationSource<P> = {
		id: `${provider}_feedback`,
		kind: "feedback",
		label: `${label} pull request feedback`,
		source: external.pullRequestFeedback<P, RepositoryChangeState>(({ params, state }) => ({
			profile: profile(params),
			owner: params.owner,
			repo: params.repo,
			prNumber: requirePr(state).prNumber,
			conversationCursor: remote(state).conversationCursor,
			reviewCursor: remote(state).reviewCursor,
			inlineCursor: remote(state).inlineCursor,
			quietPeriodMs: 120000,
			pollInterval: "30s",
			...(options?.feedbackSourceIssueNumber
				? { sourceIssueNumber: options.feedbackSourceIssueNumber(params) }
				: {}),
		})),
		read: ({ state, event }) => readPullRequestFeedback(remote(state), event),
	};
	const terminal: PublicationSource<P>[] = (["merged", "closed"] as const).map(
		(terminalOutcome) => ({
			id: `${provider}_pr_${terminalOutcome}`,
			kind: "terminal",
			label: `${label} pull request ${terminalOutcome}`,
			source: external.pullRequestTerminal<P, RepositoryChangeState>(({ params, state }) => ({
				profile: profile(params),
				owner: params.owner,
				repo: params.repo,
				prNumber: requirePr(state).prNumber,
				terminalOutcome,
				pollInterval: "30s",
			})),
			read: ({ event }) => ({
				kind: "terminal",
				request: object(event).pullRequest as PublicationRequest,
			}),
		}),
	);
	const cancelled: PublicationSource<P> = {
		id: "source_cancelled",
		kind: "cancelled",
		label: "Source issue cancelled",
		enabled: (params) => issueOrigin(params) !== undefined,
		source: external.issueCancelled<P, RepositoryChangeState>(({ params }) => {
			const issue = issueOrigin(params);
			if (!issue) throw new Error(`${label} source issue metadata is unavailable`);
			return {
				profile: profile(params),
				owner: params.owner,
				repo: params.repo,
				issueNumber: issue.issueNumber,
				triggerLabel: issue.triggerLabel,
				pollInterval: "30s",
			};
		}),
		read: () => ({ kind: "cancelled" }),
	};
	async function finalizeIssue(ctx: RemoteContext<P>, pr: PublicationRequest | null) {
		const params = issueOrigin(ctx.params);
		if (!params) return;
		const call = callFor(ctx, provider);
		const issue = await call<{ labels: Array<{ id: number; name: string }> }>("get_issue", {
			issueNumber: params.issueNumber,
		});
		let labels = issue.labels
			.filter((label) => label.name !== params.triggerLabel)
			.map((label) => label[labelKey]);
		if (pr?.merged) {
			const done = await call<{ id: number; name: string }>("ensure_label", {
				name: params.doneLabel,
			});
			labels = [...new Set([...labels, done[labelKey]])];
		}
		await call("update_issue", {
			issueNumber: params.issueNumber,
			patch: { labels, ...(pr?.merged ? { state: "closed" } : {}) },
			writeKey: `${provider}:${ctx.process.id}:${pr?.merged ? "complete-source-issue" : pr ? "remove-source-trigger" : "no-changes-trigger"}`,
		});
		await call("add_issue_comment", {
			issueNumber: params.issueNumber,
			body: !pr
				? "No repository changes were needed. No pull request was opened."
				: pr.merged
					? `Merged ${pr.html_url}${pr.merge_commit_sha ? ` at ${pr.merge_commit_sha}` : ""}.`
					: `Leitwerk stopped because ${pr.html_url} was closed without merge.`,
			writeKey: `${provider}:${ctx.process.id}:${pr ? `${pr.merged ? "merged" : "closed"}-pr-comment` : "no-changes-comment"}`,
		});
	}
	const call = (ctx: PublicationContext<P>) => callFor(ctx, provider);
	const adapter: Omit<RepositoryChangePublicationAdapter<P>, "sources"> = {
		/** @internal */ namespace: `${provider}RepoChange`,
		/** @internal */ label: `${label} PR`,
		/** @internal */ feedbackDiscussionReplies: options?.feedbackDiscussionReplies,
		/** @internal */ ids: {
			/** @internal */ deliver: "deliver_change",
			/** @internal */ feedback: "revise_from_pull_request_feedback",
			/** @internal */ ciRepair: ci.id,
			/** @internal */ operator: "ci_operator_action",
		},
		/** @internal */ tools: {
			/** @internal */ delivery: pullRequestDeliveryTools(provider),
			/** @internal */ feedback: [
				`${provider}_get_pull_request`,
				`${provider}_list_pull_request_feedback`,
				...(options?.updatePullRequestTool ? [options.updatePullRequestTool] : []),
			],
			/** @internal */ ci: ci.tools,
		},
		/** @internal */ commitMessage: (kind: "feedback" | "ci") =>
			kind === "feedback" ? `fix: address ${label} review feedback` : `fix: repair ${ci.label}`,
		/** @internal */ prompt: (kind: "feedback" | "ci", current: PublicationState) =>
			kind === "feedback"
				? `Address the unseen ${label} pull-request feedback batch for PR #${current.prNumber}. Feedback identifiers: ${JSON.stringify(current.feedbackIds)}. Inspect the current checkout and use ${label} tools to read the full feedback. Do not rely on an earlier plan or conversation. Make only justified repository changes.${options?.updatePullRequestTool ? ` If your changes materially alter the scope or behavior of the pull request, refresh the PR description (and title if needed) with ${options.updatePullRequestTool} while keeping any existing issue link and Leitwerk process footer.` : ""} Call changes_ready if files need publishing, no_changes after an explicit diagnosis that no repository change is needed, or cannot_repair when operator action is required.`
				: ci.prompt(current),
		/** @internal */ identity: (ctx: PublicationContext<P>) =>
			resolvePullRequestGitIdentity(ctx, provider, profile(ctx.params)),
		/** @internal */ reconcileTerminal: (ctx, _current, pr) => finalizeIssue(ctx, pr),
		/** @internal */ unchanged: (ctx) => finalizeIssue(ctx, null),
		async ensureRequest(ctx) {
			const project = ctx.repo.get("repo");
			const issue = issueOrigin(ctx.params);
			const pr = await call(ctx)<PublicationRequest>("ensure_pull_request", {
				...publicationRequestCopy(ctx, issue?.issueUrl, issue && `Issue #${issue.issueNumber}`),
				head: project.workBranch,
				base: project.baseBranch,
			});
			if (!pr) throw new Error(`${label} pull request could not be created or found`);
			return pr;
		},
		async linkIssue(ctx, current) {
			const issue = issueOrigin(ctx.params);
			if (issue)
				await call(ctx)("add_issue_comment", {
					issueNumber: issue.issueNumber,
					body: `Leitwerk opened pull request ${current.prUrl}.`,
					writeKey: `${provider}:${ctx.process.id}:source-pr-link:${current.prNumber}`,
				});
		},
		async reply(ctx, current, result) {
			const invoke = call(ctx);
			const revision = current.headSha?.slice(0, 8) ?? "the current revision";
			for (const feedback of current.feedbackIds) {
				const body = options?.feedbackDiscussionReplies
					? formatFeedbackReply({
							published: result?.published ?? false,
							publishedMessage: `I updated the implementation in \`${revision}\`.`,
							unpublishedMessage: "I reviewed the feedback. No new code commit was published.",
							explanation: result?.discussionReplies?.[feedbackReplyKey(feedback)],
						})
					: `Addressed in ${revision}.`;
				await invoke("reply_to_pull_request_feedback", {
					pullRequestNumber: current.prNumber,
					feedbackKind: feedback.kind,
					feedbackId: feedback.id,
					body,
					writeKey: `${provider}:${ctx.process.id}:feedback-reply:${feedback.kind}:${feedback.id}:${current.headSha}`,
				});
			}
		},
		async acknowledge(ctx, current) {
			const invoke = call(ctx);
			for (const feedback of current.feedbackIds) {
				if (feedback.kind === "review") continue;
				await invoke("add_pull_request_feedback_reaction", {
					pullRequestNumber: current.prNumber,
					feedbackKind: feedback.kind,
					feedbackId: feedback.id,
					writeKey: `${provider}:${ctx.process.id}:feedback-eyes:${feedback.kind}:${feedback.id}`,
				});
			}
		},
		async head(ctx, current) {
			return (
				await call(ctx)<{ head: { sha: string } }>("get_pull_request", {
					pullRequestNumber: current.prNumber,
				})
			).head.sha;
		},
		async afterRebase(ctx, current) {
			await call(ctx)("add_pull_request_comment", {
				pullRequestNumber: current.prNumber,
				body: `Merge conflict repair completed at ${current.headSha}; base ${current.conflict?.baseSha}.`,
				writeKey: `rebase:${ctx.process.id}:${current.lastConflictKey}:${current.headSha}`,
			});
		},
	};
	return {
		/** @internal */ adapter,
		/** @internal */ conflict(source: PublicationSource<P>["source"]): PublicationSource<P> {
			return {
				id: `${provider}_merge_conflict`,
				kind: "conflict",
				label: "Rebase conflicting pull request",
				source,
				read: ({ event }) => ({
					kind: "conflict",
					conflict: object(event).conflict as NonNullable<PublicationState["conflict"]>,
				}),
			};
		},
		/** @internal */ requirePr,
		/** @internal */ feedback,
		/** @internal */ terminal,
		/** @internal */ cancelled,
	};
}
