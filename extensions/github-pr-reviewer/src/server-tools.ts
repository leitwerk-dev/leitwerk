import {
	type GitHubIntegration,
	GitHubRepositoryScopeError,
	type GitHubReviewInput,
	GitHubThreadResolutionForbidden,
} from "@leitwerk-dev/github";
import {
	IntegrationHttpError,
	type IntegrationToolExecutionContext,
	type ServerExtensionAPI,
} from "@leitwerk-dev/process-sdk";
import { blocking, findingBody, type OpenFinding, parseReport } from "./report.js";
import { captureRevision, requiresReview } from "./revision.js";
import { eligibility, PROCESS_ID, type ReviewTarget, record } from "./scope.js";
import { initialState, paramsCodec, stateCodec } from "./state.js";

/** @internal */
export const INSPECT = "github_pr_reviewer_inspect";
/** @internal */
export const PUBLISH = "github_pr_reviewer_publish";

/** @internal */
export function httpStatus(error: unknown, ...codes: number[]) {
	return error instanceof IntegrationHttpError && codes.includes(error.status);
}

/** @internal */
export async function readTarget(integration: GitHubIntegration, target: ReviewTarget) {
	const client = integration.client(target.config.profile);
	if (client.profile.apiBaseUrl !== target.apiBaseUrl) return { status: "aborted" as const };
	try {
		const repo = await client.getRepositoryById(target.repositoryId);
		const pr = await client.getPullRequest(repo.owner.login, repo.name, target.prNumber);
		return { client, repo, pr, status: await eligibility(client, repo, pr, target) };
	} catch (error) {
		if (error instanceof GitHubRepositoryScopeError || httpStatus(error, 404, 410))
			return { status: "aborted" as const };
		throw error;
	}
}

/** @internal */
export function transient(error: unknown) {
	return error instanceof IntegrationHttpError
		? error.status === 429 || error.status >= 500
		: error instanceof TypeError ||
				(error instanceof Error &&
					(/TimeoutError|AbortError/.test(error.name) ||
						/response lost|rate limit|timed out|ECONNRESET|fetch failed/i.test(error.message)));
}

function owned(
	item: { user: { login: string } | null; body: string | null },
	login: string,
	marker: string,
) {
	return item.user?.login.toLowerCase() === login.toLowerCase() && item.body?.includes(marker);
}

/** @internal */
export function registerReviewerTools(api: ServerExtensionAPI, integration: GitHubIntegration) {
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
					if (transient(error))
						throw new Error("Transient GitHub PR reviewer failure", { cause: error });
					throw error;
				}
			},
		});
}

async function execute(
	integration: GitHubIntegration,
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
	const current = await readTarget(integration, target);
	if (current.status !== "eligible") return { outcome: current.status };
	const { client, repo, pr } = current;
	const owner = repo.owner.login;
	const number = pr.number;
	const revision = state.revision;
	if (pr.head.sha !== revision.headSha) {
		const latest = await captureRevision(client, repo, pr);
		if (!latest)
			throw new Error("Transient GitHub PR reviewer failure: PR changed during snapshot");
		if (
			!latest.commits.some(({ sha }) => sha === revision.headSha) ||
			(await requiresReview(client, repo, state.baseline ?? revision, latest))
		)
			return { outcome: "superseded" };
	}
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
	const identity = (key: string) => `${state.cycle}:${revision.headSha}:${key}`;
	const marker = (key: string) => `<!-- leitwerk-review:${ctx.process.id}:${identity(key)} -->`;
	const owns = (item: Parameters<typeof owned>[0], key: string) =>
		owned(item, client.profile.botLogin, marker(key));
	const comments = () => client.listReviewComments(owner, repo.name, number, ctx.signal);
	const ensureWrite = <T extends object>(
		type: string,
		key: string,
		find: () => Promise<T | null>,
		write: () => Promise<T>,
	) =>
		ctx.externalWrites.ensure(
			{
				writeType: `github.review.${type}`,
				dedupKey: `github.review:${ctx.process.id}:${identity(key)}`,
			},
			{
				reconcile: find,
				execute: async () => {
					ctx.signal.throwIfAborted();
					return write();
				},
				toMetadata: () => ({}),
			},
		);
	const threadPermission = (error: unknown) =>
		error instanceof GitHubThreadResolutionForbidden || httpStatus(error, 403, 404);
	const initialComments = state.open.some((finding) => finding.commentId && finding.commentNodeId)
		? await comments()
		: [];
	const open: OpenFinding[] = [];
	const followups: string[] = [];
	for (const finding of state.open) {
		const decision = report.priorFindingResolutions.find(
			({ findingId }) => findingId === finding.id,
		);
		if (!decision) throw new Error("Missing prior finding resolution");
		if (!decision.resolved) open.push(finding);
		const text = `${decision.resolved ? "Resolved" : "Still open"}: **${finding.title}** — ${decision.explanation}`;
		if (!finding.commentId || !finding.commentNodeId) {
			followups.push(text);
			continue;
		}
		const root = initialComments.find(
			(comment) =>
				comment.id === finding.commentId &&
				comment.node_id === finding.commentNodeId &&
				comment.in_reply_to_id == null &&
				comment.user?.login.toLowerCase() === client.profile.botLogin.toLowerCase(),
		);
		if (!root) {
			followups.push(text);
			continue;
		}
		const key = `reply:${finding.id}`;
		await ensureWrite(
			"reply",
			key,
			async () =>
				(await comments()).find(
					(comment) => comment.in_reply_to_id === root.id && owns(comment, key),
				) ?? null,
			() =>
				client.addReviewReply(
					owner,
					repo.name,
					number,
					root.id,
					`${text}\n\n${marker(key)}`,
					ctx.signal,
				),
		);
		if (!decision.resolved) continue;
		const findThread = () =>
			client.findOwnReviewThread(owner, repo.name, number, root.node_id, ctx.signal);
		try {
			const thread = await findThread();
			if (!thread?.viewerCanResolve || thread.isResolved) continue;
			await ensureWrite(
				"resolve",
				`resolve:${finding.id}`,
				async () => {
					const current = await findThread();
					return current?.isResolved && current.id === thread.id ? current : null;
				},
				() => client.resolveReviewThread(thread.id, ctx.signal),
			);
		} catch (error) {
			if (!threadPermission(error)) throw error;
		}
	}

	const newBlocking = report.findings.filter(blocking);
	const inline = newBlocking.filter(({ id }) => anchors.has(id));
	const blockingCount = newBlocking.length + open.length;
	const complete = report.complete && input.complete === true;
	const verdict = blockingCount ? "REQUEST_CHANGES" : complete ? "APPROVE" : "COMMENT";
	const self = pr.user?.login.toLowerCase() === client.profile.botLogin.toLowerCase();
	const body = (inlined: ReadonlySet<string>) =>
		[
			blockingCount
				? `${blockingCount} blocking finding${blockingCount === 1 ? "" : "s"}.`
				: complete
					? "LGTM"
					: "Review coverage incomplete.",
			...report.findings.map(
				(f) =>
					`- ${f.path}:${f.line} — ${inlined.has(f.id) ? `**${f.severity}** ${f.title}` : findingBody(f)}`,
			),
			...followups.map((text) => `- ${text}`),
			...report.testGaps.map((gap) => `- Test gap: ${gap}`),
		].join("\n\n");
	const create = (event: GitHubReviewInput["event"], items: typeof inline) =>
		client.createPullRequestReview(
			owner,
			repo.name,
			number,
			{
				event,
				commit_id: revision.headSha,
				body: `${body(new Set(items.map(({ id }) => id)))}\n\n${marker("review")}`,
				...(items.length
					? {
							comments: items.map((f) => ({
								path: f.path,
								side: f.side,
								line: f.line,
								body: `${findingBody(f)}\n\n${marker(`finding:${f.id}`)}`,
							})),
						}
					: {}),
			},
			ctx.signal,
		);
	const review = await ensureWrite(
		"create",
		"review",
		async () =>
			(await client.listPullRequestReviews(owner, repo.name, number, ctx.signal)).find(
				(review) => review.state !== "PENDING" && owns(review, "review"),
			) ?? null,
		async () => {
			const preferred: GitHubReviewInput["event"] = self ? "COMMENT" : verdict;
			const attempts: Array<[GitHubReviewInput["event"], typeof inline]> = [[preferred, inline]];
			if (inline.length) attempts.push([preferred, []]);
			if (preferred !== "COMMENT") {
				if (inline.length) attempts.push(["COMMENT", inline]);
				attempts.push(["COMMENT", []]);
			}
			let lastError: unknown;
			for (const [event, items] of attempts) {
				try {
					return await create(event, items);
				} catch (error) {
					if (!httpStatus(error, 422)) throw error;
					lastError = error;
				}
			}
			throw lastError;
		},
	);
	const posted = inline.length ? await comments() : [];
	for (const finding of newBlocking) {
		const comment = posted.find((value) => owns(value, `finding:${finding.id}`));
		open.push(
			comment ? { ...finding, commentId: comment.id, commentNodeId: comment.node_id } : finding,
		);
	}
	return {
		outcome: "published",
		open,
		markdown: `${review.state}: ${blockingCount ? `${blockingCount} blocking findings` : complete ? "LGTM" : "incomplete coverage"}`,
	};
}
