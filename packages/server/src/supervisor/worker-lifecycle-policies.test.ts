import type { ProcessInput, ProcessInstance, WorkerLease } from "@leitwerk-dev/domain";
import { describe, expect, it } from "vitest";
import { createOwnedTestDeps as createTestDeps } from "../test-helpers/owned-test-deps.js";
import {
	checkWorkerApiCompatibility,
	decideIdleWorkerStop,
	resolveAcceptedTurnStartReplay,
} from "./worker-lifecycle-policies.js";

describe("checkWorkerApiCompatibility", () => {
	it("accepts matching API versions", () => {
		expect(
			checkWorkerApiCompatibility(
				{ version: "0.1.0", apiVersion: "2026-06-23", capabilities: [] },
				"2026-06-23",
			),
		).toEqual({ ok: true });
	});

	it("accepts legacy hello payloads that do not report an API version", () => {
		expect(
			checkWorkerApiCompatibility({ version: "0.1.0", capabilities: [] }, "2026-06-23"),
		).toEqual({ ok: true });
	});

	it("rejects missing API versions when container runners require fail-fast compatibility", () => {
		expect(
			checkWorkerApiCompatibility({ version: "0.1.0", capabilities: [] }, "2026-06-23", {
				requireApiVersion: true,
			}),
		).toEqual({
			ok: false,
			error:
				"Worker API version is required, but none was reported; server API version is '2026-06-23'",
		});
	});

	it("rejects mismatched API versions", () => {
		expect(
			checkWorkerApiCompatibility(
				{ version: "0.1.0", apiVersion: "old", capabilities: [] },
				"2026-06-23",
			),
		).toEqual({
			ok: false,
			error: "Worker API version 'old' is incompatible with server API version '2026-06-23'",
		});
	});
});

function setupReplay() {
	const deps = createTestDeps();
	const process = deps.processes.create({
		processId: "ticket_issue_process",
		selectedTurnId: "generate_plan",
		lifecycleStatus: "active",
	});
	const lease = deps.leases.create({
		instanceId: process.id,
		workerId: "wkr_1",
		state: "idle",
	});
	deps.turnStarts.create({
		id: "tsr_1",
		instanceId: process.id,
		turnId: "generate_plan",
		turnType: "automatic",
		proposedTurnRecordId: "trn_1",
		startKind: "selected_turn",
		recoveryTurnRecordId: null,
		continuation: null,
		state: {
			kind: "accepted",
			start: { kind: "automatic" },
			turnRecordId: "trn_1",
			acceptedWorkerLeaseId: lease.id,
		},
	});
	deps.turnRecords.create({
		id: "trn_1",
		instanceId: process.id,
		turnId: "generate_plan",
		turnType: "automatic",
		status: "running",
		attemptNumber: 1,
		parentTurnRecordId: null,
		turnStartRecordId: "tsr_1",
		acceptedWorkerLeaseId: lease.id,
		pathType: "primary",
		forkPiEntryId: null,
		resultPiEntryId: null,
		modelProfileId: null,
		turnResultMarkdown: null,
		errorSummary: null,
		errorClass: null,
		startedAt: "2026-04-14T10:00:00.000Z",
		endedAt: null,
	});
	deps.processes.update(process.id, {
		currentExecution: { kind: "worker_start", id: "tsr_1" },
	});
	return { deps, process, lease };
}

describe("resolveAcceptedTurnStartReplay", () => {
	it("replays the accepted running start to its idle owning worker", () => {
		const { deps, process } = setupReplay();

		expect(resolveAcceptedTurnStartReplay(deps, process.id, "wkr_1")).toEqual({
			startRecordId: "tsr_1",
			turnRecordId: "trn_1",
		});
	});

	it("does not replay after activation or to a different worker", () => {
		const { deps, process, lease } = setupReplay();

		expect(resolveAcceptedTurnStartReplay(deps, process.id, "wkr_other")).toBeNull();
		deps.leases.update(lease.id, { state: "busy" });
		expect(resolveAcceptedTurnStartReplay(deps, process.id, "wkr_1")).toBeNull();
	});
});

const baseLease: Pick<WorkerLease, "workerId" | "state"> = { workerId: "wkr_1", state: "idle" };
const baseProcess: Pick<ProcessInstance, "selectedTurnId" | "lifecycleStatus"> = {
	selectedTurnId: "review",
	lifecycleStatus: "waiting",
};

function idleInput(overrides: Partial<Parameters<typeof decideIdleWorkerStop>[0]> = {}) {
	return {
		idleTtlMs: 1_000,
		hasWorkerHandle: true,
		lease: baseLease,
		workerId: "wkr_1",
		process: baseProcess,
		selectedTurn: { turnType: "human" as const },
		unconsumedInputs: [],
		...overrides,
	};
}

function unconsumedInput(): Pick<ProcessInput, "consumedAt"> {
	return { consumedAt: null };
}

describe("decideIdleWorkerStop", () => {
	it("allows an idle worker to stop when no process work requires it", () => {
		expect(decideIdleWorkerStop(idleInput())).toEqual({ shouldStop: true });
	});

	it("does not stop when idle deletion is disabled", () => {
		expect(decideIdleWorkerStop(idleInput({ idleTtlMs: 0 }))).toEqual({
			shouldStop: false,
			reason: "disabled",
		});
	});

	it("does not stop a non-idle or stale worker lease", () => {
		expect(
			decideIdleWorkerStop(idleInput({ lease: { workerId: "wkr_1", state: "busy" } })),
		).toEqual({
			shouldStop: false,
			reason: "lease_not_idle",
		});
		expect(
			decideIdleWorkerStop(idleInput({ lease: { workerId: "wkr_old", state: "idle" } })),
		).toEqual({
			shouldStop: false,
			reason: "lease_not_idle",
		});
	});

	it("does not stop when queued input still needs delivery", () => {
		expect(decideIdleWorkerStop(idleInput({ unconsumedInputs: [unconsumedInput()] }))).toEqual({
			shouldStop: false,
			reason: "unconsumed_inputs",
		});
	});

	it("does not stop when the selected active turn is worker-owned", () => {
		expect(
			decideIdleWorkerStop(
				idleInput({
					process: { selectedTurnId: "implement", lifecycleStatus: "active" },
					selectedTurn: { turnType: "llm" },
				}),
			),
		).toEqual({ shouldStop: false, reason: "selected_turn_requires_worker" });
	});

	it("allows stop for terminal or waiting states even when a selected turn remains", () => {
		expect(
			decideIdleWorkerStop(
				idleInput({
					process: { selectedTurnId: "done", lifecycleStatus: "completed" },
					selectedTurn: { turnType: "automatic" },
				}),
			),
		).toEqual({ shouldStop: true });
	});
});
