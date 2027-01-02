import type {
	ProcessesListResponseBody,
	ProcessListItem,
	ProcessSidebarBucket,
	ProcessSidebarSummaryResponseBody,
	ProcessSidebarType,
} from "@leitwerk-dev/protocol/http-contracts";
import type { FastifyInstance, FastifyReply } from "fastify";
import { buildFutureExecutionSummaries } from "../future-execution-presenter.js";
import { ProcessInspectionReader } from "../process-inspection-reader.js";
import { getProcessDisplayName } from "../process-operator-attention.js";
import {
	buildProcessBrowse,
	buildProcessesOverview,
	type ProcessBrowseQuery,
} from "../process-overview-presenter.js";
import { ProcessUiSnapshotAssembler } from "../process-ui-snapshot-presenter.js";
import { ProcessDiagnosticsAssembler } from "./process-diagnostics-assembler.js";
import { sendEngineFailure } from "./process-engine-http.js";
import { ProcessPrimaryPathAssembler } from "./process-primary-path-assembler.js";
import { type RouteDeps, resolveActor } from "./process-route-helpers.js";

function integer(value: string | undefined, fallback: number): number {
	if (typeof value !== "string" || !value.trim()) return fallback;
	const parsed = Number(value);
	return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

export function registerProcessDetailRoutes(app: FastifyInstance, deps: RouteDeps) {
	const diagnosticsAssembler = new ProcessDiagnosticsAssembler(deps);
	const primaryPathAssembler = new ProcessPrimaryPathAssembler(deps);
	const uiSnapshotAssembler = new ProcessUiSnapshotAssembler(deps);
	const inspection = new ProcessInspectionReader(deps);
	app.get<{ Params: { instanceId: string } }>(
		"/api/processes/:instanceId/context-map",
		async (req, reply) =>
			inspection.contextMap(req.params.instanceId) ??
			reply.code(404).send({ error: "Process not found" }),
	);
	app.get<{ Params: { instanceId: string }; Querystring: { beforeTurnRecordId?: string } }>(
		"/api/processes/:instanceId/history",
		async (req, reply) => {
			const before = req.query.beforeTurnRecordId;
			if (typeof before !== "string" || !before)
				return reply.code(400).send({ error: "A history cursor is required" });
			return (
				uiSnapshotAssembler.history(req.params.instanceId, before) ??
				reply.code(404).send({ error: "History cursor not found in this process" })
			);
		},
	);
	app.get<{
		Params: { instanceId: string; turnRecordId: string };
		Querystring: { section?: string; entryId?: string; itemId?: string; boundaryFor?: string };
	}>("/api/processes/:instanceId/turn-records/:turnRecordId/inspection", async (req, reply) => {
		const { instanceId, turnRecordId } = req.params;
		const section = req.query.section ?? "summary";
		if (!["summary", "trace", "context", "configuration"].includes(section))
			return reply.code(400).send({ error: "Unknown inspection section" });
		const startedAt = performance.now();
		const body =
			section === "trace"
				? await inspection.trace(instanceId, turnRecordId, req.query)
				: section === "context"
					? await inspection.context(instanceId, turnRecordId)
					: section === "configuration"
						? inspection.configuration(instanceId, turnRecordId)
						: inspection.summary(instanceId, turnRecordId);
		reply.header(
			"Server-Timing",
			`inspection-${section};dur=${(performance.now() - startedAt).toFixed(1)}`,
		);
		return body ?? reply.code(404).send({ error: "Execution not found in this process" });
	});

	app.get("/api/processes", async () => {
		const instances = deps.processes.listAll();
		const processes: ProcessListItem[] = instances.map((process) => ({
			process,
			projects: deps.projects.listByInstance(process.id),
			workerLease: deps.leases.getByInstance(process.id),
			processDisplayName: getProcessDisplayName(deps, process.processId),
		}));
		const futureExecutions = buildFutureExecutionSummaries(deps, deps.futureExecutions.listAll());
		const body = { processes, futureExecutions } satisfies ProcessesListResponseBody;
		return body;
	});

	app.delete<{ Params: { instanceId: string } }>(
		"/api/processes/:instanceId",
		async (req, reply) => {
			const result = await deps.processDeletion.deleteProcess(
				req.params.instanceId,
				resolveActor(req),
			);
			if (result.ok) return reply.code(204).send();
			if (result.kind === "not_found") {
				return reply.code(404).send({ error: "Process not found" });
			}
			if (result.kind === "abort_failed") {
				return sendEngineFailure(reply, result.failure, "abort");
			}
			return reply.code(500).send({ error: result.message });
		},
	);

	app.get("/api/processes/overview", async (_req, reply) => {
		const startedAt = performance.now();
		const body = buildProcessesOverview(deps);
		reply.header("Server-Timing", `overview;dur=${(performance.now() - startedAt).toFixed(1)}`);
		return body;
	});

	app.get("/api/processes/sidebar", async (): Promise<ProcessSidebarSummaryResponseBody> => {
		const types = new Map<string, ProcessSidebarType>();
		for (const { processId, bucket, value } of deps.futureExecutions.countSidebarByType()) {
			let type = types.get(processId);
			if (!type) {
				type = {
					processId,
					displayName: getProcessDisplayName(deps, processId)?.trim() || processId,
					counts: { error: 0, waiting: 0, running: 0, future: 0 },
				};
				types.set(processId, type);
			}
			type.counts[bucket] = value;
		}
		return { types: [...types.values()] };
	});

	app.get<{
		Params: { processId: string };
		Querystring: { limit?: string; offset?: string; query?: string; bucket?: ProcessSidebarBucket };
	}>("/api/processes/sidebar/:processId", async (req, reply) => {
		const { bucket, query } = req.query;
		if (bucket !== undefined && !["error", "waiting", "running", "future"].includes(bucket)) {
			return reply.code(400).send({ error: "Unknown sidebar status" });
		}
		return deps.futureExecutions.listSidebarInstances({
			processId: req.params.processId,
			bucket,
			query: typeof query === "string" ? query.slice(0, 200) : undefined,
			limit: Math.min(100, Math.max(1, integer(req.query.limit, 40))),
			offset: integer(req.query.offset, 0),
			launcherTitles: Object.fromEntries(
				deps.launcherService
					.listUiLaunchers({ readiness: false })
					.map(({ id, label, card }) => [id, card.title ?? label]),
			),
		});
	});

	app.get<{
		Querystring: {
			limit?: string;
			offset?: string;
			query?: string;
			processType?: string;
			status?: ProcessBrowseQuery["status"];
			sortKey?: ProcessBrowseQuery["sortKey"];
			sortDirection?: ProcessBrowseQuery["sortDirection"];
		};
	}>("/api/processes/browse", async (req, reply) => {
		const startedAt = performance.now();
		const numeric = (value: string | undefined): number | undefined => {
			if (value === undefined || value.trim() === "") return undefined;
			const parsed = Number(value);
			return Number.isSafeInteger(parsed) ? parsed : undefined;
		};
		const body = buildProcessBrowse(deps, {
			limit: numeric(req.query.limit),
			offset: numeric(req.query.offset),
			query: req.query.query,
			processType: req.query.processType,
			status: req.query.status,
			sortKey: req.query.sortKey,
			sortDirection: req.query.sortDirection,
		});
		reply.header("Server-Timing", `browse;dur=${(performance.now() - startedAt).toFixed(1)}`);
		return body;
	});

	const sendDiagnostics = async (instanceId: string, reply: FastifyReply) => {
		const diagnostics = await diagnosticsAssembler.assembleDetail(instanceId);
		return diagnostics ?? reply.code(404).send({ error: "Process not found" });
	};
	for (const url of ["/api/processes/:instanceId", "/api/processes/:instanceId/diagnostics"]) {
		app.get<{ Params: { instanceId: string } }>(url, (req, reply) =>
			sendDiagnostics(req.params.instanceId, reply),
		);
	}

	app.get<{ Params: { instanceId: string }; Querystring: { beforeTurnRecordId?: string } }>(
		"/api/processes/:instanceId/ui-snapshot",
		async (req, reply) => {
			const startedAt = performance.now();
			const snapshot = await uiSnapshotAssembler.assemble(
				req.params.instanceId,
				req.query.beforeTurnRecordId,
			);
			reply.header(
				"Server-Timing",
				`ui-snapshot;dur=${(performance.now() - startedAt).toFixed(1)}`,
			);
			if (!snapshot) {
				return reply.code(404).send({ error: "Process not found" });
			}
			return snapshot;
		},
	);

	app.get<{
		Params: { instanceId: string; turnRecordId: string };
		Querystring: { sessionSignature?: string };
	}>("/api/processes/:instanceId/turn-records/:turnRecordId/reasoning", async (req, reply) => {
		const startedAt = performance.now();
		const detail = await inspection.reasoning(req.params.instanceId, req.params.turnRecordId);
		reply.header("Server-Timing", `reasoning;dur=${(performance.now() - startedAt).toFixed(1)}`);
		if (!detail) {
			return reply.code(404).send({ error: "Reasoning details not found" });
		}
		if (
			req.query.sessionSignature !== undefined &&
			req.query.sessionSignature !== (detail.sessionSignature ?? "")
		) {
			return reply.code(409).send({ error: "Process session changed" });
		}
		return detail;
	});

	app.get<{ Params: { instanceId: string } }>(
		"/api/processes/:instanceId/primary-path",
		async (req, reply) => {
			const snapshot = await primaryPathAssembler.assemble(req.params.instanceId);
			if (!snapshot) {
				return reply.code(404).send({ error: "Process not found" });
			}
			return snapshot;
		},
	);

	app.get<{ Params: { instanceId: string } }>(
		"/api/processes/:instanceId/retry-config",
		async (req, reply) => {
			const retryConfig = await diagnosticsAssembler.assembleRetryConfig(req.params.instanceId);
			if (!retryConfig) {
				const process = deps.processes.getById(req.params.instanceId);
				return reply.code(404).send({
					error: process ? "No launcher found for this process type" : "Process not found",
				});
			}
			return retryConfig;
		},
	);
}
