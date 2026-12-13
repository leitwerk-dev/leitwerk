import { asUnknownRecord } from "@leitwerk-dev/domain";
import {
	type GitHubRepository,
	GitHubRepositoryScopeError,
	type GitHubReviewClient,
	type GitHubReviewComment,
	type GitHubReviewInput,
	type GitHubReviewIntegration,
	GitHubThreadResolutionForbidden,
} from "@leitwerk-dev/github";
import {
	IntegrationHttpError,
	type IntegrationToolExecutionContext,
	type ServerExtensionAPI,
} from "@leitwerk-dev/process-sdk";
import {
	blocking,
	escapeReviewMarkers,
	findingBody,
	type OpenFinding,
	parseReport,
	type Report,
} from "./report.js";
import { captureRevision, matchesPullRequestRevision, requiresReview } from "./revision.js";
import { eligibility, PROCESS_ID, type ReviewTarget, record } from "./scope.js";
import { initialState, paramsCodec, type State, stateCodec } from "./state.js";

/** @internal */
export const INSPECT = "github_pr_reviewer_inspect";
/** @internal */
export const PUBLISH = "github_pr_reviewer_publish";

/** @internal */
export function httpStatus(error: unknown, ...codes: number[]) {
	return error instanceof IntegrationHttpError && codes.includes(error.status);
}

/** @internal */
export function reviewerClient(integration: GitHubReviewIntegration, profile: string) {
	const client = integration.client(profile);
	if (!client.profile.reviewerOnly)
		throw new Error("GitHub reviewer requires a dedicated reviewer_only GitHub profile");
	return client;
}

/** @internal */
export async function readTarget(
	client: GitHubReviewClient,
	target: ReviewTarget,
	signal?: AbortSignal,
) {
	if (client.profile.apiBaseUrl !== target.apiBaseUrl) return { status: "aborted" as const };
	try {
		const repo = await client.getRepositoryById(target.repositoryId, signal);
		const pr = await client.getPullRequest(repo.owner.login, repo.name, target.prNumber, signal);
		const baseRepoId = asUnknownRecord(asUnknownRecord(pr.base)?.repo)?.id;
		if (typeof baseRepoId === "number" && baseRepoId !== target.repositoryId)
			throw new Error("Transient GitHub PR reviewer failure: PR repository changed during lookup");
		return { repo, pr, status: await eligibility(client, repo, pr, target, signal) };
	} catch (error) {
		if (error instanceof GitHubRepositoryScopeError || httpStatus(error, 404, 410))
			return { status: "aborted" as const };
		throw error;
	}
}

type PublicationStopOutcome = "aborted" | "completed" | "paused" | "superseded";

async function checkTargetRevision(
	client: GitHubReviewClient,
	current: Awaited<ReturnType<typeof readTarget>>,
	state: State,
	signal: AbortSignal,
): Promise<"eligible" | PublicationStopOutcome> {
	if (current.status !== "eligible") return current.status;
	const { repo, pr } = current;
	const revision = state.revision;
	if (matchesPullRequestRevision(pr, revision)) return "eligible";
	const latest = await captureRevision(client, repo, pr, signal);
	if (!latest) throw new Error("Transient GitHub PR reviewer failure: PR changed during snapshot");
	return !latest.commits.some(({ sha }) => sha === revision.headSha) ||
		(await requiresReview(client, repo, state.baseline ?? revision, latest, signal))
		? "superseded"
		: "eligible";
}

class PublicationStopped extends Error {
	constructor(readonly outcome: PublicationStopOutcome) {
		super(`GitHub PR review publication stopped: ${outcome}`);
	}
}

function executionError(error: unknown): unknown {
	return error instanceof AggregateError && error.cause !== undefined
		? executionError(error.cause)
		: error;
}

function transient(failure: unknown) {
	const error = executionError(failure);
	return error instanceof IntegrationHttpError
		? error.status === 429 || error.status >= 500
		: error instanceof TypeError ||
				(error instanceof Error &&
					(/TimeoutError|AbortError/.test(error.name) ||
						/response lost|rate limit|timed out|ECONNRESET|fetch failed/i.test(error.message)));
}

/** @internal */
export function registerReviewerTools(
	api: ServerExtensionAPI,
	integration: GitHubReviewIntegration,
) {
	for (const name of [INSPECT, PUBLISH])
		api.tool({
			name,
			description: "Recheck and publish the current pinned GitHub PR review",
			modelVisible: false,
			parameters: {
				type: "object",
				properties: {
					projectKey: { const: "repo" },
					anchors: { type: "array", items: { type: "string" } },
					complete: { type: "boolean" },
				},
				required: ["projectKey"],
				additionalProperties: false,
			},
			async execute(ctx, args) {
				try {
					return await execute(integration, ctx, name, args);
				} catch (error) {
					const cause = executionError(error);
					if (cause instanceof PublicationStopped) return { outcome: cause.outcome };
					if (transient(error))
						throw new Error("Transient GitHub PR reviewer failure", { cause: error });
					throw error;
				}
			},
		});
}

function reviewReceipts(
	client: GitHubReviewClient,
	repo: GitHubRepository,
	number: number,
	instanceId: string,
	state: State,
	signal?: AbortSignal,
) {
	const identity = `${instanceId}:${state.cycle}:${state.revision.headSha}`;
	const marker = (key: string) => `<!-- leitwerk-review:${identity}:${key} -->`;
	const botLogin = client.profile.botLogin.toLowerCase();
	const owns = (item: { user: { login: string } | null; body: string | null }, key: string) =>
		item.user?.login.toLowerCase() === botLogin && item.body?.includes(marker(key));
	return {
		identity,
		marker,
		botLogin,
		owns,
		comments: () => client.listReviewComments(repo.owner.login, repo.name, number, signal),
		findReview: async () =>
			(await client.listPullRequestReviews(repo.owner.login, repo.name, number, signal)).find(
				(review) => review.state !== "PENDING" && owns(review, "review"),
			) ?? null,
	};
}

function publishedOpenFindings(
	state: State,
	report: Report,
	posted: GitHubReviewComment[],
	owns: ReturnType<typeof reviewReceipts>["owns"],
): OpenFinding[] {
	const open = state.open.filter((_, index) => !report.priorFindingResolutions[index].resolved);
	for (const finding of report.findings.filter(blocking)) {
		const comment = posted.find(
			(value) => value.in_reply_to_id == null && owns(value, `finding:${finding.id}`),
		);
		open.push(
			comment ? { ...finding, commentId: comment.id, commentNodeId: comment.node_id } : finding,
		);
	}
	return open;
}

/** Recover accepted publication without performing any external writes. @internal */
export async function recoverPublishedReview(
	client: GitHubReviewClient,
	repo: GitHubRepository,
	number: number,
	instanceId: string,
	state: State,
	signal?: AbortSignal,
) {
	const { findReview, comments, owns } = reviewReceipts(
		client,
		repo,
		number,
		instanceId,
		state,
		signal,
	);
	const review = await findReview();
	if (!review) return null;
	const report = parseReport(state.report, state.open);
	const posted = report.findings.some(blocking) ? await comments() : [];
	return {
		outcome: "published",
		open: publishedOpenFindings(state, report, posted, owns),
		markdown: `Recovered GitHub review ${review.id}`,
	};
}

async function execute(
	integration: GitHubReviewIntegration,
	ctx: IntegrationToolExecutionContext,
	name: string,
	args: unknown,
) {
	if (
		ctx.process.processId !== PROCESS_ID ||
		ctx.project?.key !== "repo" ||
		ctx.turn.turnId !== (name === INSPECT ? "announce" : "publish")
	)
		throw new Error("GitHub review tool is restricted to its process turn");
	const target = paramsCodec.parse(JSON.parse(ctx.process.paramsJson ?? "null"));
	const state = ctx.process.stateJson
		? stateCodec.parse(JSON.parse(ctx.process.stateJson))
		: initialState(target);
	const client = reviewerClient(integration, target.config.profile);
	const current = await readTarget(client, target, ctx.signal);
	const status = await checkTargetRevision(client, current, state, ctx.signal);
	if (current.status !== "eligible" || status !== "eligible") {
		const recovered =
			name === PUBLISH && current.repo && (status === "paused" || status === "superseded")
				? await recoverPublishedReview(
						client,
						current.repo,
						target.prNumber,
						ctx.process.id,
						state,
						ctx.signal,
					)
				: null;
		return recovered ?? { outcome: status };
	}
	const { repo, pr } = current;
	const owner = repo.owner.login;
	const repositoryName = repo.name;
	const number = pr.number;
	const revision = state.revision;
	if (name === INSPECT)
		return {
			outcome: "eligible",
			title: pr.title.slice(0, 600),
			body: (pr.body ?? "").slice(0, 4000),
		};
	const input = record(args);
	if (!Array.isArray(input.anchors) || input.anchors.length > 8)
		throw new Error("Invalid review anchors");
	const anchors = new Set(input.anchors);
	const report = parseReport(state.report, state.open);
	const { identity, marker, botLogin, owns, comments, findReview } = reviewReceipts(
		client,
		repo,
		number,
		ctx.process.id,
		state,
		ctx.signal,
	);
	const readPublicationTarget = async () => {
		const latest = await readTarget(client, target, ctx.signal);
		if (latest.repo && (latest.repo.owner.login !== owner || latest.repo.name !== repositoryName))
			throw new Error("Transient GitHub PR reviewer failure: repository moved during publication");
		if (latest.status !== "eligible") throw new PublicationStopped(latest.status);
		return latest;
	};
	const assertEligible = async () => {
		const latest = await readPublicationTarget();
		if (!matchesPullRequestRevision(latest.pr, revision)) {
			const observed = { headSha: latest.pr.head.sha, baseSha: latest.pr.base.sha };
			const status = await checkTargetRevision(client, latest, state, ctx.signal);
			if (status !== "eligible") throw new PublicationStopped(status);
			const confirmed = await readPublicationTarget();
			if (!matchesPullRequestRevision(confirmed.pr, observed))
				throw new Error("Transient GitHub PR reviewer failure: PR changed before publication");
		}
		ctx.signal.throwIfAborted();
	};
	const ensureWrite = <T extends NonNullable<unknown>>(
		type: string,
		key: string,
		find: (recorded: boolean) => Promise<T | null>,
		write: () => Promise<T>,
	) =>
		ctx.externalWrites.ensure(
			{
				writeType: `github.review.${type}`,
				dedupKey: `github.review:${identity}:${key}`,
			},
			{
				reconcile: (phase) => find(phase === "already_recorded"),
				execute: async () => {
					ctx.signal.throwIfAborted();
					return write();
				},
				toMetadata: () => ({}),
			},
		);
	const publishFollowups = async () => {
		const initialComments = state.open.some((finding) => finding.commentId && finding.commentNodeId)
			? await comments()
			: [];
		const followups: string[] = [];
		for (const [index, finding] of state.open.entries()) {
			const decision = report.priorFindingResolutions[index];
			const text = `${decision.resolved ? "Resolved" : "Still open"}: **${finding.title}** — ${decision.explanation}`;
			const root =
				finding.commentId &&
				finding.commentNodeId &&
				initialComments.find(
					(comment) =>
						comment.id === finding.commentId &&
						comment.node_id === finding.commentNodeId &&
						comment.in_reply_to_id == null &&
						comment.user?.login.toLowerCase() === botLogin,
				);
			if (!root) {
				followups.push(text);
				continue;
			}
			const key = `reply:${finding.id}`;
			try {
				const reply = await ensureWrite<"present" | "deleted">(
					"reply",
					key,
					async (recorded) => {
						const present = (await comments()).some(
							(comment) => comment.in_reply_to_id === root.id && owns(comment, key),
						);
						return present ? "present" : recorded ? "deleted" : null;
					},
					async () => {
						await assertEligible();
						await client.addReviewReply(
							owner,
							repositoryName,
							number,
							root.id,
							`${text}\n\n${marker(key)}`,
							ctx.signal,
						);
						return "present";
					},
				);
				if (reply === "deleted") {
					followups.push(text);
					continue;
				}
			} catch (error) {
				if (!httpStatus(executionError(error), 404)) throw error;
				followups.push(text);
				continue;
			}
			if (!decision.resolved) continue;
			const findThread = () =>
				client.findOwnReviewThread(owner, repositoryName, number, root.node_id, ctx.signal);
			try {
				const thread = await findThread();
				if (!thread?.viewerCanResolve || thread.isResolved) continue;
				await ensureWrite(
					"resolve",
					`resolve:${finding.id}`,
					async (recorded) => {
						// A maintainer can reopen a thread after we recorded its resolution.
						if (recorded) return thread;
						const current = await findThread();
						return current?.isResolved && current.id === thread.id ? current : null;
					},
					async () => {
						await assertEligible();
						return client.resolveReviewThread(thread.id, ctx.signal);
					},
				);
			} catch (error) {
				const cause = executionError(error);
				if (!(cause instanceof GitHubThreadResolutionForbidden) && !httpStatus(cause, 403, 404))
					throw error;
			}
		}
		return followups;
	};

	const newBlocking = report.findings.filter(blocking);
	const inline = newBlocking.filter(({ id }) => anchors.has(id));
	const blockingCount =
		newBlocking.length + report.priorFindingResolutions.filter(({ resolved }) => !resolved).length;
	const complete = report.complete && input.complete === true;
	const verdict = blockingCount ? "REQUEST_CHANGES" : complete ? "APPROVE" : "COMMENT";
	const self = pr.user?.login.toLowerCase() === botLogin;
	const body = (inlined: ReadonlySet<string>, followups: string[]) =>
		[
			blockingCount
				? `${blockingCount} blocking finding${blockingCount === 1 ? "" : "s"}.`
				: complete
					? "LGTM"
					: "Review coverage incomplete.",
			...report.findings.map(
				(f) =>
					`- ${escapeReviewMarkers(JSON.stringify(f.path))}:${f.line} — ${inlined.has(f.id) ? `**${f.severity}** ${f.title}` : findingBody(f)}`,
			),
			...followups.map((text) => `- ${text}`),
			...report.testGaps.map((gap) => `- Test gap: ${gap}`),
		].join("\n\n");
	const create = (event: GitHubReviewInput["event"], items: typeof inline, followups: string[]) =>
		client.createPullRequestReview(
			owner,
			repositoryName,
			number,
			{
				event,
				commit_id: revision.headSha,
				body: `${body(new Set(items.map(({ id }) => id)), followups)}\n\n${marker("review")}`,
				comments: items.length
					? items.map((f) => ({
							path: f.path,
							side: f.side,
							line: f.line,
							body: `${findingBody(f)}\n\n${marker(`finding:${f.id}`)}`,
						}))
					: undefined,
			},
			ctx.signal,
		);
	const review = await ensureWrite("create", "review", findReview, async () => {
		const followups = await publishFollowups();
		let event: GitHubReviewInput["event"] = self ? "COMMENT" : verdict;
		let items = inline;
		for (;;) {
			await assertEligible();
			try {
				return await create(event, items, followups);
			} catch (error) {
				if (httpStatus(error, 422) && items.length) items = [];
				else if (event !== "COMMENT" && httpStatus(error, 403, 422)) event = "COMMENT";
				else throw error;
			}
		}
	});
	const posted = inline.length ? await comments() : [];
	return {
		outcome: "published",
		open: publishedOpenFindings(state, report, posted, owns),
		markdown: `${review.state}: ${blockingCount ? `${blockingCount} blocking findings` : complete ? "LGTM" : "incomplete coverage"}`,
	};
}
