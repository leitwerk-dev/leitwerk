import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { constants as sqlite } from "node:sqlite";
import { serializeFutureActionPayload } from "@leitwerk-dev/protocol";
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
import {
	createAcceptedLlmTurnStart,
	createAcceptedWorkerTurn,
} from "./test-helpers/accepted-turn-start.js";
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
	const turn = deps.seedAcceptedTurn({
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

it("reads the committed prompt and usage even when raw events cover only one turn", async () => {
	const { deps, source } = fixture;
	const process = createWaitingReviewProcess();
	const common = { instanceId: process.id, turnType: "llm", status: "succeeded" } as const;
	const plan = createAcceptedWorkerTurn(
		{ deps },
		{
			...common,
			id: "plan",
			turnId: "generate_plan",
			startedAt: "2026-01-01T00:01:00Z",
			endedAt: "2026-01-01T00:02:00Z",
			resultPiEntryId: "result-plan",
		},
	);
	const fix = createAcceptedWorkerTurn(
		{ deps },
		{
			...common,
			id: "fix",
			turnId: "implement",
			startedAt: "2026-01-01T00:03:00Z",
			endedAt: "2026-01-01T00:04:00Z",
			forkPiEntryId: plan.resultPiEntryId,
			resultPiEntryId: "result-fix",
		},
	);
	deps.events.create({
		instanceId: process.id,
		eventType: "pi.usage",
		data: { turnRecordId: plan.id, input: 5, output: 1, cost: { total: 0.01 } },
	});
	const entries = [
		{ type: "session", version: 3, id: "saved", timestamp: plan.startedAt, cwd: "/tmp" },
		{
			type: "message",
			id: "request",
			parentId: null,
			timestamp: plan.startedAt,
			message: { role: "user", content: "Ship the requested change" },
		},
		{
			type: "message",
			id: plan.resultPiEntryId,
			parentId: "request",
			timestamp: plan.endedAt,
			message: {
				role: "assistant",
				content: [{ type: "text", text: "Plan" }],
				usage: { input: 1200, output: 340, cost: { total: 0.75 } },
			},
		},
		{
			type: "message",
			id: fix.resultPiEntryId,
			parentId: plan.resultPiEntryId,
			timestamp: fix.endedAt,
			message: {
				role: "assistant",
				content: [{ type: "text", text: "Patch" }],
				usage: { input: 980, output: 210, cost: { total: 0.3 } },
			},
		},
	];
	await createProjectedSessionSnapshotStore(source, deps).writeSnapshot(
		process.id,
		`${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
	);
	const result = await new ProcessUiSnapshotAssembler(deps).assemble(process.id);
	expect(result?.primaryPath.primaryPathEntries).toEqual([]);
	expect(result?.timeline.prompt.text).toBe("Ship the requested change");
	expect(result?.usageEstimate).toMatchObject({
		coveredTurnCount: 2,
		totalLlmTurnCount: 2,
		isPartial: false,
		usage: { input: 2180, output: 550, cost: { total: 1.05 } },
	});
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
	const turn = deps.seedAcceptedTurn({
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
		expect(eventQueries.length).toBeGreaterThan(0);
		for (const query of eventQueries) {
			const plan = db.$client.prepare(`EXPLAIN QUERY PLAN ${query}`).all();
			const expectedIndex = query.includes('"turn_record_id" =')
				? "idx_process_events_turn_type_sequence"
				: query.includes('"event_type" =')
					? "idx_process_events_instance_type_sequence"
					: "idx_process_events_instance_sequence";
			expect(plan).toEqual([
				expect.objectContaining({ detail: expect.stringContaining(expectedIndex) }),
			]);
		}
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

it("keeps unmatched recorded tools alongside retained answers and redacted results", async () => {
	const { deps, source } = fixture;
	const { process, turn, leaseId } = createRunningTurn();
	const instanceId = process.id;
	deps.turnRecords.update(turn.id, {
		status: "succeeded",
		resultPiEntryId: "answer",
		endedAt: turn.startedAt,
	});
	const messages = [
		{
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "[Reasoning redacted]", redacted: true },
				{ type: "toolCall", id: "kept", name: "read", arguments: { path: "README" } },
				{ type: "toolCall", id: "partial", name: "read", arguments: { path: "LICENSE" } },
			],
		},
		{
			role: "toolResult",
			toolCallId: "kept",
			toolName: "read",
			content: "[REDACTED]",
			details: { truncated: true, private: "private details" },
		},
		{ role: "assistant", content: "Retained answer" },
	];
	const ids = ["calls", "result", "answer"];
	await source.writeSnapshot(
		instanceId,
		[
			{ type: "session", version: 3, id: "session", timestamp: turn.startedAt, cwd: "/tmp" },
			{
				type: "custom_message",
				id: "prompt",
				parentId: null,
				timestamp: turn.startedAt,
				customType: "leitwerk",
				content: "Request",
				details: { kind: "turn_prompt", startRecordId: turn.turnStartRecordId },
			},
			...messages.map((message, index) => ({
				type: "message",
				id: ids[index],
				timestamp: turn.startedAt,
				parentId: ids[index - 1] ?? "prompt",
				message,
			})),
		]
			.map((entry) => JSON.stringify(entry))
			.join("\n"),
	);
	const results = ["kept", "partial", "extra"].map((toolCallId) => {
		const data = { turnRecordId: turn.id, toolName: "read", toolCallId };
		deps.events.create({ instanceId, eventType: "pi.tool.call", data });
		return deps.events.create({
			instanceId,
			eventType: "pi.tool.result",
			data: { ...data, result: `recorded ${toolCallId}` },
		});
	});
	deps.events.create({
		instanceId,
		eventType: "pi.stream.delta",
		data: {
			turnRecordId: turn.id,
			streamType: "thinking",
			text: "unredacted delta",
		},
	});

	const reader = new ProcessInspectionReader(deps);
	const trace = await reader.trace(instanceId, turn.id, {
		itemId: `event:${results[0].eventSequence}`,
	});
	expect(trace?.target).toEqual({ state: "available", itemId: "entry:result" });
	expect(trace?.messages.find((m) => m.id === "entry:result")?.truncated).toBe(true);
	expect(trace?.events.map((event) => event.data.toolCallId)).toEqual([
		"partial",
		"extra",
		"extra",
	]);
	expect(trace?.reasoning.toolCalls.map((tool) => tool.resultText)).toEqual([
		"recorded partial",
		"recorded extra",
	]);
	const reasoning = (await reader.reasoning(instanceId, turn.id))?.reasoning;
	expect(reasoning?.assistant.text).toBe("Retained answer");
	expect(reasoning?.toolCalls.map((tool) => tool.resultText)).toEqual([
		"[REDACTED]",
		"recorded partial",
		"recorded extra",
	]);
	expect(reasoning?.toolCalls[0].truncated).toBe(true);
	expect(JSON.stringify([trace, reasoning])).not.toMatch(
		/recorded kept|private details|unredacted delta/,
	);

	if (!turn.turnStartRecordId) throw new Error("Expected an accepted turn start");
	deps.executionInspections.append({
		version: 1,
		id: "calls-link",
		instanceId,
		turnRecordId: turn.id,
		startRecordId: turn.turnStartRecordId,
		workerLeaseId: leaseId,
		timestamp: turn.startedAt,
		fact: { kind: "entry_link", entryId: "calls", piTurnId: "pi-calls", role: "assistant" },
	});
	deps.events.create({
		instanceId,
		eventType: "pi.stream.delta",
		data: {
			turnRecordId: turn.id,
			workerLeaseId: leaseId,
			turnId: "pi-other",
			streamType: "thinking",
			text: "separate stream",
		},
	});
	const linked = await reader.trace(instanceId, turn.id);
	expect(linked?.reasoning.assistant.thinking).toBe("separate stream");
	expect(JSON.stringify(linked)).not.toContain("unredacted delta");
	const linkedReasoning = await reader.reasoning(instanceId, turn.id);
	expect(linkedReasoning?.reasoning.assistant.thinking).toBe("[Reasoning redacted]separate stream");
	expect(JSON.stringify(linkedReasoning)).not.toContain("unredacted delta");
});

it.each([
	"succeeded",
	"failed",
] as const)("protects unassigned legacy results in a %s execution", async (status) => {
	const { deps, source } = fixture;
	const { process, turn } = createRunningTurn();
	const instanceId = process.id;
	deps.turnRecords.update(turn.id, {
		status,
		resultPiEntryId: status === "succeeded" ? "answer" : null,
		endedAt: turn.startedAt,
	});
	const timestamp = turn.startedAt;
	await source.writeSnapshot(
		instanceId,
		[
			{ type: "session", version: 3, id: "session", timestamp, cwd: "/tmp" },
			{
				type: "message",
				id: "attempt",
				parentId: null,
				timestamp,
				message: {
					role: "assistant",
					content: [{ type: "thinking", thinking: "", redacted: true }],
				},
			},
			{
				type: "message",
				id: "protected",
				parentId: "attempt",
				timestamp,
				message: {
					role: "toolResult",
					toolCallId: "protected",
					toolName: "read",
					content: "[REDACTED]",
					details: { truncated: true },
				},
			},
			{
				type: "message",
				id: "answer",
				parentId: "protected",
				timestamp,
				message: { role: "assistant", content: "Answer" },
			},
		]
			.map((entry) => JSON.stringify(entry))
			.join("\n"),
	);
	deps.events.create({
		instanceId,
		eventType: "pi.stream.delta",
		data: { turnRecordId: turn.id, streamType: "thinking", text: "sensitive delta" },
	});
	const result = (toolCallId: string, value: string) =>
		deps.events.create({
			instanceId,
			eventType: "pi.tool.result",
			data: { turnRecordId: turn.id, toolName: "read", toolCallId, result: value },
		});
	const hidden = result("protected", "sensitive result");
	const visible = result("different", "Public result");
	const reader = new ProcessInspectionReader(deps);
	const trace = await reader.trace(instanceId, turn.id, {
		itemId: `event:${hidden.eventSequence}`,
	});
	expect(trace?.target?.state).toBe("unavailable");
	expect(trace?.messages.map((message) => message.id)).toEqual(
		status === "succeeded" ? ["entry:answer"] : [],
	);
	expect(trace?.unassignedMessages).toMatchObject(
		status === "succeeded"
			? [
					{ id: "entry:attempt", aliases: [] },
					{ id: "entry:protected", aliases: [], truncated: true },
				]
			: [],
	);
	expect(trace?.events.map((event) => event.id)).toEqual([visible.id]);
	expect(trace?.reasoning.toolCalls.map((tool) => tool.resultText)).toEqual(["Public result"]);
	expect(JSON.stringify(trace)).not.toContain("sensitive");
});

it("opens inspection summary without reading sessions or immutable content", async () => {
	const { deps } = fixture;
	const process = deps.processes.create({
		processId: "ticket_issue_process",
		stateJson: createStructuralStateJson(),
	});
	const turn = deps.seedAcceptedTurn({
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

it("keeps startup and context links process-wide while paging retained evidence by owner", async () => {
	const { deps, db, source } = fixture;
	const { id: instanceId } = createWaitingReviewProcess();
	const at = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
	const lease = deps.leases.create({ instanceId, workerId: "shared", state: "idle" });
	db.$client
		.prepare("UPDATE worker_leases SET started_at = ?, connected_at = ?, ready_at = ? WHERE id = ?")
		.run(at(-3), at(-2), at(-1), lease.id);
	const records = Array.from({ length: 41 }, (_, i) => {
		const turn = { instanceId, id: `turn-${i}`, turnId: "generate_plan", turnType: "llm" } as const;
		const start = createAcceptedLlmTurnStart({ deps }, turn, lease.id);
		db.$client
			.prepare("UPDATE turn_start_records SET created_at = ? WHERE id = ?")
			.run(at(i ? i * 2 - 1 : -4), start.id);
		return deps.turnRecords.create({
			...turn,
			status: "succeeded",
			startedAt: at(i * 2),
			endedAt: at(i * 2 + 1),
			forkPiEntryId: i ? `answer-${i - 1}` : null,
			resultPiEntryId: `answer-${i}`,
			turnStartRecordId: start.id,
			acceptedWorkerLeaseId: lease.id,
		});
	});
	const [producer, consumer] = records;
	deps.executionInspections.append({
		instanceId,
		version: 1,
		id: "supplied",
		timestamp: consumer.startedAt,
		turnRecordId: consumer.id,
		startRecordId: `tsr_${consumer.id}`,
		workerLeaseId: lease.id,
		fact: {
			kind: "supplied_context",
			origin: {
				pathType: "primary",
				contextMode: "full",
				startTarget: { kind: "entry", entryId: "answer-0" },
				forkPiEntryId: "answer-0",
			},
			products: [
				{
					name: "plan",
					producerTurnRecordId: producer.id,
					entryId: "answer-0",
					content: { state: "recorded", value: "private plan" },
				},
			],
		},
	});
	deps.turnAnnotations.create({
		instanceId,
		annotationType: "turn_milestone",
		references: [{ kind: "turn_record", turnRecordId: producer.id, role: "subject" }],
		// Written later than the page boundary, still owned by the earlier execution.
		createdAt: at(4),
		payload: { resultSummary: "Saved plan", event: { private: "raw event" } },
	});
	const note = deps.inputs.create({
		instanceId,
		sequence: 1,
		bodyMarkdown: "Earlier note",
		source: "app_steer",
		kind: "instruction",
	});
	db.$client.prepare("UPDATE process_inputs SET received_at = ? WHERE id = ?").run(at(1), note.id);
	const entries = [
		{ type: "session", version: 3, id: "session", timestamp: at(0), cwd: "/tmp" },
		...records.map((record) => ({
			type: "message",
			id: record.resultPiEntryId,
			parentId: record.forkPiEntryId,
			timestamp: record.endedAt,
			message: { role: "assistant", content: [{ type: "text", text: `Result for ${record.id}` }] },
		})),
	];
	await createProjectedSessionSnapshotStore(source, deps).writeSnapshot(
		instanceId,
		entries.map((entry) => JSON.stringify(entry)).join("\n"),
	);

	const assembler = new ProcessUiSnapshotAssembler(deps);
	const current = await assembler.assemble(instanceId);
	expect(current?.startup.attempts).toMatchObject([
		{ startRecordId: producer.turnStartRecordId, status: "succeeded" },
	]);
	expect(current?.timeline.history?.beforeTurnRecordId).toBe(consumer.id);
	expect(current?.timeline.inputs).toEqual([]);
	expect(current?.primaryPath.turnAnnotations).toEqual([]);
	expect(Object.keys(current?.timeline.tracePreviewsByTurnRecordId ?? {})).toEqual(
		records.slice(1).map((record) => record.id),
	);
	expect(current?.instanceTree.partial).toBe(true);
	expect(JSON.stringify(current)).not.toMatch(/raw event|private plan|Earlier note/);

	const earlier = assembler.history(instanceId, consumer.id);
	expect(earlier?.timeline.turns).toMatchObject([{ id: producer.id, resultSummary: "Saved plan" }]);
	expect(earlier?.timeline.inputs).toMatchObject([{ id: note.id }]);
	expect(Object.keys(earlier?.timeline.tracePreviewsByTurnRecordId ?? {})).toEqual([producer.id]);
	expect(earlier?.primaryPath.throughEventSequence).toBe(current?.primaryPath.throughEventSequence);
	expect(earlier).not.toHaveProperty("startup");
	expect(earlier).not.toHaveProperty("instanceTree");
	expect((await assembler.assemble(instanceId, consumer.id))?.startup).toEqual(current?.startup);
	expect(assembler.history(createWaitingReviewProcess().id, consumer.id)).toBeNull();

	const map = new ProcessInspectionReader(deps).contextMap(instanceId);
	expect(map?.edges.filter((edge) => edge.hasContext)).toHaveLength(40);
	expect(map?.edges).toContainEqual(
		expect.objectContaining({
			sourceNodeId: producer.id,
			targetNodeId: consumer.id,
			productLabels: ["plan"],
		}),
	);
	expect(JSON.stringify(map)).not.toContain("private plan");
});

it("reads frozen labels for mapped attempts only on their page, without reading frozen inputs and results", async () => {
	const { deps, db } = fixture;
	const { id: instanceId } = createWaitingReviewProcess();
	const run = deps.mappedRuns.create({
		id: "frozen",
		instanceId,
		turnId: "generate_plan",
		status: "completed",
		items: Array.from({ length: 200 }, (_, itemIndex) => ({
			itemIndex,
			itemKey: String(itemIndex),
			label: `Plan ${itemIndex}`,
			itemJson: '{"unneeded":true}',
		})),
	});
	for (const status of ["failed", "succeeded"] as const) {
		createAcceptedWorkerTurn(
			{ deps },
			{
				instanceId,
				status,
				turnId: "generate_plan",
				startedAt: "2026-01-01T00:00:00Z",
				iteration: { runId: run.id, itemKey: "137", itemIndex: 137 },
			},
		);
	}
	for (let i = 0; i < 40; i++)
		deps.turnRecords.create({
			instanceId,
			turnId: "plan_review",
			turnType: "human",
			status: "succeeded",
			startedAt: "2026-02-01T00:00:00Z",
		});
	const assembler = new ProcessUiSnapshotAssembler(deps);
	let allowLabels = false;
	db.$client.setAuthorizer((action, table, column) => {
		if (action !== sqlite.SQLITE_READ || !table?.startsWith("mapped_llm_")) return sqlite.SQLITE_OK;
		return allowLabels && column !== "item_json" && column !== "result_json"
			? sqlite.SQLITE_OK
			: sqlite.SQLITE_DENY;
	});
	const recent = await assembler.assemble(instanceId);
	const cursor = recent?.timeline.history?.beforeTurnRecordId;
	if (!cursor) throw new Error("Expected an earlier page");
	allowLabels = true;
	const earlier = assembler.history(instanceId, cursor);
	expect(earlier?.timeline.turns.map((turn) => turn.iteration)).toEqual([
		{ runId: "frozen", itemKey: "137", index: 137, count: 200, label: "Plan 137" },
		{ runId: "frozen", itemKey: "137", index: 137, count: 200, label: "Plan 137" },
	]);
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
		const record = {
			id: `trn_page_${String(i).padStart(4, "0")}`,
			instanceId: process.id,
			turnId: "plan_review",
			status: "succeeded" as const,
			startedAt,
			endedAt: startedAt,
		};
		const turn =
			i === 0
				? deps.seedAcceptedTurn({ ...record, turnType: "automatic" })
				: deps.turnRecords.create({ ...record, turnType: "human" });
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

	const tiedAt = new Date(Date.UTC(2026, 0, 1, 0, 0, 13)).toISOString();
	const note = deps.inputs.create({
		instanceId: process.id,
		sequence: 1,
		source: "app_steer",
		kind: "instruction",
		bodyMarkdown: "At the page boundary",
	});
	db.$client.prepare("UPDATE process_inputs SET received_at = ? WHERE id = ?").run(tiedAt, note.id);
	deps.leafOutcomeSnapshots.create({
		instanceId: process.id,
		leafEntryId: "unowned",
		anchoredAt: tiedAt,
		status: "ready",
	});
	deps.leafOutcomeSnapshots.create({
		instanceId: process.id,
		leafEntryId: "owned",
		turnRecordId: ids[40],
		anchoredAt: tiedAt,
		status: "ready",
	});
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
	const notes: string[] = [];
	const leaves: string[] = [];
	while (page?.timeline.history?.beforeTurnRecordId) {
		page = await assembler.assemble(process.id, page.timeline.history.beforeTurnRecordId);
		for (const input of page?.timeline.inputs ?? []) notes.push(input.id);
		for (const leaf of page?.leafOutcomeSnapshots ?? []) {
			leaves.push(leaf.leafEntryId);
			if (leaf.turnRecordId)
				expect(page?.timeline.turns.some((turn) => turn.id === leaf.turnRecordId)).toBe(true);
		}
		for (const turn of page?.timeline.turns ?? []) {
			expect(seen.has(turn.id)).toBe(false);
			seen.add(turn.id);
		}
	}
	expect(notes).toEqual([note.id]);
	expect(leaves).toEqual(["unowned", "owned"]);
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
