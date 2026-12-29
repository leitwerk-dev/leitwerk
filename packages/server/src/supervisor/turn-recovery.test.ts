import { describe, expect, it, vi } from "vitest";
import { createFakeWorkerSupervisor } from "../test-helpers/fake-worker-supervisor.js";
import { createOwnedTestDeps } from "../test-helpers/owned-test-deps.js";
import { createRecoveryBackoff } from "./recovery-backoff.js";
import { decideRecovery } from "./turn-recovery.js";

function setup() {
	const deps = createOwnedTestDeps();
	const { id } = deps.processes.create({
		processId: "fixture",
		lifecycleStatus: "active",
		selectedTurnId: "review",
	});
	const turn = deps.turnRecords.create({
		instanceId: id,
		turnId: "review",
		turnType: "llm",
		status: "running",
	});
	const identity = { turnRecordId: turn.id, resultPiEntryId: "result", digest: "a".repeat(64) };
	const decide = (
		operation: Parameters<typeof decideRecovery>[2]["operation"],
		requestId: string,
		now = 0,
		extra: Partial<Parameters<typeof decideRecovery>[2]> = {},
	) => decideRecovery(deps, id, { ...identity, operation, requestId, ...extra }, now, () => 0.5);
	const event = (eventType: string, extra: Record<string, unknown> = {}) =>
		deps.events.create({ instanceId: id, eventType, data: { ...identity, ...extra } });
	return {
		deps,
		id,
		turn,
		decide,
		event,
		history: () => deps.events.listByTurnRecord(id, turn.id),
	};
}

describe("persistent recovery authorization", () => {
	it("keeps a planned handoff reserved when cleanup outlasts the deadline", async ({
		onTestFinished,
	}) => {
		const { deps, id, turn, decide } = setup();
		const clock = vi.spyOn(Date, "now").mockReturnValue(0);
		onTestFinished(() => {
			clock.mockRestore();
		});
		const workers = createFakeWorkerSupervisor([id], { stopWorker: () => {} });
		const backoff = createRecoveryBackoff(deps, () => workers, vi.fn());
		decide("completion", "done");
		decide("snapshot", "upload", 0, { retryAfterMs: 30000 });
		expect(backoff.defer(id, turn.id, workers.getWorker(id)?.workerId)).toBe(true);
		expect(workers.stopCalls).toEqual([{ instanceId: id, reason: "recovery_backoff" }]);
		clock.mockReturnValue(31000);
		backoff.tick();
		expect(workers.spawnCalls).toEqual([]);
		expect(backoff.defer(id, turn.id)).toBe(true);
		await workers.detachAll("exited");
		backoff.tick();
		backoff.tick();
		expect(workers.spawnCalls).toEqual([id]);
		expect(backoff.defer(id, turn.id)).toBe(false);
	});

	it("reserves once across lost replies and denies a fourth persistence retry", () => {
		const { decide, history } = setup();
		expect(decide("completion", "initial").decision).toBe("allow");
		expect(decide("inference", "wrong").decision).toBe("park");
		for (let i = 0; i < 500; i++)
			expect(decide("snapshot", `try${i}`, 0, { status: 500 })).toMatchObject({
				decision: "wait",
				delayMs: 5000,
			});
		expect(decide("snapshot", "replacement", 5000).decision).toBe("allow");
		expect(decide("snapshot", "replacement", 5001).decision).toBe("allow");
		expect(decide("snapshot", "second", 6000).delayMs).toBe(30000);
		expect(decide("snapshot", "second", 36000).decision).toBe("allow");
		expect(decide("snapshot", "third", 37000).delayMs).toBe(120000);
		expect(decide("snapshot", "third", 157000).decision).toBe("allow");
		expect(decide("snapshot", "fourth", 160000).reason).toBe("budget_exhausted");
		expect(history().filter((e) => e.eventType === "recovery.started")).toHaveLength(3);
	});
	it("does not let a replacement bypass persistence backoff or a permanent error", () => {
		const { decide } = setup();
		expect(decide("completion", "original").decision).toBe("allow");
		expect(decide("completion", "original").decision).toBe("allow");
		expect(decide("snapshot", "retry", 0, { status: 500 }).delayMs).toBe(5000);
		expect(decide("completion", "replacement", 1000).delayMs).toBe(4000);
		expect(decide("completion", "replacement", 5000).decision).toBe("allow");
		expect(decide("snapshot", "denied", 6000, { status: 413 }).decision).toBe("park");
		expect(decide("completion", "another", 7000).decision).toBe("park");
	});
	it("bounds all operations together, including the preceding startup retries", () => {
		const { decide, event } = setup();
		event("turn.recovery_enabled", { startupRetries: 1 });
		for (let i = 0; i < 3; i++) expect(decide("correction", `fix-${i}`).decision).toBe("allow");
		expect(decide("inference", "resume").decision).toBe("wait");
		expect(decide("inference", "resume", 30000).decision).toBe("allow");
		decide("completion", "done");
		for (let i = 0; i < 3; i++) {
			const key = `persist-${i}`;
			const delay = decide("snapshot", key).delayMs;
			expect(decide("snapshot", key, delay).decision).toBe("allow");
		}
		expect(decide("terminal", "ack-again").reason).toBe("budget_exhausted");
	});

	it("requires current recovery evidence and respects Pi inference limits", () => {
		const { decide, event } = setup();
		expect(decide("inference", "legacy").reason).toBe("manual_recovery_required");
		event("turn.recovery_enabled");
		expect(decide("inference", "interrupted").delayMs).toBe(30000);
		expect(decide("inference", "interrupted", 30000).decision).toBe("allow");
		expect(decide("inference", "replaced", 30001).reason).toBe("budget_exhausted");
	});
	it("parks an unrepresentable retry deadline without scheduling an unwakeable turn", () => {
		const { decide, history } = setup();
		decide("completion", "done");
		expect(decide("snapshot", "delayed", 0, { status: 429, retryAfterMs: 1e17 })).toMatchObject({
			decision: "park",
			reason: "invalid_deadline",
		});
		expect(history().some((e) => e.eventType === "recovery.scheduled")).toBe(false);
	});
	it("honors provider deadlines, Stop and explicit operator resumption", () => {
		const { decide, event } = setup();
		decide("completion", "done");
		expect(decide("snapshot", "delayed", 0, { status: 429, retryAfterMs: 12000 }).delayMs).toBe(
			12000,
		);
		event("turn_abort_requested");
		expect(decide("snapshot", "delayed", 12001).reason).toBe("stopped");
		event("recovery.resumed");
		expect(decide("snapshot", "again", 13000).delayMs).toBe(5000);
	});
	it("charges the pending terminal attempt before a replacement resends a committed snapshot", () => {
		const { decide, event, history } = setup();
		decide("completion", "initial");
		event("turn.snapshot_committed");
		expect(decide("terminal", "lost", 0, { retryAfterMs: 30000 }).delayMs).toBe(30000);
		expect(decide("completion", "replacement", 29999)).toMatchObject({
			decision: "wait",
			delayMs: 1,
		});
		expect(decide("completion", "replacement", 30000).decision).toBe("committed");
		expect(decide("completion", "replacement", 30001).decision).toBe("committed");
		expect(history().filter((e) => e.eventType === "recovery.started")).toHaveLength(1);
	});

	it("distinguishes an exact commit from conflicting evidence", () => {
		const { decide, event } = setup();
		decide("completion", "done");
		event("turn.snapshot_committed");
		expect(decide("snapshot", "lost").decision).toBe("committed");
		expect(decide("completion", "different", 0, { digest: "b".repeat(64) }).reason).toBe(
			"completion_conflict",
		);
	});
	it.each([401, 403, 413])("blocks permanent HTTP %i without spending retries", (status) => {
		const { decide, history } = setup();
		decide("completion", "done");
		expect(decide("snapshot", "blocked", 0, { status }).reason).toBe("permanent_failure");
		expect(history().some((e) => e.eventType === "recovery.scheduled")).toBe(false);
	});
});
