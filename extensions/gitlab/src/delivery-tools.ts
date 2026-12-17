import { createHash } from "node:crypto";
import {
	isValidMergeRequestTitle,
	type MergeRequestTitleUpdate,
} from "@leitwerk-dev/coding/repository-change-publication";
import {
	type IntegrationToolExecutionContext,
	numberArg,
	type ProcessProjectRepoLike,
	projectParameters,
	type ServerExtensionAPI,
	stringArg,
} from "@leitwerk-dev/process-sdk";
import type { GitLabIntegration } from "./capability.js";
import { assertGitLabBranchBinding, GitLabError } from "./client.js";
import { mergeRequestBody } from "./merge-request-template.js";
import {
	ensureGitLabComment,
	ensureGitLabSeenReaction,
	resolveGitLabBinding,
	resolveGitLabRepositoryBinding,
} from "./tools.js";

class TitleUpdateSkipped extends Error {}

const TITLE_CONFLICT =
	"The merge request title or description changed. Review it before applying the proposed title.";

export function registerGitLabDeliveryTools(
	api: ServerExtensionAPI,
	integration: GitLabIntegration,
	projects: ProcessProjectRepoLike,
) {
	const assertPlanBranches = (
		ctx: Pick<IntegrationToolExecutionContext, "project" | "process">,
		head: string,
		base: string,
	) => {
		const project = projects.getByInstanceAndKey(ctx.process.id, ctx.project?.key ?? "");
		const issueIid = (ctx.project?.metadata?.gitlab as { issueIid?: unknown } | undefined)
			?.issueIid;
		if (
			!project ||
			typeof issueIid !== "number" ||
			head !== `leitwerk/plan-${issueIid}` ||
			base !== project.baseBranch
		)
			throw new Error("Plan merge request branches do not match the process issue and repository");
	};
	api.tool<Record<string, unknown>>({
		name: "gitlab_ensure_plan_merge_request",
		description: "Create or reconcile the plan review merge request",
		parameters: projectParameters(
			{
				title: { type: "string" },
				body: { type: "string" },
				head: { type: "string" },
				base: { type: "string" },
			},
			["title", "body", "head", "base"],
		),
		async execute(ctx, args) {
			const binding = resolveGitLabRepositoryBinding(ctx, integration);
			const client = integration.client(binding.profile);
			const head = stringArg(args, "head");
			const base = stringArg(args, "base");
			assertPlanBranches(ctx, head, base);
			const marker = `<!-- leitwerk:gitlab:plan:${ctx.process.id} -->`;
			const find = async () =>
				(await client.listBranchMergeRequests(binding.projectId, head, base, ctx.signal)).find(
					(mr) =>
						mr.source_project_id === binding.projectId &&
						mr.target_project_id === binding.projectId &&
						mr.source_branch === head &&
						mr.target_branch === base &&
						mr.description?.includes(marker),
				);
			return ctx.externalWrites.ensure(
				{
					writeType: "gitlab.ensure_plan_mr",
					dedupKey: `${binding.projectId}:${ctx.process.id}:${head}:${base}`,
				},
				{
					reconcile: async () => (await find()) ?? null,
					execute: async () =>
						client.createMergeRequest(
							binding.projectId,
							{
								title: stringArg(args, "title")
									.replace(/[\r\n\0]/g, " ")
									.trim()
									.slice(0, 255),
								description: `${stringArg(args, "body")}\n\n${marker}`,
								source_branch: head,
								target_branch: base,
							},
							ctx.signal,
						),
					toMetadata: (mr) => ({ iid: mr.iid, url: mr.web_url }),
				},
			);
		},
	});
	for (const [name, description, mode] of [
		["gitlab_get_plan_merge_request", "Read the plan review merge request", "get"],
		["gitlab_list_plan_merge_request_feedback", "Read plan review discussion feedback", "feedback"],
	] as const) {
		api.tool<Record<string, unknown>>({
			name,
			description,
			parameters: projectParameters(
				{ iid: { type: "integer" }, head: { type: "string" }, base: { type: "string" } },
				["iid", "head", "base"],
			),
			async execute(ctx, args) {
				const binding = resolveGitLabRepositoryBinding(ctx, integration);
				const client = integration.client(binding.profile);
				const iid = numberArg(args, "iid");
				assertPlanBranches(ctx, stringArg(args, "head"), stringArg(args, "base"));
				const mr = await client.getMergeRequest(binding.projectId, iid, ctx.signal);
				if (
					mr.source_project_id !== binding.projectId ||
					mr.target_project_id !== binding.projectId ||
					mr.source_branch !== stringArg(args, "head") ||
					mr.target_branch !== stringArg(args, "base")
				)
					throw new Error("Plan merge request does not match the bound project and branches");
				return mode === "get"
					? mr
					: client.listMergeRequestFeedback(binding.projectId, iid, ctx.signal);
			},
		});
	}
	api.tool<Record<string, unknown>>({
		name: "gitlab_reply_plan_feedback",
		description: "Post a retry-safe reply to plan review feedback",
		parameters: projectParameters(
			{
				iid: { type: "integer" },
				head: { type: "string" },
				base: { type: "string" },
				discussionId: { type: "string" },
				body: { type: "string" },
				writeKey: { type: "string" },
			},
			["iid", "head", "base", "discussionId", "body", "writeKey"],
		),
		async execute(ctx, args) {
			const binding = resolveGitLabRepositoryBinding(ctx, integration);
			const client = integration.client(binding.profile);
			const iid = numberArg(args, "iid");
			assertPlanBranches(ctx, stringArg(args, "head"), stringArg(args, "base"));
			const mr = await client.getMergeRequest(binding.projectId, iid, ctx.signal);
			if (
				mr.source_project_id !== binding.projectId ||
				mr.target_project_id !== binding.projectId ||
				mr.source_branch !== stringArg(args, "head") ||
				mr.target_branch !== stringArg(args, "base")
			)
				throw new Error("Plan merge request does not match the bound project and branches");
			return ensureGitLabComment({
				client,
				writes: ctx.externalWrites,
				instanceId: ctx.process.id,
				projectId: binding.projectId,
				iid,
				discussionId: stringArg(args, "discussionId"),
				body: stringArg(args, "body"),
				writeKey: stringArg(args, "writeKey"),
				signal: ctx.signal,
			});
		},
	});
	api.tool<Record<string, unknown>>({
		name: "gitlab_ensure_merge_request",
		description: "Create or reconcile and pin the process merge request",
		parameters: projectParameters({ title: { type: "string" }, body: { type: "string" } }, [
			"title",
			"body",
		]),
		async execute(ctx, args) {
			const binding = resolveGitLabRepositoryBinding(ctx, integration);
			const client = integration.client(binding.profile);
			const project = projects.getByInstanceAndKey(ctx.process.id, ctx.project?.key ?? "");
			if (!project?.workBranch || project.workBranch === project.baseBranch)
				throw new Error("A process feature branch is required");
			const workBranch = project.workBranch;
			const identity = {
				writeType: "gitlab.ensure_mr",
				dedupKey: `${binding.projectId}:${project.key}:${workBranch}:${project.baseBranch}`,
			};
			const marker = `<!-- leitwerk:gitlab:merge-request:${ctx.process.id}:${project.key} -->`;
			const find = async () =>
				(
					await client.listBranchMergeRequests(
						binding.projectId,
						workBranch,
						project.baseBranch,
						ctx.signal,
					)
				).find(
					(mr) =>
						mr.source_project_id === binding.projectId &&
						mr.target_project_id === binding.projectId &&
						mr.source_branch === project.workBranch &&
						mr.target_branch === project.baseBranch &&
						mr.description?.includes(marker),
				);
			const request = await ctx.externalWrites.ensure(identity, {
				reconcile: async () => (await find()) ?? null,
				execute: async () => {
					const subject = stringArg(args, "title");
					const title = Array.from(subject.replace(/[\r\n\0]/g, " ").trim())
						.slice(0, 255)
						.join("")
						.trimEnd();
					const body = await mergeRequestBody(
						client,
						binding.projectId,
						stringArg(args, "body"),
						ctx,
					);
					return client.createMergeRequest(
						binding.projectId,
						{
							title,
							description: `${body}\n\n${marker}`,
							source_branch: workBranch,
							target_branch: project.baseBranch,
						},
						ctx.signal,
					);
				},
				toMetadata: (mr) => ({ iid: mr.iid, url: mr.web_url }),
			});
			const latest = projects.getByInstanceAndKey(ctx.process.id, project.key);
			if (
				!latest ||
				latest.workBranch !== project.workBranch ||
				latest.baseBranch !== project.baseBranch
			)
				throw new Error("Process repository binding changed during publication");
			const metadata = latest.metadata ?? {};
			const previous = metadata.gitlab as { iid?: number };
			if (previous.iid && previous.iid !== request.iid)
				throw new Error("Process is already bound to another merge request");
			projects.update(latest.id, {
				metadata: { ...metadata, gitlab: { ...previous, ...binding, iid: request.iid } },
				externalId: String(request.iid),
				externalUrl: request.web_url,
			});
			return request;
		},
	});
	api.tool<Record<string, unknown>>({
		name: "gitlab_update_bound_merge_request_title",
		modelVisible: false,
		description: "Apply and verify an explicitly requested title change on the bound merge request",
		parameters: projectParameters(
			{
				title: { type: "string" },
				expectedTitle: { type: "string" },
				headSha: { type: "string" },
				feedbackNoteId: { type: "integer" },
			},
			["title", "expectedTitle", "headSha"],
		),
		async execute(ctx, args) {
			const binding = resolveGitLabBinding(ctx, integration);
			const client = integration.client(binding.profile);
			const { projectId, iid } = binding;
			const title = stringArg(args, "title");
			const expectedTitle = stringArg(args, "expectedTitle");
			const headSha = stringArg(args, "headSha");
			const noteId = args.feedbackNoteId === undefined ? null : numberArg(args, "feedbackNoteId");
			const dedupKey = createHash("sha256")
				.update(
					JSON.stringify([
						client.baseUrl,
						projectId,
						iid,
						ctx.process.id,
						noteId ?? ctx.idempotencyKey,
						title,
					]),
				)
				.digest("hex");
			if (!isValidMergeRequestTitle(title))
				throw new Error("Expected a single-line GitLab title of at most 255 characters");
			const read = async () => {
				const mr = await client.getMergeRequest(projectId, iid, ctx.signal);
				assertGitLabBranchBinding(mr, projectId, ctx.project);
				if (mr.state !== "opened" || mr.sha !== headSha)
					throw new Error(
						"Bound merge request or source revision changed before title verification",
					);
				return mr;
			};
			try {
				await ctx.externalWrites.ensure(
					{ writeType: "gitlab.update_mr_title", dedupKey },
					{
						reconcile: async (phase) => {
							const current = await read();
							if (current.title === title) return current;
							if (phase === "already_recorded") throw new TitleUpdateSkipped(TITLE_CONFLICT);
							return null;
						},
						execute: async () => {
							const current = await read();
							if (current.title === title) return current;
							if (current.title !== expectedTitle) throw new TitleUpdateSkipped(TITLE_CONFLICT);
							const lock = current.lock_version;
							if (
								!client.updateMergeRequestTitle ||
								typeof lock !== "number" ||
								!Number.isSafeInteger(lock) ||
								lock < 0
							)
								throw new TitleUpdateSkipped(
									"This GitLab installation lacks versioned title updates. Review and apply the proposed title manually.",
								);
							await client.updateMergeRequestTitle(projectId, iid, title, lock, ctx.signal);
							const updated = await read();
							if (updated.title !== title) throw new TitleUpdateSkipped(TITLE_CONFLICT);
							return updated;
						},
						toMetadata: (updated) => ({ iid: updated.iid, title: updated.title }),
					},
				);
				return { skippedReason: null } satisfies MergeRequestTitleUpdate;
			} catch (error) {
				if (error instanceof GitLabError && error.status === 409)
					return { skippedReason: TITLE_CONFLICT } satisfies MergeRequestTitleUpdate;
				if (error instanceof TitleUpdateSkipped)
					return { skippedReason: error.message } satisfies MergeRequestTitleUpdate;
				throw error;
			}
		},
	});
	api.tool({
		name: "gitlab_list_merge_request_feedback",
		description: "Read human discussion feedback on the bound merge request",
		parameters: projectParameters(),
		async execute(ctx) {
			const b = resolveGitLabBinding(ctx, integration);
			return integration.client(b.profile).listMergeRequestFeedback(b.projectId, b.iid, ctx.signal);
		},
	});
	api.tool<Record<string, unknown>>({
		name: "gitlab_acknowledge_feedback",
		description: "Reconcile the bot's seen reaction on bound merge request feedback",
		parameters: projectParameters({ noteId: { type: "integer" } }, ["noteId"]),
		async execute(ctx, args) {
			const b = resolveGitLabBinding(ctx, integration);
			const client = integration.client(b.profile);
			const noteId = numberArg(args, "noteId");
			if (
				!(await client.listMergeRequestFeedback(b.projectId, b.iid, ctx.signal)).some(
					(n) => n.id === noteId,
				)
			)
				throw new Error("Note is not actionable feedback on the bound merge request");
			await ensureGitLabSeenReaction({
				client,
				writes: ctx.externalWrites,
				instanceId: ctx.process.id,
				projectId: b.projectId,
				iid: b.iid,
				noteId,
				signal: ctx.signal,
			});
			return { ok: true };
		},
	});
	for (const name of [
		"gitlab_get_issue",
		"gitlab_add_issue_comment",
		"gitlab_finalize_source_issue",
	] as const) {
		api.tool<Record<string, unknown>>({
			name,
			description: "Read or reconcile the process source issue",
			parameters: projectParameters(
				{
					issueNumber: { type: "integer" },
					body: { type: "string" },
					writeKey: { type: "string" },
					merged: { type: "boolean" },
					triggerLabel: { type: "string" },
					planLabel: { type: "string" },
					doneLabel: { type: "string" },
				},
				["issueNumber"],
			),
			async execute(ctx, args) {
				const b = resolveGitLabRepositoryBinding(ctx, integration);
				const client = integration.client(b.profile);
				const iid = numberArg(args, "issueNumber");
				const bound = (ctx.project?.metadata?.gitlab as { issueIid?: number })?.issueIid;
				if (bound !== iid) throw new Error("Issue does not match the process source issue");
				if (name === "gitlab_get_issue") return client.getIssue(b.projectId, iid, ctx.signal);
				const key = stringArg(args, "writeKey");
				const digest = createHash("sha256")
					.update(JSON.stringify([client.baseUrl, b.projectId, iid, ctx.process.id, key]))
					.digest("hex");
				if (name === "gitlab_add_issue_comment") {
					const marker = `<!-- leitwerk:gitlab:issue:${digest} -->`;
					const note = await ctx.externalWrites.ensure(
						{ writeType: name, dedupKey: digest },
						{
							reconcile: async () =>
								(await client.listIssueNotes(b.projectId, iid, ctx.signal)).find((n) =>
									n.body.includes(marker),
								) ?? null,
							execute: () =>
								client.addIssueNote(
									b.projectId,
									iid,
									`${stringArg(args, "body")}\n\n${marker}`,
									ctx.signal,
								),
							toMetadata: (note) => ({ noteId: note.id }),
						},
					);
					return { noteId: note.id };
				}
				const merged = args.merged === true;
				const trigger = stringArg(args, "triggerLabel");
				const done = stringArg(args, "doneLabel");
				const plan = typeof args.planLabel === "string" ? args.planLabel : undefined;
				if (merged) {
					await ctx.externalWrites.ensure(
						{
							writeType: "gitlab.ensure_label",
							dedupKey: JSON.stringify([client.baseUrl, b.projectId, done]),
						},
						{
							reconcile: async () =>
								(await client.listLabels(b.projectId, ctx.signal)).find((l) => l.name === done) ??
								null,
							execute: () => client.createLabel(b.projectId, done, ctx.signal),
							toMetadata: (label) => ({ name: label.name }),
						},
					);
				}
				await ctx.externalWrites.ensure(
					{ writeType: name, dedupKey: digest },
					{
						reconcile: async () => {
							const fresh = await client.getIssue(b.projectId, iid, ctx.signal);
							return !fresh.labels.includes(trigger) &&
								(!plan || !fresh.labels.includes(plan)) &&
								(!merged || (fresh.state === "closed" && fresh.labels.includes(done)))
								? fresh
								: null;
						},
						execute: async () => {
							const issue = await client.getIssue(b.projectId, iid, ctx.signal);
							const labels = [
								...new Set([
									...issue.labels.filter((l) => l !== trigger && l !== plan),
									...(merged ? [done] : []),
								]),
							];
							return client.updateIssue(
								b.projectId,
								iid,
								{ labels: labels.join(","), ...(merged ? { state_event: "close" as const } : {}) },
								ctx.signal,
							);
						},
						toMetadata: () => ({ issueIid: iid, merged }),
					},
				);
				return { issueIid: iid, merged };
			},
		});
	}
}
