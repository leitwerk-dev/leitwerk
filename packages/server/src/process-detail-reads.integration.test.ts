import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { SYSTEM_ACTOR } from "@leitwerk-dev/domain";
import { serializeFutureActionPayload } from "@leitwerk-dev/protocol";
import { createTestQuestion } from "@leitwerk-dev/test-support/fixtures";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { closeDatabase } from "./db/database.js";
import {
	createIntegrationToolRequestService,
	IntegrationToolRegistry,
} from "./integration-tool-registry.js";
import { createModelStatusCache } from "./model-providers/model-status-cache.js";
import {
	createModelProviderRegistry,
	defaultModelProviderCredentialStatus,
} from "./model-providers/registry.js";
import { listVisibleActionsForProcess } from "./process-action-presenter.js";
import { buildProcessActionRegistry } from "./process-action-registry.js";
import { ProcessInspectionReader } from "./process-inspection-reader.js";
import { buildProcessLauncherRegistry } from "./process-launcher-registry.js";
import {
	createFileBackedProcessSessionSnapshotStore,
	ProcessSessionReader,
	type ProcessSessionSource,
} from "./process-session-store.js";
import { ProcessUiSnapshotAssembler } from "./process-ui-snapshot-presenter.js";
import { ProcessDiagnosticsAssembler } from "./routes/process-diagnostics-assembler.js";
import { ProcessPrimaryPathAssembler } from "./routes/process-primary-path-assembler.js";
import { createProjectedSessionSnapshotStore } from "./session-summary-projection.js";
import { createAcceptedLlmTurnStart } from "./test-helpers/accepted-turn-start.js";
import { createDefaultTestProcessGraphRegistry } from "./test-helpers/process-fixtures.js";
import { createStructuralStateJson } from "./test-helpers/structural-process-fixtures.js";
import { createTestDeps } from "./test-helpers/unit-deps.js";
import { recordTurnProgress } from "./turn-progress.js";

async function createReadFixture() {
	const root = await mkdtemp(path.join(tmpdir(), "leitwerk-process-detail-reads-"));
	const testDeps = createTestDeps();
	const processGraphs = createDefaultTestProcessGraphRegistry();
	const catalog = { processes: processGraphs };
	const source = createFileBackedProcessSessionSnapshotStore(root);
	const deps = {
		...testDeps,
		processGraphs,
		processActionRegistry: buildProcessActionRegistry(catalog),
		launcherService: buildProcessLauncherRegistry(catalog),
		modelStatusCache: createModelStatusCache({
			registry: createModelProviderRegistry({
				sets: [],
				piContributions: [],
				extensionConfig: {},
				modelProfiles: [],
				titleModelProfileId: null,
			}),
			modelProfiles: [],
			credentialStatus: defaultModelProviderCredentialStatus,
		}),
		sessionReader: new ProcessSessionReader(source),
	};
	return { root, db: testDeps.db, deps, source };
}

let fixture: Awaited<ReturnType<typeof createReadFixture>>;
beforeEach(async () => {
	fixture = await createReadFixture();
});
afterEach(async () => {
	vi.restoreAllMocks();
	closeDatabase(fixture.db);
	await rm(fixture.root, { recursive: true, force: true });
});

function pauseSessionRead(source: ProcessSessionSource) {
	const entered = Promise.withResolvers<void>();
	const resumed = Promise.withResolvers<void>();
	const reader = new ProcessSessionReader({
		async readSnapshotHandle(instanceId) {
			entered.resolve();
			await resumed.promise;
			return source.readSnapshotHandle(instanceId);
		},
	});
	return {
		reader,
		async during<T>(pending: Promise<T>, mutate: () => void): Promise<T> {
			await entered.promise;
			try {
				mutate();
			} finally {
				resumed.resolve();
			}
			return pending;
		},
	};
}

function createWaitingReviewProcess() {
	return fixture.deps.processes.create({
		processId: "ticket_issue_process",
		selectedTurnId: "plan_review",
		lifecycleStatus: "waiting",
		stateJson: createStructuralStateJson(),
	});
}

function createRunningTurn() {
	const { deps } = fixture;
	const process = deps.processes.create({
		processId: "ticket_issue_process",
		selectedTurnId: "generate_plan",
		lifecycleStatus: "active",
		stateJson: createStructuralStateJson(),
	});
	const turn = deps.turnRecords.create({
		instanceId: process.id,
		turnId: "generate_plan",
		status: "running",
	});
	const leaseId = turn.acceptedWorkerLeaseId;
	if (!leaseId) throw new Error("Expected an accepted worker lease");
	return { process, turn, leaseId };
}

it("retains server integration activity in repeated process snapshots and broadcasts updates", async () => {
	const { deps } = fixture;
	const { process, turn } = createRunningTurn();
	const registry = new IntegrationToolRegistry(deps.externalWrites);
	const entered = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	const broadcast = vi.spyOn(deps.broadcaster, "broadcast");
	const report = {
		title: "Ticket publication",
		summary: "Creating ticket 1 of 2: Garden",
		steps: [],
	};
	registry.register({
		name: "publish_tickets",
		description: "Publish approved tickets",
		parameters: { type: "object" },
		async execute(ctx) {
			ctx.reportProgress(report);
			entered.resolve();
			await finish.promise;
			return {};
		},
	});
	const service = createIntegrationToolRequestService({
		registry,
		repos: deps,
		processActionRegistry: {
			getTurnDefinition: () => ({ kind: "automatic", integrationTools: ["publish_tickets"] }),
			resolveContextData: () => ({ params: {}, state: {} }),
		},
		reportProgress: (progress) => {
			recordTurnProgress(deps, progress);
		},
	});
	const pending = service.handle(process.id, {
		turnRecordId: turn.id,
		toolCallId: "publish-1",
		toolName: "publish_tickets",
		args: {},
	});
	try {
		await entered.promise;
		for (let reload = 0; reload < 2; reload++) {
			const snapshot = await new ProcessUiSnapshotAssembler(deps).assemble(process.id);
			expect(snapshot?.timeline.turns.find((item) => item.id === turn.id)).toMatchObject({
				progress: report,
				progressRecordedAt: expect.any(String),
			});
		}
		expect(broadcast).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "process.event",
				instanceId: process.id,
				payload: expect.objectContaining({ eventType: "turn_progress" }),
			}),
		);
	} finally {
		finish.resolve();
		await pending;
	}
});

it("captures diagnostics before a process mutation during session loading", async () => {
	const { deps, source } = fixture;
	const { process, turn, leaseId } = createRunningTurn();
	const paused = pauseSessionRead(source);
	const assembler = new ProcessDiagnosticsAssembler({ ...deps, sessionReader: paused.reader });
	const detail = await paused.during(assembler.assembleDetail(process.id), () => {
		deps.transaction((repos) => {
			repos.processes.update(process.id, { lifecycleStatus: "error" });
			repos.turnRecords.update(turn.id, {
				status: "failed",
				errorClass: "infrastructure",
				errorSummary: "Worker stopped during session loading",
				endedAt: new Date().toISOString(),
			});
			repos.leases.update(leaseId, { state: "failed" });
			repos.events.create({ instanceId: process.id, eventType: "worker_failed", data: {} });
		});
	});
	expect(detail?.process.lifecycleStatus).toBe("active");
	expect(detail?.turnRecords).toEqual([
		expect.objectContaining({ id: turn.id, status: "running" }),
	]);
	expect(detail?.workerLease?.state).toBe("busy");
	expect(detail?.events).toEqual([]);
	expect(deps.processes.getById(process.id)?.lifecycleStatus).toBe("error");
	expect(deps.turnRecords.getById(turn.id)?.status).toBe("failed");
});

it("captures primary-path state through its seven dependencies before session loading", async () => {
	const { deps, source } = fixture;
	const { process, turn, leaseId } = createRunningTurn();
	const paused = pauseSessionRead(source);
	const assembler = new ProcessPrimaryPathAssembler({
		processes: deps.processes,
		turnRecords: deps.turnRecords,
		turnStarts: deps.turnStarts,
		events: deps.events,
		leases: deps.leases,
		turnAnnotations: deps.turnAnnotations,
		sessionReader: paused.reader,
	});
	expect(await assembler.assemble("missing-process")).toBeNull();
	const captured = await paused.during(assembler.assemble(process.id), () => {
		deps.transaction((repos) => {
			repos.processes.update(process.id, { lifecycleStatus: "error" });
			repos.turnRecords.update(turn.id, { status: "failed", endedAt: new Date().toISOString() });
			repos.leases.update(leaseId, { state: "failed" });
		});
	});
	expect(captured?.turnState).toMatchObject({
		currentTurnRecordId: turn.id,
		workerState: "busy",
		isStreaming: true,
		activeTurn: { turnRecordId: turn.id },
	});
	expect((await assembler.assemble(process.id))?.turnState).toMatchObject({
		workerState: "failed",
		isStreaming: false,
		activeTurn: null,
	});
});

it("resolves visible actions once when presenting the action list", () => {
	const { deps } = fixture;
	const process = createWaitingReviewProcess();
	const resolve = vi.spyOn(deps.processActionRegistry, "listVisibleActions");
	const actions = listVisibleActionsForProcess(deps, process);
	expect(actions.length).toBeGreaterThan(0);
	expect(resolve).toHaveBeenCalledTimes(1);
	expect(actions.find((action) => action.id === "plan_approved")).toMatchObject({
		preview: { kind: "turn" },
		supportsScheduling: false,
	});
});

it("captures action availability before scheduling changes during session loading", async () => {
	const { deps, source } = fixture;
	const process = createWaitingReviewProcess();
	const assembler = new ProcessDiagnosticsAssembler(deps);
	const before = await assembler.assembleDetail(process.id);
	expect(before?.actions.length).toBeGreaterThan(0);
	const paused = pauseSessionRead(source);
	const pausedAssembler = new ProcessDiagnosticsAssembler({
		...deps,
		sessionReader: paused.reader,
	});
	const captured = await paused.during(pausedAssembler.assembleDetail(process.id), () => {
		deps.futureExecutions.create({
			kind: "action",
			scheduleKind: "once",
			processId: process.processId,
			instanceId: process.id,
			actionId: "plan_approved",
			payloadJson: serializeFutureActionPayload({
				input: {},
				nextTurnModelProfileId: null,
				actionLabel: "Approve plan",
			}),
			nextRunAt: "2099-01-01T00:00:00Z",
		});
	});
	expect(captured?.actions).toEqual(before?.actions);
	expect(captured?.scheduledAction).toBeNull();
	const after = await assembler.assembleDetail(process.id);
	expect(after?.actions).toEqual([]);
	expect(after?.scheduledAction?.actionId).toBe("plan_approved");
	expect(after?.scheduledAction?.action).toMatchObject({
		id: "plan_approved",
		label: "Approve plan",
		preview: before?.actions.find((action) => action.id === "plan_approved")?.preview,
		supportsScheduling: true,
	});
});

it("keeps current-turn page reads and bytes bounded with cold and warm readers; expansion returns every recorded event", async () => {
	const { deps, db, source } = fixture;
	const process = deps.processes.create({
		processId: "ticket_issue_process",
		selectedTurnId: "implement",
		lifecycleStatus: "active",
		stateJson: createStructuralStateJson(),
	});
	const turn = deps.turnRecords.create({
		id: "trn_bounded_history",
		instanceId: process.id,
		turnId: "implement",
		status: "running",
		startedAt: "2026-09-09T00:00:00Z",
	});
	const events = deps.events;
	const append = (text: string) =>
		events.create({
			instanceId: process.id,
			eventType: "pi.stream.delta",
			data: {
				turnRecordId: turn.id,
				streamType: "thinking",
				text,
				timestamp: "2026-09-09T00:00:00Z",
			},
		});
	append("initial reasoning");
	const measure = async () => {
		const coldReader = new ProcessSessionReader(source);
		const readerSpy = vi.spyOn(coldReader, "readSessionTree");
		const forbidden = [
			vi.spyOn(events, "listByTurnRecord"),
			vi.spyOn(events, "listByInstanceSince"),
			vi.spyOn(events, "listByInstanceTurnRecordEventTypes"),
			vi.spyOn(events, "listByInstanceEventTypes"),
			vi.spyOn(events, "latestByTurnRecordEventType"),
		];
		const summarySpy = vi.spyOn(deps.turnSummaries, "listByInstance");
		const eventRowsSpy = vi.spyOn(events, "listUiSnapshotEvents");
		const preparedReadSpy = vi.spyOn(db.$client, "prepare");
		const assembler = new ProcessUiSnapshotAssembler({
			...deps,
			sessionReader: coldReader,
		});
		const snapshots = [await assembler.assemble(process.id), await assembler.assemble(process.id)];
		const eventQueries = preparedReadSpy.mock.results.flatMap((result) =>
			result.type === "return" && result.value.sourceSQL.includes('from "process_events"')
				? [result.value.expandedSQL]
				: [],
		);
		preparedReadSpy.mockRestore();
		const plans = eventQueries.flatMap((query) =>
			db.$client
				.prepare(`EXPLAIN QUERY PLAN ${query}`)
				.all()
				.map((row) => row.detail),
		);
		expect(plans).toEqual(
			expect.arrayContaining([
				expect.stringContaining("idx_process_events_instance_type_sequence"),
				expect.stringContaining("idx_process_events_turn_type_sequence"),
				expect.stringContaining("idx_process_events_instance_sequence"),
			]),
		);
		expect(plans).not.toContainEqual(expect.stringMatching(/SCAN (process_events|e)\b/));
		expect(readerSpy).not.toHaveBeenCalled();
		for (const spy of forbidden) {
			expect(spy).not.toHaveBeenCalled();
			spy.mockRestore();
		}
		expect(summarySpy).toHaveBeenCalledTimes(2);
		expect(summarySpy.mock.results.map((result) => Object.keys(result.value))).toEqual([
			[turn.id],
			[turn.id],
		]);
		expect(eventRowsSpy.mock.results.map((result) => result.value.length)).toEqual([0, 0]);
		eventRowsSpy.mockRestore();
		summarySpy.mockRestore();
		const snapshot = snapshots[0];
		if (!snapshot) throw new Error("Expected process snapshot");
		return snapshot;
	};
	const short = await measure();
	const chunk = "long paragraph of recorded reasoning ".repeat(40);
	for (let i = 0; i < 2500; i++) append(chunk);
	events.create({
		instanceId: process.id,
		eventType: "pi.tool.call",
		data: {
			turnRecordId: turn.id,
			toolCallId: "read",
			toolName: "read",
			arguments: { path: "README.md" },
		},
	});
	events.create({
		instanceId: process.id,
		eventType: "pi.tool.result",
		data: {
			turnRecordId: turn.id,
			toolCallId: "read",
			toolName: "read",
			result: "complete tool result",
		},
	});
	const last = append("final reasoning");
	const long = await measure();
	events.create({
		instanceId: process.id,
		eventType: "pi.stream.delta",
		data: { turnRecordId: "another-turn", streamType: "thinking", text: "WRONG TURN" },
	});
	expect(long.primaryPath.turnState.activeTurn?.assistant.thinking.length).toBeLessThanOrEqual(
		1024,
	);
	expect(long.primaryPath.turnState.activeTurn?.assistant.thinking).toContain("final reasoning");
	expect(JSON.stringify(long).length - JSON.stringify(short).length).toBeLessThan(1800);
	expect(long.primaryPath.turnState.activeTurn).not.toHaveProperty("traceItems");
	expect(long.primaryPath.turnState.activeTurn).not.toHaveProperty("toolCalls");
	const inspection = new ProcessInspectionReader(deps);
	const detail = await inspection.reasoning(process.id, turn.id);
	expect(detail?.state).toBe("live");
	expect(detail?.throughEventSequence).toBeGreaterThanOrEqual(last.eventSequence ?? 0);
	expect(detail?.reasoning.assistant.thinking).toBe(
		`initial reasoning${chunk.repeat(2500)}final reasoning`,
	);
	expect(detail?.reasoning.toolCalls[0]).toMatchObject({
		arguments: { path: "README.md" },
		resultText: "complete tool result",
		status: "completed",
	});
	deps.turnRecords.update(turn.id, {
		status: "failed",
		endedAt: "2026-09-09T00:01:00Z",
		errorSummary: "Worker exited before uploading its session snapshot",
	});
	const finished = await inspection.reasoning(process.id, turn.id);
	expect(finished?.state).toBe("committed");
	expect(finished?.reasoning).toEqual(detail?.reasoning);
	const failedSnapshot = await new ProcessUiSnapshotAssembler(deps).assemble(process.id);
	expect(failedSnapshot?.timeline.tracePreviewsByTurnRecordId[turn.id]).toMatchObject({
		hasReasoningDetails: true,
		toolCallCount: 1,
		thinkingPreview: long.primaryPath.turnState.activeTurn?.assistant.thinking,
	});
});

it("opens inspection summary without reading sessions or immutable content", async () => {
	const { deps } = fixture;
	const process = deps.processes.create({
		processId: "ticket_issue_process",
		stateJson: createStructuralStateJson(),
	});
	const turn = deps.turnRecords.create({
		instanceId: process.id,
		turnId: "generate_plan",
		status: "failed",
	});
	const session = vi.spyOn(deps.sessionReader, "readSessionTree");
	const contents = vi.spyOn(deps.executionInspections, "list");
	expect(new ProcessInspectionReader(deps).summary(process.id, turn.id)?.execution.id).toBe(
		turn.id,
	);
	expect(session).not.toHaveBeenCalled();
	expect(contents).not.toHaveBeenCalled();
});

it("keeps inspection trace evidence at its captured event boundary during session loading", async () => {
	const { deps, source } = fixture;
	const { process, turn } = createRunningTurn();
	const paused = pauseSessionRead(source);
	const sessionReads = vi.spyOn(paused.reader, "readSessionTree");
	const reader = new ProcessInspectionReader({ ...deps, sessionReader: paused.reader });
	const before = await paused.during(reader.trace(process.id, turn.id), () => {
		deps.turnRecords.update(turn.id, {
			status: "succeeded",
			turnResultMarkdown: "Completed result",
		});
		deps.turnAnnotations.create({
			instanceId: process.id,
			annotationType: "outcome",
			references: [{ kind: "turn_record", turnRecordId: turn.id, role: "subject" }],
			payload: { result: "Completed result" },
		});
		deps.events.create({
			instanceId: process.id,
			eventType: "turn.outcome",
			data: { turnRecordId: turn.id, result: "Completed result" },
		});
	});
	const completion = deps.events.listByTurnRecord(process.id, turn.id)[0];
	expect(before).toMatchObject({ state: "live", output: null, annotations: [], events: [] });
	if (completion.eventSequence === undefined) throw new Error("Expected a sequenced event");
	expect(before?.throughEventSequence).toBeLessThan(completion.eventSequence);
	const after = await reader.trace(process.id, turn.id);
	expect(after).toMatchObject({ state: "committed", output: "Completed result" });
	expect(after?.annotations).toHaveLength(1);
	expect(after?.events.map((event) => event.id)).toContain(completion.id);
	expect(sessionReads).toHaveBeenCalledTimes(2);
});

it("keeps context observations captured before session loading", async () => {
	const { deps, source } = fixture;
	const { process, turn } = createRunningTurn();
	const { turnStartRecordId, acceptedWorkerLeaseId } = turn;
	if (!turnStartRecordId || !acceptedWorkerLeaseId)
		throw new Error("Expected an accepted turn start");
	const paused = pauseSessionRead(source);
	const reader = new ProcessInspectionReader({ ...deps, sessionReader: paused.reader });
	const before = await paused.during(reader.context(process.id, turn.id), () => {
		deps.executionInspections.append({
			version: 1,
			id: "supplied-during-read",
			instanceId: process.id,
			turnRecordId: turn.id,
			startRecordId: turnStartRecordId,
			workerLeaseId: acceptedWorkerLeaseId,
			timestamp: new Date().toISOString(),
			fact: {
				kind: "supplied_context",
				products: [],
				origin: {
					pathType: "primary",
					contextMode: "fresh",
					startTarget: { kind: "root" },
					forkPiEntryId: null,
				},
			},
		});
	});
	expect(before?.products.state).toBe("not_recorded");
	expect((await reader.context(process.id, turn.id))?.products).toEqual({
		state: "recorded",
		value: [],
	});
});

it("pages long process histories without reading all turns, leases, annotations or summaries", async () => {
	const { deps, db } = fixture;
	const process = createWaitingReviewProcess();
	const ids: string[] = [];
	const lease = deps.leases.create({
		instanceId: process.id,
		workerId: "long-lived",
		state: "idle",
	});
	db.$client
		.prepare("UPDATE worker_leases SET started_at = ? WHERE id = ?")
		.run("2025-12-31T23:59:00.000Z", lease.id);
	for (let i = 0; i < 121; i++) {
		const startedAt = new Date(Date.UTC(2026, 0, 1, 0, 0, Math.floor(i / 3))).toISOString();
		const turn = deps.turnRecords.create({
			id: `trn_page_${String(i).padStart(4, "0")}`,
			instanceId: process.id,
			turnId: "plan_review",
			turnType: i === 0 ? "automatic" : "human",
			status: "succeeded",
			startedAt,
			endedAt: startedAt,
		});
		ids.push(turn.id);
		deps.events.create({
			instanceId: process.id,
			eventType: "turn.progress",
			data: { turnRecordId: turn.id },
		});
		deps.turnAnnotations.create({
			instanceId: process.id,
			annotationType: "test",
			createdAt: startedAt,
			payload: { retained: "old data ".repeat(300) },
		});
	}

	const allTurns = vi.spyOn(deps.turnRecords, "listByInstance");
	const reads = vi.spyOn(db.$client, "prepare");
	const assembler = new ProcessUiSnapshotAssembler(deps);
	let page = await assembler.assemble(process.id);
	expect(page?.timeline.turns).toHaveLength(40);
	expect(page?.process.lifecycleStatus).toBe("waiting");
	expect(page?.primaryPath.turnState.workerState).toBe("idle");
	expect(page?.startup.workerStarts?.some((start) => start.workerLeaseId === lease.id)).toBe(true);
	const firstBytes = JSON.stringify(page).length;
	const seen = new Set(page?.timeline.turns.map((turn) => turn.id));
	while (page?.timeline.history?.beforeTurnRecordId) {
		page = await assembler.assemble(process.id, page.timeline.history.beforeTurnRecordId);
		for (const turn of page?.timeline.turns ?? []) {
			expect(seen.has(turn.id)).toBe(false);
			seen.add(turn.id);
		}
	}
	expect(page?.startup.attempts[0]?.workerLeaseId).toEqual(expect.any(String));
	expect([...seen].sort()).toEqual(ids);
	expect(allTurns).not.toHaveBeenCalled();
	expect(firstBytes).toBeLessThan(120_000);
	const queries = reads.mock.results.flatMap((result) =>
		result.type === "return" && result.value.sourceSQL.startsWith("select")
			? [result.value.expandedSQL]
			: [],
	);
	reads.mockRestore();
	for (const query of queries.filter(
		(q) => q.includes('from "turn_records"') && q.includes("order by"),
	)) {
		expect(db.$client.prepare(`EXPLAIN QUERY PLAN ${query}`).all()).toEqual([
			expect.objectContaining({ detail: expect.stringContaining("idx_turn_records_page") }),
		]);
	}
	const other = deps.processes.create({ processId: "ticket_issue_process" });
	expect(await assembler.assemble(other.id, ids[0])).toBeNull();
});

it.each([
	0, 1000,
])("keeps live and recovery controls when the current turn sorts %i ms before the page", async (offset) => {
	const { deps } = fixture;
	const { process, turn } = createRunningTurn();
	const assembler = new ProcessUiSnapshotAssembler(deps);
	const decision = deps.turnRecords.create({
		instanceId: process.id,
		turnId: "plan_review",
		turnType: "human",
		status: "succeeded",
		startedAt: new Date(Date.parse(turn.startedAt) - 1000).toISOString(),
	});
	deps.turnAnnotations.create({
		instanceId: process.id,
		annotationType: "acceptance_state",
		references: [{ kind: "turn_record", turnRecordId: decision.id, role: "subject" }],
		payload: { actionSource: "scheduled", targetTurnRecordId: turn.id },
		createdAt: decision.startedAt,
	});
	for (let i = 0; i < 40; i++) {
		deps.turnRecords.create({
			id: `z_${String(i).padStart(2, "0")}`,
			instanceId: process.id,
			turnId: "plan_review",
			turnType: "human",
			status: "succeeded",
			startedAt: new Date(Date.parse(turn.startedAt) + offset).toISOString(),
			endedAt: new Date(Date.parse(turn.startedAt) + offset).toISOString(),
		});
	}
	const live = await assembler.assemble(process.id);
	expect(live?.primaryPath.turnState.activeTurn?.turnRecordId).toBe(turn.id);
	expect(live?.timeline.turns.find((row) => row.id === turn.id)?.actionSource).toBe("scheduled");
	expect(live?.timeline.history?.beforeTurnRecordId).toBe("z_00");
	deps.turnRecords.update(turn.id, {
		status: "failed",
		errorSummary: "Worker stopped",
		endedAt: turn.startedAt,
	});
	deps.processes.update(process.id, { lifecycleStatus: "error" });
	const failed = await assembler.assemble(process.id);
	expect(failed?.recovery?.turnRecordId).toBe(turn.id);
	expect(failed?.timeline.turns.find((row) => row.id === turn.id)?.actionSource).toBe("scheduled");
	expect(failed?.timeline.history?.beforeTurnRecordId).toBe("z_00");
	const earlier = await assembler.assemble(process.id, "z_00");
	expect(earlier?.timeline.turns.map((row) => row.id)).toEqual([decision.id, turn.id]);
	expect(earlier?.timeline.history?.beforeTurnRecordId).toBeNull();
});

it("keeps a scheduled decision on its target page without treating the pinned worker as startup", async () => {
	const { deps, source } = fixture;
	const { id: instanceId } = deps.processes.create({
		processId: "ticket_issue_process",
		selectedTurnId: "generate_plan",
		lifecycleStatus: "active",
	});
	const turns = Array.from({ length: 42 }, (_, i) =>
		deps.turnRecords.create({
			id: `trn_${String(i).padStart(2, "0")}`,
			instanceId,
			turnId: i < 2 ? "plan_review" : "generate_plan",
			turnType: i < 2 ? "human" : "llm",
			status: i === 41 ? "running" : "succeeded",
			startedAt: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
			resultPiEntryId: i === 2 ? "result" : null,
		}),
	);
	const decision = deps.turnAnnotations.create({
		instanceId,
		annotationType: "acceptance_state",
		annotationKey: `acceptance_state:${turns[1].id}`,
		references: [{ kind: "turn_record", turnRecordId: turns[1].id, role: "subject" }],
		payload: { actionSource: "scheduled", targetTurnRecordId: turns[2].id },
		createdAt: turns[1].startedAt,
	});
	const assembler = new ProcessUiSnapshotAssembler(deps);
	const pending = await assembler.assemble(instanceId);
	expect(pending?.timeline.turns[0]).toMatchObject({ id: turns[2].id, actionSource: "scheduled" });
	await createProjectedSessionSnapshotStore(source, deps).writeSnapshot(
		instanceId,
		[
			{ type: "session", version: 3, id: "session", timestamp: turns[0].startedAt, cwd: "/tmp" },
			{
				type: "message",
				id: "result",
				parentId: null,
				timestamp: turns[2].startedAt,
				message: { role: "assistant", content: [{ type: "text", text: "First result" }] },
			},
		]
			.map((entry) => JSON.stringify(entry))
			.join("\n"),
	);
	const recent = await assembler.assemble(instanceId);
	expect(recent?.primaryPath.turnAnnotations.map((annotation) => annotation.id)).toContain(
		decision.id,
	);
	expect(recent?.startup.attempts.map((attempt) => attempt.startRecordId)).toEqual([
		turns[2].turnStartRecordId,
	]);
	const earlier = await assembler.assemble(instanceId, turns[2].id);
	expect(earlier?.primaryPath.turnState.activeTurn?.turnRecordId).toBe(turns[41].id);
	expect(earlier?.startup.attempts).toEqual([]);
});

it("keeps the original startup when tied turn IDs put its acceptance on the newer page", async () => {
	const { deps, db } = fixture;
	const { id: instanceId } = createWaitingReviewProcess();
	const time = Date.UTC(2026, 0, 1);
	for (const [i, id] of ["trn_b", "trn_a"].entries()) {
		const turn = deps.turnRecords.create({
			id,
			instanceId,
			turnId: "generate_plan",
			status: "succeeded",
			startedAt: new Date(time).toISOString(),
		});
		const launch = time - 1000 + 500 * i;
		db.$client
			.prepare("UPDATE turn_start_records SET created_at = ? WHERE id = ?")
			.run(new Date(launch).toISOString(), turn.turnStartRecordId);
		db.$client
			.prepare(
				"UPDATE worker_leases SET turn_start_record_id = ?, started_at = ?, ready_at = ? WHERE id = ?",
			)
			.run(
				turn.turnStartRecordId,
				new Date(launch + 100).toISOString(),
				new Date(launch + 200).toISOString(),
				turn.acceptedWorkerLeaseId,
			);
	}
	for (let i = 1; i < 40; i++) {
		deps.turnRecords.create({
			instanceId,
			turnId: "plan_review",
			turnType: "human",
			status: "succeeded",
			startedAt: new Date(time + 1000 * i).toISOString(),
		});
	}
	const assembler = new ProcessUiSnapshotAssembler(deps);
	const recent = await assembler.assemble(instanceId);
	const earlier = await assembler.assemble(instanceId, "trn_b");
	expect([...(earlier?.startup.attempts ?? []), ...(recent?.startup.attempts ?? [])]).toMatchObject(
		[{ startRecordId: deps.turnRecords.getById("trn_b")?.turnStartRecordId, status: "succeeded" }],
	);
});

it("retains the original acceptance timing when a worker spans history pages", async () => {
	const { deps, db } = fixture;
	const { id: instanceId } = createWaitingReviewProcess();
	const lease = deps.leases.create({ instanceId, workerId: "reused", state: "idle" });
	for (let i = 0; i < 41; i++) {
		const turn = { instanceId, id: `trn_${i}`, turnId: "generate_plan" };
		const start = createAcceptedLlmTurnStart({ deps }, turn, lease.id);
		const time = Date.UTC(2026, 0, 1, 0, i);
		db.$client
			.prepare("UPDATE turn_start_records SET created_at = ? WHERE id = ?")
			.run(new Date(time - 500).toISOString(), start.id);
		if (!i) {
			db.$client
				.prepare(
					"UPDATE worker_leases SET turn_start_record_id = ?, started_at = ?, ready_at = ? WHERE id = ?",
				)
				.run(
					start.id,
					new Date(time - 400).toISOString(),
					new Date(time - 200).toISOString(),
					lease.id,
				);
		}
		deps.turnRecords.create({
			...turn,
			turnStartRecordId: start.id,
			acceptedWorkerLeaseId: lease.id,
			status: "succeeded",
			startedAt: new Date(time).toISOString(),
		});
	}
	const assembler = new ProcessUiSnapshotAssembler(deps);
	const recent = await assembler.assemble(instanceId);
	expect(recent?.timeline.turns).toHaveLength(40);
	expect(recent?.startup.attempts).toEqual([]);
	expect(recent?.startup.workerStarts).toMatchObject([
		{
			workerLeaseId: lease.id,
			turnRecordId: "trn_0",
			intervals: {
				launchPreparation: { durationMs: 100 },
				readinessToAcceptance: { durationMs: 200 },
			},
		},
	]);
	const earlier = await assembler.assemble(instanceId, "trn_1");
	expect(earlier?.startup.workerStarts).toEqual(recent?.startup.workerStarts);
	expect(earlier?.startup.authoritativeAttemptId).toBe("tsr_trn_0");
});

it("pages stored previews and milestones by turn while retaining cross-page references", async () => {
	const { deps, source } = fixture;
	const { id: instanceId } = createWaitingReviewProcess();
	const entries: unknown[] = [
		{ type: "session", version: 3, id: "session", timestamp: "2026-01-01T00:00:00Z", cwd: "/tmp" },
	];
	const ids: string[] = [];
	for (let i = 0; i < 42; i++) {
		// The second and third records tie across the cursor.
		const timestamp = new Date(Date.UTC(2026, 0, 1, 0, Math.max(i, 2))).toISOString();
		const id = `trn_${String(i).padStart(2, "0")}`;
		ids.push(id);
		const resultPiEntryId = `result-${i}`;
		const forkPiEntryId = i ? `result-${i - 1}` : null;
		deps.turnRecords.create({
			id,
			instanceId,
			turnId: "generate_plan",
			turnType: "llm",
			startedAt: timestamp,
			endedAt: timestamp,
			status: "succeeded",
			resultPiEntryId,
			forkPiEntryId,
		});
		entries.push({
			type: "message",
			id: resultPiEntryId,
			parentId: forkPiEntryId,
			timestamp,
			message: {
				role: "assistant",
				timestamp: Date.parse(timestamp),
				content: [{ type: "text", text: `Result ${i}` }],
				usage: {
					input: 1,
					output: 2,
					totalTokens: 3,
					cacheRead: 0,
					cacheWrite: 0,
					cost: { total: 0.1 },
				},
			},
		});
		deps.turnAnnotations.create({
			id: `milestone-${id}`,
			instanceId,
			createdAt: timestamp,
			annotationType: "turn_milestone",
			references: [
				{ kind: "turn_record", turnRecordId: id, role: "subject" },
				{ kind: "entry", entryId: resultPiEntryId, role: "subject" },
			],
		});
	}
	deps.turnAnnotations.create({
		id: "cross-page",
		instanceId,
		annotationType: "related",
		payload: { event: { source: "provider".repeat(1_000) }, label: "Related" },
		references: [
			{ kind: "turn_record", turnRecordId: ids[1], role: "source" },
			{ kind: "turn_record", turnRecordId: ids[2], role: "target" },
		],
	});
	deps.turnAnnotations.create({
		id: "entry-linked",
		instanceId,
		annotationType: "note",
		references: [{ kind: "entry", entryId: "result-0", role: "subject" }],
		createdAt: "2025-12-31T23:59:00Z",
	});
	await createProjectedSessionSnapshotStore(source, deps).writeSnapshot(
		instanceId,
		entries.map((entry) => JSON.stringify(entry)).join("\n"),
	);
	const assembler = new ProcessUiSnapshotAssembler(deps);
	const recent = await assembler.assemble(instanceId);
	expect(recent?.timeline.history?.beforeTurnRecordId).toBe(ids[2]);
	expect(recent?.startup.attempts).toEqual([]);
	expect(recent?.primaryPath.turnAnnotations.at(-1)?.payload).toEqual({ label: "Related" });
	expect(Object.keys(recent?.timeline.tracePreviewsByTurnRecordId ?? {}).sort()).toEqual(
		ids.slice(2),
	);
	expect(recent?.timeline.tracePreviewsByTurnRecordId[ids[2]].assistantTextPreview).toBe(
		"Result 2",
	);
	expect(recent?.primaryPath.turnAnnotations.map((annotation) => annotation.id)).toEqual([
		...ids.slice(2).map((id) => `milestone-${id}`),
		"cross-page",
	]);
	expect(recent?.usageEstimate).toMatchObject({ coveredTurnCount: 40, historyLimited: true });
	const older = await assembler.assemble(instanceId, ids[2]);
	expect(older?.startup.attempts).toHaveLength(1);
	expect(Object.keys(older?.timeline.tracePreviewsByTurnRecordId ?? {}).sort()).toEqual(
		ids.slice(0, 2),
	);
	expect(older?.primaryPath.turnAnnotations.map((annotation) => annotation.id).sort()).toEqual([
		"cross-page",
		"entry-linked",
		"milestone-trn_00",
		"milestone-trn_01",
	]);
	expect(older?.usageEstimate).toMatchObject({ coveredTurnCount: 2, historyLimited: true });
});

it("labels the current and upcoming mapped items before the next record exists", async () => {
	const { deps } = fixture;
	const { id: instanceId } = deps.processes.create({
		processId: "ticket_issue_process",
		selectedTurnId: "generate_plan",
		lifecycleStatus: "active",
	});
	const items = ["Client", "Server", "Worker"].map((label, itemIndex) => ({
		itemIndex,
		label,
		itemKey: label.toLowerCase(),
		itemJson: "{}",
	}));
	const run = deps.mappedRuns.create({
		id: "mlr_1",
		instanceId,
		turnId: "generate_plan",
		status: "active",
		items,
	});
	deps.turnRecords.create({
		instanceId,
		turnId: run.turnId,
		turnType: "llm",
		status: "running",
		iteration: { runId: run.id, itemKey: "client", itemIndex: 0 },
	});
	const snapshot = await new ProcessUiSnapshotAssembler(deps).assemble(instanceId);
	expect(snapshot?.timeline.turns[0].iteration).toMatchObject({
		label: "Client",
		index: 0,
		count: 3,
	});
	expect(snapshot?.plannedNextTurn?.iteration).toMatchObject({
		label: "Server",
		index: 1,
		count: 3,
	});
});

it("pages past inputs and resolved requests while keeping pending work visible", async () => {
	const { deps, db } = fixture;
	const { id: instanceId } = createWaitingReviewProcess();
	const turns = Array.from({ length: 41 }, (_, i) =>
		deps.turnRecords.create({
			instanceId,
			turnId: "plan_review",
			turnType: "human",
			status: "succeeded",
			startedAt: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
		}),
	);
	const turnRecordId = turns[0].id;
	const addInput = (sequence: number, consumed: boolean) => {
		const input = deps.inputs.create({
			instanceId,
			sequence,
			source: "app_steer",
			kind: "instruction",
			bodyMarkdown: "Instruction",
		});
		db.$client
			.prepare("UPDATE process_inputs SET received_at = ? WHERE id = ?")
			.run(turns[0].startedAt, input.id);
		if (consumed) deps.inputs.markConsumed(input.id);
		return input.id;
	};
	const past = addInput(1, true);
	const pending = addInput(2, false);
	for (const toolCallId of ["closed", "open"]) {
		const question = deps.questionRequests.createIdempotent({
			instanceId,
			turnRecordId,
			toolCallId,
			questions: [createTestQuestion()],
		}).request;
		const approval = deps.toolApprovalRequests.createIdempotent({
			instanceId,
			turnRecordId,
			toolCallId,
			toolName: "publish",
			arguments: {},
		}).request;
		if (toolCallId === "closed") {
			deps.questionRequests.answer({ id: question.id, answers: ["yes"], actor: SYSTEM_ACTOR });
			deps.toolApprovalRequests.resolve({
				id: approval.id,
				status: "accepted",
				actor: SYSTEM_ACTOR,
			});
		}
	}
	const assembler = new ProcessUiSnapshotAssembler(deps);
	const recent = await assembler.assemble(instanceId);
	expect(recent?.timeline.inputs.map((input) => input.id)).toEqual([pending]);
	expect(recent?.questionRequests.map((item) => item.status)).toEqual(["open"]);
	expect(recent?.toolApprovalRequests.map((item) => item.status)).toEqual(["open"]);
	const earlier = await assembler.assemble(instanceId, turns[1].id);
	expect(earlier?.timeline.inputs.map((input) => input.id)).toEqual([past, pending]);
	expect(earlier?.questionRequests.map((item) => item.status).sort()).toEqual(["answered", "open"]);
	expect(earlier?.toolApprovalRequests.map((item) => item.status).sort()).toEqual([
		"accepted",
		"open",
	]);
});

it("keeps timeline presentation while leaving large source payloads in diagnostic reads", async () => {
	const { deps } = fixture;
	const process = createWaitingReviewProcess();
	const turn = deps.turnRecords.create({
		instanceId: process.id,
		turnId: "plan_review",
		turnType: "human",
		status: "succeeded",
	});
	const source = "Large provider response ".repeat(50_000);
	deps.events.create({
		instanceId: process.id,
		eventType: "turn_outcome_recorded",
		data: {
			turnRecordId: turn.id,
			turnId: turn.turnId,
			outcome: "approved",
			params: { summary: "Review complete", feedback: "Ship it", state: { source } },
		},
	});
	deps.events.create({
		instanceId: process.id,
		eventType: "external_source_armed",
		data: {
			armingId: "review-check",
			provider: { path: "/review", pollInterval: "30s", response: source },
		},
	});
	deps.turnAnnotations.create({
		instanceId: process.id,
		annotationType: "external_trigger",
		references: [{ kind: "turn_record", turnRecordId: turn.id }],
		payload: {
			event: { source },
			actionSource: "external",
			eventDescription: { summary: "Review received", markdown: "Approved by reviewer" },
		},
	});
	const events = deps.events.listUiSnapshotEvents(process.id, [turn.id]);
	expect(JSON.stringify(events).length).toBeLessThan(3_000);
	expect(events.find((event) => event.eventType === "external_source_armed")?.data).toMatchObject({
		armingId: "review-check",
		provider: { path: "/review", pollInterval: "30s" },
	});
	const snapshot = await new ProcessUiSnapshotAssembler(deps).assemble(process.id);
	expect(snapshot?.timeline.turns.find((item) => item.id === turn.id)).toMatchObject({
		outcome: "approved",
		summary: "Review complete",
		output: "Ship it",
		actionSource: "external",
	});
	expect(JSON.stringify(deps.turnAnnotations.listForTimeline(process.id)).length).toBeLessThan(
		1_000,
	);
	expect(deps.events.listByTurnRecord(process.id, turn.id)[0]?.data.params).toMatchObject({
		state: { source },
	});
	expect(deps.turnAnnotations.listByInstance(process.id)[0]?.payload.event).toEqual({ source });
});
