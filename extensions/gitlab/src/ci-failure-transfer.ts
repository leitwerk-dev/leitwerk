import { randomUUID } from "node:crypto";
import {
	type IntegrationToolExecutionContext,
	numberArg,
	projectParameters,
	type ServerExtensionAPI,
	stringArg,
} from "@leitwerk-dev/process-sdk";
import type { GitLabIntegration } from "./capability.js";
import { observeMergeRequest } from "./client.js";
import { resolveGitLabBinding } from "./tools.js";

/** @internal */
export const CI_FAILURE_TOOL = "gitlab_prepare_ci_failure";
/** @internal */
export const CI_FAILURE_SUPERSEDED_MESSAGE =
	"GitLab CI failure is no longer current for the bound merge request";
const CHUNK_BYTES = 64 * 1024;
const IDLE_TIMEOUT_MS = 60_000;

/** @internal */
export type CiFailureSupersededReason =
	| "mr_not_open"
	| "head_changed"
	| "pipeline_changed"
	| "pipeline_not_failed";

/** @internal */
export interface CiFailureSupersededResult {
	/** @internal */ status: "superseded";
	/** @internal */ reason: CiFailureSupersededReason;
	/** @internal */ expected: {
		/** @internal */ headSha: string;
		/** @internal */ pipelineId: number;
	};
	/** @internal */ actual: {
		/** @internal */ mrState: string;
		/** @internal */ headSha: string;
		/** @internal */ pipelineId: number | null;
		/** @internal */ pipelineStatus: string | null;
	};
}

type TraceChunk = { done: true } | { done: false; base64: string };

async function* readChunks(reader: ReadableStreamDefaultReader<Uint8Array>) {
	while (true) {
		const chunk = await reader.read();
		if (chunk.done) return;
		for (let offset = 0; offset < chunk.value.length; offset += CHUNK_BYTES)
			yield chunk.value.subarray(offset, offset + CHUNK_BYTES);
	}
}

/** @internal */
export function registerCiFailureTransfer(api: ServerExtensionAPI, integration: GitLabIntegration) {
	const transfers = new Map<
		string,
		{
			scope: string;
			controller: AbortController;
			reader: ReadableStreamDefaultReader<Uint8Array>;
			chunks: ReturnType<typeof readChunks>;
			idle: ReturnType<typeof setTimeout>;
			reading: boolean;
			position: number;
			last?: { offset: number; chunk: TraceChunk };
		}
	>();
	function close(handle: string) {
		const transfer = transfers.get(handle);
		if (!transfer) return;
		transfers.delete(handle);
		clearTimeout(transfer.idle);
		transfer.controller.abort();
		void transfer.reader.cancel().catch(() => undefined);
	}
	function idleTimer(handle: string) {
		return setTimeout(() => close(handle), IDLE_TIMEOUT_MS).unref();
	}
	function scopeFor(ctx: IntegrationToolExecutionContext) {
		return JSON.stringify([ctx.process.id, ctx.turn.id, ctx.project?.key]);
	}

	api.tool<Record<string, unknown>>({
		name: CI_FAILURE_TOOL,
		modelVisible: false,
		description: "Transfer current GitLab CI failure evidence during turn preparation",
		parameters: projectParameters(
			{
				operation: { type: "string", enum: ["list", "open", "read", "close"] },
				pipelineId: { type: "integer" },
				headSha: { type: "string" },
				jobId: { type: "integer" },
				handle: { type: "string" },
				offset: { type: "integer", minimum: 0 },
			},
			["operation"],
		),
		async execute(ctx, args) {
			const operation = stringArg(args, "operation");
			const binding = resolveGitLabBinding(ctx, integration);
			const scope = scopeFor(ctx);
			if (operation === "read" || operation === "close") {
				const handle = stringArg(args, "handle");
				const transfer = transfers.get(handle);
				if (!transfer && operation === "close") return {};
				if (!transfer || transfer.scope !== scope || transfer.reading)
					throw new Error("GitLab CI trace transfer is unavailable for this turn");
				if (operation === "close") {
					close(handle);
					return {};
				}
				ctx.signal.throwIfAborted();
				const offset = args.offset;
				// Worker IPC can replay the last request after the server advanced the reader.
				if (transfer.last && transfer.last.offset === offset) {
					transfer.idle.refresh();
					return transfer.last.chunk;
				}
				if (offset !== transfer.position)
					throw new Error("GitLab CI trace read is out of sequence");
				const abort = () => close(handle);
				try {
					transfer.reading = true;
					transfer.idle.refresh();
					ctx.signal.addEventListener("abort", abort, { once: true });
					const item = await transfer.chunks.next();
					ctx.signal.throwIfAborted();
					if (transfers.get(handle) !== transfer) throw new Error("Trace transfer expired");
					const chunk: TraceChunk = item.done
						? { done: true }
						: { done: false, base64: Buffer.from(item.value).toString("base64") };
					if (!item.done) transfer.position += item.value.length;
					transfer.last = { offset, chunk };
					transfer.idle.refresh();
					return chunk;
				} catch {
					close(handle);
					throw new Error("GitLab CI trace ended before the transfer completed");
				} finally {
					transfer.reading = false;
					ctx.signal.removeEventListener("abort", abort);
				}
			}

			if (operation !== "list" && operation !== "open")
				throw new Error("Invalid GitLab CI trace operation");
			const client = integration.client(binding.profile);
			const { mr, pipeline } = await observeMergeRequest(
				client,
				binding.projectId,
				binding.iid,
				ctx.signal,
			);
			const expectedHeadSha = stringArg(args, "headSha");
			const expectedPipelineId = numberArg(args, "pipelineId");
			const supersededReason: CiFailureSupersededReason | null =
				mr.state !== "opened"
					? "mr_not_open"
					: mr.sha !== expectedHeadSha
						? "head_changed"
						: pipeline?.id !== expectedPipelineId
							? "pipeline_changed"
							: pipeline.status !== "failed"
								? "pipeline_not_failed"
								: null;
			if (supersededReason) {
				const superseded: CiFailureSupersededResult = {
					status: "superseded",
					reason: supersededReason,
					expected: { headSha: expectedHeadSha, pipelineId: expectedPipelineId },
					actual: {
						mrState: mr.state,
						headSha: mr.sha,
						pipelineId: pipeline?.id ?? null,
						pipelineStatus: pipeline?.status ?? null,
					},
				};
				return superseded;
			}
			if (!pipeline)
				throw new Error("GitLab CI failure is no longer current for the bound merge request");
			const jobs = (await client.listFailedJobs(pipeline.project_id, pipeline.id, ctx.signal))
				.filter((job) => job.status === "failed")
				.map(({ id, name, status, web_url, failure_reason }) => ({
					id,
					name,
					status,
					web_url,
					failure_reason,
				}));
			if (operation === "list")
				return {
					status: "ready" as const,
					pipelineId: pipeline.id,
					pipelineUrl: pipeline.web_url,
					pipelineSha: pipeline.sha,
					headSha: mr.sha,
					jobs,
				};

			const jobId = numberArg(args, "jobId");
			const job = jobs.find((job) => job.id === jobId);
			if (!job) throw new Error("Job is not a failed job of the bound GitLab pipeline");
			if (!client.openJobTrace) throw new Error("Complete GitLab CI trace reads are unavailable");
			const controller = new AbortController();
			const signal = AbortSignal.any([ctx.signal, controller.signal]);
			const body = await client.openJobTrace(pipeline.project_id, job.id, signal);
			if (signal.aborted) {
				await body.cancel().catch(() => undefined);
				signal.throwIfAborted();
			}
			const handle = randomUUID();
			const reader = body.getReader();
			transfers.set(handle, {
				scope,
				controller,
				reader,
				chunks: readChunks(reader),
				idle: idleTimer(handle),
				reading: false,
				position: 0,
			});
			return { status: "ready" as const, handle };
		},
	});
}
