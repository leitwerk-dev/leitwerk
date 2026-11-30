import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IntegrationToolExecutionContext } from "@leitwerk-dev/process-sdk";
import { createToolCollector } from "@leitwerk-dev/test-support";
import { expect, it, onTestFinished } from "vitest";
import { prepareGitLabCiFailure } from "./ci-failure-preparation.js";
import { CI_FAILURE_TOOL, registerCiFailureTransfer } from "./ci-failure-transfer.js";
import { GitLabClient } from "./client.js";

const headSha = "a".repeat(40);
const pipeline = {
	id: 42,
	project_id: 7,
	sha: "b".repeat(40),
	ref: "refs/merge-requests/6/merge",
	status: "failed",
	web_url: "https://gitlab.test/pipelines/42",
};

async function fixture() {
	const workspaceRoot = await mkdtemp(join(tmpdir(), "ci-evidence-"));
	onTestFinished(() => rm(workspaceRoot, { recursive: true, force: true }));
	const traces = new Map<number, () => Response>();
	const client = new GitLabClient(
		{ baseUrl: "https://gitlab.test", token: "token" },
		{
			fetch: async (url) => {
				const path = new URL(String(url)).pathname;
				if (path.endsWith("/merge_requests/6"))
					return Response.json({
						state: "opened",
						sha: headSha,
						target_project_id: 7,
						target_branch: "main",
					});
				if (path.endsWith("/branches/main")) return Response.json({ commit: { id: "main" } });
				if (path.endsWith("/merge_requests/6/pipelines")) return Response.json([pipeline]);
				if (path.endsWith(`/commits/${pipeline.sha}`))
					return Response.json({ parent_ids: [headSha] });
				if (path.endsWith("/pipelines/42")) return Response.json(pipeline);
				if (path.endsWith("/pipelines/42/jobs"))
					return Response.json(
						[...traces.keys()].map((id) => ({ id, name: "test", status: "failed" })),
					);
				const id = Number(path.match(/\/jobs\/(\d+)\/trace$/)?.[1]);
				if (traces.has(id)) return traces.get(id)?.() as Response;
				return new Response(null, { status: 404 });
			},
		},
	);
	const { api, tools } = createToolCollector();
	registerCiFailureTransfer(api, { profiles: () => ["test"], client: () => client });
	const tool = tools.get(CI_FAILURE_TOOL);
	if (!tool) throw new Error("Missing fixture tool");
	const ctx = {
		project: {
			instanceId: "process",
			key: "repo",
			metadata: { gitlab: { profile: "test", projectId: 7, iid: 6 } },
		},
		process: { id: "process" },
		turn: { id: "turn" },
		signal: new AbortController().signal,
	} as IntegrationToolExecutionContext;
	const call = (operation: string, args: Record<string, unknown>, context = ctx) =>
		tool.execute(context, { operation, headSha, pipelineId: 42, ...args });
	return {
		traces,
		tool,
		ctx,
		call,
		dir: join(workspaceRoot, "ci-failure", "project-repo", "42"),
		prepare: () =>
			prepareGitLabCiFailure(
				{
					workspaceRoot,
					callIntegrationTool: (name, args) => {
						expect(name).toBe(CI_FAILURE_TOOL);
						expect(args.projectKey).toBe("repo");
						return tool.execute(ctx, args);
					},
				},
				{ headSha, pipeline: { number: 42, status: "failed" } },
				"repo",
			),
	};
}

it("retains complete raw traces past the former limit and refreshes the manifest on retry", async () => {
	const f = await fixture();
	const trace = Buffer.concat([Buffer.alloc(500_000, 0x80), Buffer.from("\nFinal failure\n")]);
	f.traces.set(50, () => new Response(new Uint8Array(trace)));
	f.traces.set(51, () => new Response("other failure"));
	expect(f.tool.modelVisible).toBe(false);
	const prepared = await f.prepare();
	expect(prepared).toEqual({ status: "ready", manifest: join(f.dir, "manifest.json") });
	if (prepared.status !== "ready") throw new Error("Expected ready preparation");
	const manifest = prepared.manifest;
	expect(await readFile(join(f.dir, "job-50.log"))).toEqual(trace);
	expect(await readFile(join(f.dir, "job-51.log"), "utf8")).toBe("other failure");
	expect(JSON.parse(await readFile(manifest, "utf8"))).toMatchObject({
		headSha,
		pipelineSha: pipeline.sha,
		jobs: [{ id: 50, trace: "job-50.log", sizeBytes: trace.length }, { id: 51 }],
	});

	f.traces.delete(50);
	f.traces.set(52, () => new Response("retry failure"));
	expect(await f.prepare()).toEqual({ status: "ready", manifest });
	expect(
		JSON.parse(await readFile(manifest, "utf8")).jobs.map((job: { id: number }) => job.id),
	).toEqual([51, 52]);
	expect(await readFile(join(f.dir, "job-50.log"))).toEqual(trace);
});

it("does not publish a partial trace or a manifest after a download fails mid-stream", async () => {
	const f = await fixture();
	f.traces.set(50, () => {
		let started = false;
		return new Response(
			new ReadableStream<Uint8Array>(
				{
					pull(controller) {
						if (started) throw new Error("Connection cut");
						started = true;
						controller.enqueue(new Uint8Array(64_000));
					},
				},
				{ highWaterMark: 0 },
			),
		);
	});
	await expect(f.prepare()).rejects.toThrow(
		"Could not retain the complete GitLab trace for job 50",
	);
	expect(await readdir(f.dir)).toEqual([]);
});

it("replays a chunk without skipping bytes and binds the stream to the owning turn", async () => {
	const f = await fixture();
	f.traces.set(50, () => new Response("failure"));
	await expect(f.call("open", { headSha: "stale", jobId: 50 })).resolves.toMatchObject({
		status: "superseded",
		reason: "head_changed",
		expected: { headSha: "stale", pipelineId: 42 },
		actual: { mrState: "opened", headSha, pipelineId: 42, pipelineStatus: "failed" },
	});
	await expect(f.call("open", { jobId: 51 })).rejects.toThrow("not a failed job");
	const opened = (await f.call("open", { jobId: 50 })) as { status: "ready"; handle: string };
	expect(opened.status).toBe("ready");
	const { handle } = opened;
	await expect(
		f.call(
			"read",
			{ handle, offset: 0 },
			{
				...f.ctx,
				turn: { ...f.ctx.turn, id: "another turn" },
			},
		),
	).rejects.toThrow("unavailable for this turn");
	const chunk = { done: false, base64: Buffer.from("failure").toString("base64") };
	await expect(f.call("read", { handle, offset: 0 })).resolves.toEqual(chunk);
	await expect(f.call("read", { handle, offset: 0 })).resolves.toEqual(chunk);
	await expect(f.call("read", { handle, offset: 7 })).resolves.toEqual({ done: true });
	await expect(f.call("read", { handle, offset: 7 })).resolves.toEqual({ done: true });
	await f.call("close", { handle });
});

it.each([
	"initial_list",
	"during_open",
	"final_recheck",
] as const)("returns typed superseded without writing a manifest when pipeline turns green at %s", async (stage) => {
	const workspaceRoot = await mkdtemp(join(tmpdir(), "ci-superseded-"));
	onTestFinished(() => rm(workspaceRoot, { recursive: true, force: true }));
	let observeCalls = 0;
	const greenAt = stage === "initial_list" ? 1 : stage === "during_open" ? 2 : 3;
	const client = new GitLabClient(
		{ baseUrl: "https://gitlab.test", token: "token" },
		{
			fetch: async (url) => {
				const path = new URL(String(url)).pathname;
				if (path.endsWith("/merge_requests/6")) {
					observeCalls += 1;
					return Response.json({
						state: "opened",
						sha: headSha,
						target_project_id: 7,
						target_branch: "main",
					});
				}
				if (path.endsWith("/branches/main")) return Response.json({ commit: { id: "main" } });
				const currentPipeline =
					observeCalls >= greenAt ? { ...pipeline, status: "success" } : pipeline;
				if (path.endsWith("/merge_requests/6/pipelines")) return Response.json([currentPipeline]);
				if (path.endsWith(`/commits/${pipeline.sha}`))
					return Response.json({ parent_ids: [headSha] });
				if (path.endsWith("/pipelines/42")) return Response.json(currentPipeline);
				if (path.endsWith("/pipelines/42/jobs"))
					return Response.json([{ id: 50, name: "test", status: "failed" }]);
				if (path.endsWith("/jobs/50/trace")) return new Response("failure trace");
				return new Response(null, { status: 404 });
			},
		},
	);
	const { api, tools } = createToolCollector();
	registerCiFailureTransfer(api, { profiles: () => ["test"], client: () => client });
	const tool = tools.get(CI_FAILURE_TOOL);
	if (!tool) throw new Error("Missing fixture tool");
	const ctx = {
		project: {
			instanceId: "process",
			key: "repo",
			metadata: { gitlab: { profile: "test", projectId: 7, iid: 6 } },
		},
		process: { id: "process" },
		turn: { id: "turn" },
		signal: new AbortController().signal,
	} as IntegrationToolExecutionContext;

	const result = await prepareGitLabCiFailure(
		{
			workspaceRoot,
			callIntegrationTool: (_name, args) => tool.execute(ctx, args),
		},
		{ headSha, pipeline: { number: 42, status: "failed" } },
		"repo",
	);
	expect(result).toEqual({
		status: "superseded",
		reason: "pipeline_not_failed",
		expected: { headSha, pipelineId: 42 },
		actual: { mrState: "opened", headSha, pipelineId: 42, pipelineStatus: "success" },
	});
	const dir = join(workspaceRoot, "ci-failure", "project-repo", "42");
	const entries = await readdir(dir).catch(() => []);
	expect(entries).not.toContain("manifest.json");
});
