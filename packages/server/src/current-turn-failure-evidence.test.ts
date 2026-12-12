import { describe, expect, it } from "vitest";
import { inspectCurrentTurnFailure } from "./current-turn-failure-evidence.js";
import { createOwnedTestDeps } from "./test-helpers/owned-test-deps.js";

describe("inspectCurrentTurnFailure", () => {
	it.each([
		["turn.prepared", { data: {} }],
		["worker.trace", { code: "turn.prompt_started" }],
		["pi.stream.delta", {}],
	])("rejects current failure evidence after %s", (eventType, data) => {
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
			turnId: "repair_turn",
			errorSummary: "Turn 'repair_turn' preparation superseded: stale",
			failureCode: "preparation_superseded",
		});

		deps.events.create({
			instanceId: process.id,
			eventType,
			data: { turnRecordId: "trn_1", ...data },
		});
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
