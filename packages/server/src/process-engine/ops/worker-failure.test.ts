import { createGenericFailedTurnRecoveryContext } from "@leitwerk-dev/domain";
import { describe, expect, it } from "vitest";
import { createProcessOperationCoordinator } from "../../process-operation-coordinator.js";
import { createFakeWorkerSupervisor } from "../../test-helpers/fake-worker-supervisor.js";
import { createOwnedTestDeps } from "../../test-helpers/owned-test-deps.js";
import { createDefaultTestProcessGraphRegistry } from "../../test-helpers/process-fixtures.js";
import { createTestTurnStart } from "../../test-helpers/process-model-fixtures.js";
import { createSelectedTurnStart } from "../../test-helpers/unit-deps.js";
import { createProcessEngine } from "../engine.js";

const processGraphs = createDefaultTestProcessGraphRegistry();
const recoveryContext = createGenericFailedTurnRecoveryContext();

function setup(selectedTurnId = "implement") {
	const deps = createOwnedTestDeps();
	const { id } = deps.processes.create({
		processId: "ticket_issue_process",
		selectedTurnId,
		lifecycleStatus: selectedTurnId === "plan_review" ? "waiting" : "active",
	});
	const supervisor = createFakeWorkerSupervisor([id]);
	const engine = createProcessEngine({
		...deps,
		processGraphs,
		processOperations: createProcessOperationCoordinator(),
		getSupervisor: () => supervisor,
	});
	const event = (type: string) =>
		deps.events.listByInstance(id).find((e) => e.eventType === type)?.data;
	return { deps, id, engine, supervisor, event };
}

function runningTurn() {
	const fixture = setup();
	const { deps, id } = fixture;
	const turn = deps.turnRecords.create({
		instanceId: id,
		turnId: "implement",
		status: "running",
		resultPiEntryId: "partial",
	});
	const correlation = {
		instanceId: id,
		turnId: turn.turnId,
		turnRecordId: turn.id,
		turnType: turn.turnType,
		pathType: turn.pathType,
	};
	return { ...fixture, turn, correlation };
}

describe("parking a process", () => {
	it("fences a stopped publication before a late worker outcome can advance", async () => {
		const { id, deps, engine, turn, correlation } = runningTurn();
		deps.events.create({
			instanceId: id,
			eventType: "turn.completion_recorded",
			data: { turnRecordId: turn.id, resultPiEntryId: "completed", digest: "a".repeat(64) },
		});
		expect(await engine.abortTurn(id)).toMatchObject({ ok: true });
		expect(
			await engine.recordTurnOutcome(id, {
				...correlation,
				outcome: "done",
				params: {},
				resultPiEntryId: "completed",
			}),
		).toMatchObject({ ok: false });
		expect(deps.turnRecords.getById(turn.id)).toMatchObject({
			status: "failed",
			resultPiEntryId: "completed",
		});
		expect(
			deps.events.latestByTurnRecordEventType(id, turn.id, "recovery.cancelled"),
		).not.toBeNull();
	});

	it("resumes persistence with the accepted start and original turn identity", async () => {
		const { id, deps, engine, turn, correlation } = runningTurn();
		deps.events.create({
			instanceId: id,
			eventType: "turn.completion_recorded",
			data: { turnRecordId: turn.id, resultPiEntryId: "completed", digest: "a".repeat(64) },
		});
		await engine.recordTurnFailed(id, {
			...correlation,
			errorClass: "infrastructure",
			errorSummary: "Upload failed",
			resultPiEntryId: "completed",
		});
		const result = await engine.continueFailedTurn(id, turn.id);
		expect(result).toMatchObject({
			ok: true,
			process: { lifecycleStatus: "active", currentExecution: { id: turn.turnStartRecordId } },
		});
		expect(deps.turnRecords.listByInstance(id)).toMatchObject([{ id: turn.id, status: "running" }]);
		expect(deps.events.latestByTurnRecordEventType(id, turn.id, "recovery.resumed")).not.toBeNull();
	});
	it("replaces a lost worker on the same recovery-enabled turn", async () => {
		const { id, deps, engine, turn } = runningTurn();
		deps.events.create({
			instanceId: id,
			eventType: "turn.recovery_enabled",
			data: { turnRecordId: turn.id, version: 1 },
		});
		const result = await engine.recordWorkerFailure(id, {
			errorCode: "process_exited",
			errorClass: "infrastructure",
			message: "Interrupted",
		});
		expect(result).toMatchObject({ ok: true, process: { lifecycleStatus: "active" } });
		expect(deps.turnRecords.getById(turn.id)?.status).toBe("running");
		expect(
			deps.events.latestByTurnRecordEventType(id, turn.id, "recovery.replacing_worker"),
		).not.toBeNull();
	});
	it.each([
		"implement",
		"plan_review",
	])("preserves the selected turn %s and stops the worker", async (selectedTurnId) => {
		const { id, engine, supervisor, event } = setup(selectedTurnId);
		const payload = { selectedTurnId, reason: "Session lost", errorClass: "pi_crash" } as const;
		expect(await engine.parkProcessLifecycle(id, payload)).toMatchObject({
			ok: true,
			process: { selectedTurnId, lifecycleStatus: "error" },
		});
		expect(supervisor.stopCalls).toEqual([
			{ instanceId: id, reason: `lifecycle_parked:${selectedTurnId}` },
		]);
		expect(event("lifecycle_parked")).toEqual(payload);
	});

	it("rejects stale turn selections and attempt IDs without disturbing the current worker", async () => {
		const { id, engine, deps, supervisor, turn, correlation } = runningTurn();
		expect(
			await engine.parkProcessLifecycle(id, { selectedTurnId: "generate_plan" }),
		).toMatchObject({
			ok: false,
			code: "stale_turn",
		});
		expect(
			await engine.recordTurnFailed(id, {
				...correlation,
				turnRecordId: "stale",
				errorSummary: "Late failure",
			}),
		).toMatchObject({
			ok: false,
			code: "stale_turn_record",
		});
		expect(
			await engine.recordTurnFailed(id, {
				...correlation,
				turnId: "generate_plan",
				errorSummary: "Wrong turn",
			}),
		).toMatchObject({ ok: false, code: "stale_turn" });
		expect(deps.processes.getById(id)?.lifecycleStatus).toBe("active");
		expect(deps.turnRecords.getById(turn.id)?.status).toBe("running");
		expect(deps.events.listByInstance(id)).toEqual([]);
		expect(supervisor.stopCalls).toEqual([]);
	});
});

describe("failure during a turn", () => {
	it.each([
		"turn",
		"worker",
	])("preserves the current attempt and continuation after a %s failure", async (source) => {
		const { id, engine, deps, event, turn, correlation } = runningTurn();
		const failure = {
			errorClass: "infrastructure",
			resultPiEntryId: "last-entry",
			recoveryContext,
		} as const;
		const errorSummary = "Disconnected";
		const result =
			source === "turn"
				? await engine.recordTurnFailed(id, { ...correlation, ...failure, errorSummary })
				: await engine.recordWorkerFailure(id, {
						...failure,
						message: errorSummary,
						errorCode: "process_exited",
					});
		expect(result).toMatchObject({
			ok: true,
			process: {
				selectedTurnId: "implement",
				lifecycleStatus: "error",
				currentExecution: { kind: "worker_start", id: turn.turnStartRecordId },
				metadata: {
					failedTurnRecovery: {
						turnRecordId: turn.id,
						strategy: "continue",
						suggestedContinuePrompt: "continue",
						failureCode: "generic_continue",
					},
				},
			},
		});
		expect(deps.turnRecords.listByInstance(id)).toMatchObject([
			{
				id: turn.id,
				status: "failed",
				errorSummary,
				errorClass: "infrastructure",
				resultPiEntryId: "last-entry",
				endedAt: expect.any(String),
			},
		]);
		expect(event("turn_failed")).toMatchObject({
			turnRecordId: turn.id,
			turnId: "implement",
			turnType: "llm",
			errorSummary,
			errorClass: "infrastructure",
		});
		if (source === "worker") {
			expect(event("lifecycle_parked")).toMatchObject({
				selectedTurnId: "implement",
				turnRecordId: turn.id,
				reason: errorSummary,
				errorCode: "process_exited",
			});
		}
	});

	it.each([
		null,
		recoveryContext,
	])("rejects drifted results even with recovery context %j", async (recoveryContext) => {
		const { id, engine, deps, turn, correlation, event } = runningTurn();
		const failureDetails = {
			operation: "prompt",
			anchorEntryId: "user-plan",
			rejectedResultEntryId: "stale",
		} as const;
		const result = await engine.recordTurnFailed(id, {
			...correlation,
			errorSummary: "Result branch drifted",
			errorClass: "infrastructure",
			resultPiEntryId: "stale",
			failureCode: "branch_drift",
			failureDetails,
			recoveryContext,
		});
		expect(result).toMatchObject({ ok: true, process: { lifecycleStatus: "error" } });
		expect(result.process?.metadata?.failedTurnRecovery).toBeUndefined();
		expect(deps.turnRecords.getById(turn.id)).toMatchObject({
			status: "failed",
			resultPiEntryId: null,
		});
		expect(event("turn_failed")).toMatchObject({
			turnRecordId: turn.id,
			failureCode: "branch_drift",
			failureDetails,
		});
	});
});

describe("worker failure before acceptance", () => {
	it("parks without fabricating a turn if the worker fails before a start exists", async () => {
		const { id, engine, deps, supervisor, event } = setup();
		const failure = { message: "Worker startup timed out", errorCode: "startup_timeout" };
		expect(await engine.recordWorkerFailure(id, failure)).toMatchObject({
			ok: true,
			process: { lifecycleStatus: "error" },
		});
		expect(event("lifecycle_parked")).toMatchObject({
			selectedTurnId: "implement",
			reason: failure.message,
			errorCode: "startup_timeout",
		});
		expect(deps.turnRecords.listByInstance(id)).toEqual([]);
		expect(supervisor.stopCalls).toEqual([
			{ instanceId: id, reason: "worker_failed:startup_timeout" },
		]);
	});

	it.each([
		"bootstrapping",
		"exited",
	])("accepts only a failure from the matching %s lease, without recording an attempt", async (state) => {
		const { id, engine, deps, supervisor } = setup();
		const start = createSelectedTurnStart(
			deps,
			createTestTurnStart({ instanceId: id, turnId: "implement" }),
		);
		const lease = deps.leases.create({
			instanceId: id,
			workerId: "worker",
			state: "bootstrapping",
			turnStartRecordId: start.id,
		});
		const failure = { message: "Worker exited during bootstrap", errorCode: "process_exited" };
		expect(
			await engine.recordWorkerFailure(id, { ...failure, workerLeaseId: "old" }),
		).toMatchObject({ ok: true, process: { lifecycleStatus: "active" } });
		expect(deps.turnStarts.getById(start.id)).toEqual(start);
		expect(supervisor.stopCalls).toEqual([]);

		if (state === "exited")
			deps.leases.update(lease.id, { state: "exited", exitedAt: new Date().toISOString() });
		expect(
			await engine.recordWorkerFailure(id, { ...failure, workerLeaseId: lease.id }),
		).toMatchObject({ ok: true, process: { lifecycleStatus: "error" } });
		expect(deps.turnStarts.getById(start.id)?.state).toMatchObject({
			kind: "bootstrap_failed",
			failedWorkerLeaseId: lease.id,
			code: "process_exited",
		});
		expect(deps.turnRecords.listByInstance(id)).toEqual([]);
		expect(supervisor.stopCalls).toEqual([
			{ instanceId: id, reason: "worker_failed:process_exited" },
		]);
	});
});
