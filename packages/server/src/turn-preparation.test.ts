import type { TurnStartRecord } from "@leitwerk-dev/domain";
import { describe, expect, it } from "vitest";
import { createOwnedTestDeps } from "./test-helpers/owned-test-deps.js";
import { createTestTurnStart } from "./test-helpers/process-model-fixtures.js";
import {
	normalizeTurnPreparationData,
	recordTurnPreparation,
	resolveTurnPreparation,
} from "./turn-preparation.js";

function history() {
	const deps = createOwnedTestDeps();
	const { id: instanceId } = deps.processes.create({
		processId: "test",
		selectedTurnId: "run",
		lifecycleStatus: "error",
	});
	const lease = deps.leases.create({ instanceId, workerId: "worker", state: "exited" });
	function attempt(
		id: string,
		startKind: TurnStartRecord["startKind"],
		parent?: TurnStartRecord,
		data?: unknown,
	) {
		const { state } = createTestTurnStart();
		if (state.kind !== "starting") throw new Error("Missing resolved start");
		const start = deps.turnStarts.create({
			instanceId,
			turnId: "run",
			turnType: "llm",
			proposedTurnRecordId: id,
			startKind,
			recoveryTurnRecordId: parent?.proposedTurnRecordId ?? null,
			continuation:
				startKind === "continue" || startKind === "startup_retry"
					? {
							continueFromPiEntryId: "leaf",
							continuePrompt: "continue",
							savedPrimaryLeafEntryId: null,
						}
					: null,
			state: {
				kind: "accepted",
				start: state.start,
				turnRecordId: id,
				acceptedWorkerLeaseId: lease.id,
			},
		});
		deps.turnRecords.create({
			instanceId,
			id,
			turnId: start.turnId,
			turnType: start.turnType,
			status: "failed",
			parentTurnRecordId: start.recoveryTurnRecordId,
			turnStartRecordId: start.id,
			acceptedWorkerLeaseId: lease.id,
		});
		if (data !== undefined)
			deps.events.create({
				instanceId,
				eventType: "turn.prepared",
				data: { turnRecordId: id, data },
			});
		return start;
	}
	return { attempt, resolve: (start: TurnStartRecord) => resolveTurnPreparation(start, deps) };
}

describe("LLM turn preparation checkpoints", () => {
	it("inherits the nearest JSON checkpoint only through consecutive Continue attempts", () => {
		const { attempt, resolve } = history();
		const first = attempt("first", "selected_turn", undefined, null);
		const second = attempt("second", "continue", first);
		const third = attempt("third", "startup_retry", second);
		expect(resolve(third)).toEqual({ sourceTurnRecordId: "first", data: null });
		const local = attempt("local", "continue", third, false);
		expect(resolve(local)).toEqual({ sourceTurnRecordId: "local", data: false });
		const retry = attempt("retry", "retry", local);
		expect(resolve(attempt("again", "continue", retry))).toBeUndefined();
		const prepared = attempt("prepared", "retry", retry, 0);
		expect(resolve(attempt("last", "continue", prepared))).toEqual({
			sourceTurnRecordId: "prepared",
			data: 0,
		});
	});

	it("rejects malformed, cyclic and cross-item Continue history", () => {
		const { attempt, resolve } = history();
		const first = attempt("first", "selected_turn", undefined, "private data");
		const next = attempt("next", "continue", first);
		for (const badLink of [
			{ recoveryTurnRecordId: "next" },
			{ recoveryTurnRecordId: "missing" },
			{ turnId: "another" },
			{ instanceId: "another" },
			{ iteration: { runId: "other", itemKey: "other", itemIndex: 0 } },
		])
			expect(() => resolve({ ...next, ...badLink })).toThrow(/Continue history/);
	});

	it("accepts bounded JSON data and rejects unsupported values", () => {
		expect(normalizeTurnPreparationData({ snapshot: { path: "/tmp/snapshot" } })).toEqual({
			ok: true,
			data: { snapshot: { path: "/tmp/snapshot" } },
		});
		expect(normalizeTurnPreparationData("é".repeat(32_767))).toMatchObject({ ok: true });
		expect(normalizeTurnPreparationData("é".repeat(32_768))).toEqual({ ok: false });
		expect(normalizeTurnPreparationData(undefined)).toEqual({ ok: false });
		expect(normalizeTurnPreparationData({ value: BigInt(1) })).toEqual({ ok: false });
	});

	it("persists only the first checkpoint for the current accepted attempt", () => {
		const deps = createOwnedTestDeps();
		const { id: instanceId } = deps.processes.create({
			processId: "test",
			selectedTurnId: "analyze",
			lifecycleStatus: "active",
		});
		const record = deps.turnRecords.create({ instanceId, turnId: "analyze", status: "running" });
		const current = deps.processes.getById(instanceId)?.currentExecution;
		const checkpoint = {
			instanceId,
			turnRecordId: record.id,
			data: { snapshotDir: "/tmp/snapshot" },
		};
		deps.processes.update(instanceId, { currentExecution: null });
		expect(recordTurnPreparation(deps, checkpoint)).toBe(false);
		deps.processes.update(instanceId, { currentExecution: current });
		expect(recordTurnPreparation(deps, checkpoint)).toBe(true);
		expect(recordTurnPreparation(deps, { ...checkpoint, data: "superseded" })).toBe(false);
		expect(deps.events.listByInstanceEventTypes(instanceId, ["turn.prepared"], -1)).toMatchObject([
			{ data: { turnRecordId: record.id, data: checkpoint.data } },
		]);
	});
});
