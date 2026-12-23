import { describe, expect, it } from "vitest";
import {
	inspectCurrentStartupFailure,
	inspectCurrentTurnFailure,
} from "./current-turn-failure-evidence.js";
import { createOwnedTestDeps } from "./test-helpers/owned-test-deps.js";

it("offers recovery only for the current unaccepted bootstrap failure", () => {
	const deps = createOwnedTestDeps();
	const process = deps.processes.create({
		processId: "sample_process",
		selectedTurnId: "repair",
		lifecycleStatus: "error",
	});
	const start = deps.turnStarts.create({
		id: "tsr_1",
		instanceId: process.id,
		turnId: "repair",
		turnType: "llm",
		proposedTurnRecordId: "trn_1",
		startKind: "selected_turn",
		state: {
			kind: "bootstrap_failed",
			start: { kind: "llm", modelProfileId: "m1", providerOptions: {} },
			failedWorkerLeaseId: null,
			code: "provider_startup_transient",
			safeSummary: "unavailable",
		},
	});
	expect(inspectCurrentStartupFailure(deps, process.id)).toBeNull();
	expect(deps.turnStarts.listCurrentBootstrapFailures("sample_process")).toEqual([]);
	deps.processes.update(process.id, { currentExecution: { kind: "worker_start", id: start.id } });
	expect(deps.turnStarts.listCurrentBootstrapFailures("another_process")).toEqual([]);
	expect(deps.turnStarts.listCurrentBootstrapFailures("sample_process")).toEqual([
		{ instanceId: process.id, turnId: "repair", startRecordId: start.id },
	]);
	expect(inspectCurrentStartupFailure(deps, process.id)).toEqual({
		startRecordId: start.id,
		turnId: "repair",
		code: "provider_startup_transient",
		episodeStartedAt: start.createdAt,
		automaticRetry: expect.objectContaining({ starts: 1, maxStarts: 3, status: "waiting" }),
	});
	deps.processes.update(process.id, { lifecycleStatus: "active" });
	expect(deps.turnStarts.listCurrentBootstrapFailures("sample_process")).toEqual([]);
	expect(inspectCurrentStartupFailure(deps, process.id)).toBeNull();
});

describe("inspectCurrentTurnFailure", () => {
	it.each([
		["turn.prepared", { data: {} }],
		["worker.trace", { code: "turn.prompt_started" }],
		["pi.stream.delta", {}],
	])("classifies the current failure as execution after %s", (eventType, data) => {
		const deps = createOwnedTestDeps();
		const process = deps.processes.create({
			processId: "sample_process",
			paramsJson: "{}",
			stateJson: "{}",
			selectedTurnId: "repair_turn",
			lifecycleStatus: "error",
		});
		const lease = deps.leases.create({ instanceId: process.id, workerId: "w1", state: "exited" });
		const start = deps.turnStarts.create({
			id: "tsr_1",
			instanceId: process.id,
			turnId: "repair_turn",
			turnType: "llm",
			proposedTurnRecordId: "trn_1",
			startKind: "selected_turn",
			state: {
				kind: "accepted",
				start: { kind: "llm", modelProfileId: "m1", providerOptions: {} },
				turnRecordId: "trn_1",
				acceptedWorkerLeaseId: lease.id,
			},
		});
		deps.turnRecords.create({
			id: "trn_1",
			instanceId: process.id,
			turnId: "repair_turn",
			turnType: "llm",
			turnStartRecordId: start.id,
			acceptedWorkerLeaseId: lease.id,
			status: "failed",
			pathType: "primary",
			attemptNumber: 2,
			errorSummary: "Turn 'repair_turn' preparation superseded: stale",
			errorClass: "infrastructure",
		});
		deps.processes.update(process.id, {
			currentExecution: { kind: "worker_start", id: start.id },
		});
		deps.events.create({
			instanceId: process.id,
			eventType: "turn_failed",
			data: {
				turnRecordId: "trn_1",
				turnId: "repair_turn",
				turnType: "llm",
				errorSummary: "Turn 'repair_turn' preparation superseded: stale",
				errorClass: "infrastructure",
				failureCode: "preparation_superseded",
				failureDetails: { reason: "pipeline_not_failed" },
			},
		});

		expect(inspectCurrentTurnFailure(deps, process.id)).toEqual({
			startRecordId: "tsr_1",
			phase: "preparation",
			turnId: "repair_turn",
			errorSummary: "Turn 'repair_turn' preparation superseded: stale",
			failureCode: "preparation_superseded",
		});
		expect(inspectCurrentStartupFailure(deps, process.id)).toBeNull();

		deps.events.create({
			instanceId: process.id,
			eventType,
			data: { turnRecordId: "trn_1", ...data },
		});
		expect(inspectCurrentTurnFailure(deps, process.id)).toMatchObject({
			phase: "execution",
			failureCode: null,
		});
		deps.processes.update(process.id, { selectedTurnId: "different_turn" });
		expect(inspectCurrentTurnFailure(deps, process.id)).toBeNull();
	});

	it("returns null when the process is not parked on an accepted failed turn", () => {
		const deps = createOwnedTestDeps();
		const process = deps.processes.create({
			processId: "sample_process",
			paramsJson: "{}",
			stateJson: "{}",
			selectedTurnId: "deliver_turn",
			lifecycleStatus: "waiting",
		});
		expect(inspectCurrentTurnFailure(deps, process.id)).toBeNull();
	});
});
