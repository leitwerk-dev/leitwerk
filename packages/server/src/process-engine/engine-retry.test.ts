import { ADMIN_ACTOR } from "@leitwerk-dev/domain";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createExtensionHost } from "../extensions/extension-host.js";
import { createProcessOperationCoordinator } from "../process-operation-coordinator.js";
import { createStartupRecovery } from "../supervisor/startup-recovery.js";
import { createFakeWorkerSupervisor } from "../test-helpers/fake-worker-supervisor.js";
import { createOwnedTestDeps as createTestDeps } from "../test-helpers/owned-test-deps.js";
import {
	createFixtureAutomaticTurn,
	createFixtureProcess,
	createProcessGraphRegistry,
} from "../test-helpers/process-fixtures.js";
import { createSelectedTurnStart } from "../test-helpers/unit-deps.js";
import { createProcessEngine } from "./engine.js";

function setup(kind: "bootstrap_failed" | "preparation_failed" = "bootstrap_failed") {
	const deps = createTestDeps();
	const processGraphs = createProcessGraphRegistry([
		createFixtureProcess({
			id: "retry_fixture",
			entry: "assess",
			turns: { assess: createFixtureAutomaticTurn() },
		}),
	]);
	const supervisor = createFakeWorkerSupervisor();
	const processOperations = createProcessOperationCoordinator();
	const engineDeps = {
		...deps,
		processGraphs,
		extensionHost: createExtensionHost(),
		processOperations,
		getSupervisor: () => supervisor,
	};
	const engine = createProcessEngine(engineDeps);
	const process = deps.processes.create({
		processId: "retry_fixture",
		selectedTurnId: "assess",
		lifecycleStatus: "error",
	});
	const start = createSelectedTurnStart(deps, {
		id: "tsr_failed",
		instanceId: process.id,
		turnId: "assess",
		turnType: "automatic",
		proposedTurnRecordId: "trn_unaccepted",
		state:
			kind === "bootstrap_failed"
				? {
						kind,
						start: { kind: "automatic" },
						failedWorkerLeaseId: null,
						code: "startup_timeout",
						safeSummary: "Worker startup timed out",
					}
				: {
						kind,
						requestedModelProfileId: null,
						providerOptions: {},
						code: "model_unavailable",
						safeSummary: "Start preparation unavailable",
					},
	});
	const currentProcess = () => {
		const current = deps.processes.getById(process.id);
		if (!current) throw new Error("Expected a persisted process");
		return current;
	};
	const currentStart = () => {
		const execution = currentProcess().currentExecution;
		const start = execution?.kind === "worker_start" ? deps.turnStarts.getById(execution.id) : null;
		if (!start) throw new Error("Expected a current startup record");
		return start;
	};
	return {
		deps,
		process,
		start,
		engine,
		engineDeps,
		supervisor,
		processOperations,
		currentStart,
		currentProcess,
	};
}

describe("generic process retry", () => {
	it("restarts an unaccepted automatic turn without consuming an attempt", async () => {
		const s = setup();
		expect(await s.engine.retryProcess(s.process.id, { actor: ADMIN_ACTOR })).toMatchObject({
			ok: true,
			process: { lifecycleStatus: "active", selectedTurnId: "assess" },
		});
		expect(s.currentStart()).toMatchObject({
			startKind: "startup_retry",
			state: { kind: "starting", start: { kind: "automatic" } },
		});
		expect(s.currentStart()?.id).not.toBe(s.start.id);
		expect(s.deps.turnRecords.listByInstance(s.process.id)).toEqual([]);
		expect(s.supervisor.spawnCalls).toEqual([s.process.id]);
		expect(s.deps.events.listByInstance(s.process.id)).toContainEqual(
			expect.objectContaining({
				eventType: "startup_retry_scheduled",
				data: expect.objectContaining({ actor: ADMIN_ACTOR }),
			}),
		);
	});

	it("routes preparation failures through startup recovery", async () => {
		const s = setup("preparation_failed");
		expect(await s.engine.retryProcess(s.process.id)).toMatchObject({ ok: true });
		expect(s.currentStart()).toMatchObject({ startKind: "startup_retry" });
		expect(s.currentStart()?.id).not.toBe(s.start.id);
		expect(s.deps.turnRecords.listByInstance(s.process.id)).toEqual([]);
	});

	it("keeps a queued operator Stop authoritative over a stale startup retry", async () => {
		const s = setup();
		const gate = Promise.withResolvers<void>();
		const locked = s.processOperations.runExclusive(s.process.id, () => gate.promise);
		const stopped = s.engine.abortProcess(s.process.id);
		const retried = s.engine.retryProcess(s.process.id);
		gate.resolve();
		await locked;
		expect(await stopped).toMatchObject({ ok: true });
		expect(await retried).toMatchObject({ ok: false, code: "stale_turn_start" });
		expect(s.deps.processes.getById(s.process.id)?.lifecycleStatus).toBe("aborted");
		expect(s.deps.turnRecords.listByInstance(s.process.id)).toEqual([]);
		expect(s.supervisor.spawnCalls).toEqual([]);
	});

	it("retains accepted failed-turn retry lineage", async () => {
		const s = setup();
		const failed = s.deps.turnRecords.create({
			instanceId: s.process.id,
			turnId: "assess",
			turnType: "automatic",
			status: "failed",
		});
		expect(await s.engine.retryProcess(s.process.id)).toMatchObject({ ok: true });
		expect(s.currentStart()).toMatchObject({
			startKind: "retry",
			recoveryTurnRecordId: failed.id,
			state: { kind: "starting" },
		});
		expect(s.deps.turnRecords.listByInstance(s.process.id)).toHaveLength(1);
		expect(s.supervisor.spawnCalls).toEqual([s.process.id]);
	});
});

afterEach(() => vi.useRealTimers());

describe("automatic startup recovery", () => {
	it("drains pending eligibility checks without retrying during shutdown", async () => {
		vi.useFakeTimers();
		const s = setup();
		const recovery = createStartupRecovery(s.deps, s.engine);
		const eligible = Promise.withResolvers<boolean>();
		const check = vi.fn(() => eligible.promise);
		recovery.eligibility.register(s.process.processId, check);
		vi.advanceTimersByTime(10_000);
		recovery.tick();
		const closed = vi.fn();
		const stopping = recovery.stop().then(closed);
		await vi.advanceTimersByTimeAsync(0);
		expect(closed).not.toHaveBeenCalled();
		eligible.resolve(true);
		await stopping;
		recovery.tick();
		expect(check).toHaveBeenCalledOnce();
		expect(s.currentStart().id).toBe(s.start.id);
		expect(s.supervisor.spawnCalls).toEqual([]);
	});

	it("rechecks registered eligibility when a failed startup becomes due", async () => {
		vi.useFakeTimers();
		const s = setup();
		const recovery = createStartupRecovery(s.deps, s.engine);
		let eligible = true;
		expect(recovery.relevant(s.currentProcess())).toBeUndefined();
		recovery.eligibility.register(s.process.processId, async () => eligible);
		recovery.tick();
		await vi.advanceTimersByTimeAsync(0);
		expect(s.currentStart().state.automaticRetry?.nextRetryAt).toEqual(expect.any(String));
		vi.advanceTimersByTime(10_000);
		eligible = false;
		recovery.tick();
		await vi.advanceTimersByTimeAsync(0);
		expect(s.supervisor.spawnCalls).toEqual([]);
		eligible = true;
		recovery.tick();
		await vi.advanceTimersByTimeAsync(0);
		expect(s.supervisor.spawnCalls).toEqual([s.process.id]);
	});

	it("does not fall back to an observation when the registered check rejects", async () => {
		vi.useFakeTimers();
		const s = setup();
		const recovery = createStartupRecovery(s.deps, s.engine);
		vi.advanceTimersByTime(10_000);
		recovery.eligibility.register(s.process.processId, async () => {
			throw new Error("Source unavailable");
		});
		recovery.eligibility.observe(s.process.id, s.start.id, {
			observation: { expected: s.currentProcess() },
		});
		recovery.tick();
		await vi.advanceTimersByTimeAsync(0);
		expect(s.currentStart().id).toBe(s.start.id);
		expect(s.supervisor.spawnCalls).toEqual([]);
		await expect(recovery.relevant(s.currentProcess())).rejects.toThrow("Source unavailable");
	});

	it("requires fresh eligibility after a rejected retry even when the model recovers", async () => {
		vi.useFakeTimers();
		const s = setup();
		vi.advanceTimersByTime(10_000);
		const recovery = createStartupRecovery(s.deps, s.engine);
		const observe = () =>
			recovery.eligibility.observe(s.process.id, s.start.id, {
				observation: { expected: s.currentProcess() },
			});
		vi.spyOn(s.engine, "retryStartupAutomatically").mockResolvedValueOnce({
			ok: false,
			code: "model_unavailable",
			message: "Model unavailable",
		});
		observe();
		recovery.tick();
		await vi.advanceTimersByTimeAsync(5000);
		recovery.tick();
		await vi.advanceTimersByTimeAsync(0);
		expect(s.supervisor.spawnCalls).toEqual([]);
		observe();
		recovery.tick();
		await vi.advanceTimersByTimeAsync(0);
		expect(s.supervisor.spawnCalls).toEqual([s.process.id]);
	});

	it("does not use a pre-deadline observation to launch after the source stops reporting eligibility", async () => {
		vi.useFakeTimers();
		const s = setup();
		const recovery = createStartupRecovery(s.deps, s.engine);
		recovery.eligibility.observe(s.process.id, s.start.id, {
			observation: { expected: s.currentProcess() },
		});
		recovery.tick();
		await vi.advanceTimersByTimeAsync(0);
		expect(s.currentStart().state.automaticRetry?.nextRetryAt).toEqual(expect.any(String));
		vi.advanceTimersByTime(10_000);
		recovery.tick();
		await vi.advanceTimersByTimeAsync(0);
		expect(s.supervisor.spawnCalls).toEqual([]);
	});

	it("does not reserve a retry when the observation expires in the process queue", async () => {
		vi.useFakeTimers();
		const s = setup();
		vi.advanceTimersByTime(35_000);
		const gate = Promise.withResolvers<void>();
		const locked = s.processOperations.runExclusive(s.process.id, () => gate.promise);
		const retried = s.engine.retryStartupAutomatically(s.process.id, s.start.id, {
			observation: { expected: s.currentProcess(), expiresAt: Date.now() + 100 },
		});
		vi.advanceTimersByTime(100);
		gate.resolve();
		await locked;
		expect(await retried).toMatchObject({ ok: false, code: "observation_superseded" });
		expect(s.currentStart().id).toBe(s.start.id);
		expect(s.supervisor.spawnCalls).toEqual([]);
	});

	it("blocks a malformed null provider deadline even after the normal backoff", async () => {
		vi.useFakeTimers();
		const s = setup();
		const recover = () => s.engine.retryStartupAutomatically(s.process.id, s.currentStart().id);
		vi.advanceTimersByTime(30_000);
		expect(await recover()).toMatchObject({ data: { status: "retried" } });
		await s.engine.recordWorkerFailure(s.process.id, {
			errorCode: "provider_startup_transient",
			message: "Temporarily unavailable",
			retryAt: JSON.parse("null"),
		});
		vi.advanceTimersByTime(60_000);
		expect(await recover()).toMatchObject({ data: { status: "blocked", starts: 2 } });
		expect(s.supervisor.spawnCalls).toHaveLength(1);
	});

	it("rejects stale project and process snapshots even if the same failed start is selected", async () => {
		vi.useFakeTimers();
		const s = setup();
		vi.advanceTimersByTime(35_000);
		const expected = s.currentProcess();
		for (const observation of [
			{ expected, projectsJson: '[{"key":"changed"}]' },
			{ expected: { ...expected, stateJson: '{"stale":true}' }, projectsJson: "[]" },
		]) {
			expect(
				await s.engine.retryStartupAutomatically(s.process.id, s.start.id, { observation }),
			).toMatchObject({ ok: false, code: "observation_superseded" });
		}
		expect(s.supervisor.spawnCalls).toHaveLength(0);
	});

	it("respects a provider retry deadline after restart, then enforces the shared start limit", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-10-14T12:00:00Z"));
		const s = setup();
		const recover = () => s.engine.retryStartupAutomatically(s.process.id, s.currentStart().id);
		vi.advanceTimersByTime(30_000);
		expect(await recover()).toMatchObject({ data: { status: "retried", starts: 2 } });
		const retryAt = Date.now() + 120_000;
		await s.engine.recordWorkerFailure(s.process.id, {
			errorCode: "provider_startup_transient",
			message: "Token lookup unavailable",
			retryAt,
		});
		s.engine = createProcessEngine(s.engineDeps);
		vi.advanceTimersByTime(60_000);
		expect(await recover()).toMatchObject({
			data: { status: "waiting", nextRetryAt: "2026-10-14T12:02:30.000Z" },
		});
		vi.advanceTimersByTime(60_000);
		expect(await recover()).toMatchObject({ data: { status: "retried", starts: 3 } });
		await s.engine.recordWorkerFailure(s.process.id, {
			errorCode: "provider_startup_transient",
			message: "Still unavailable",
		});
		vi.advanceTimersByTime(150000);
		expect(await recover()).toMatchObject({ data: { status: "retried", starts: 4 } });
		await s.engine.recordWorkerFailure(s.process.id, {
			errorCode: "startup_timeout",
			message: "Timed out",
		});
		expect(await recover()).toMatchObject({ data: { status: "exhausted", starts: 4 } });
		expect(s.deps.turnRecords.listByInstance(s.process.id)).toEqual([]);
	});

	it("persists deadlines and the three-retry budget across engine recreation", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-10-14T12:00:00Z"));
		const s = setup();
		const broadcast = vi.spyOn(s.deps.broadcaster, "broadcast");
		const updated = vi.fn();
		s.engineDeps.extensionHost.on("process_updated", updated);
		const recover = () => s.engine.retryStartupAutomatically(s.process.id, s.currentStart().id);
		const first = await recover();
		expect(first).toMatchObject({ ok: true, data: { status: "waiting", starts: 1 } });
		if (!first.ok || !first.data?.nextRetryAt) throw new Error("Missing retry deadline");
		const deadline = first.data.nextRetryAt;
		expect(Date.parse(deadline) - Date.now()).toBeGreaterThanOrEqual(5000);
		expect(Date.parse(deadline) - Date.now()).toBeLessThanOrEqual(6000);
		const changedFields = expect.arrayContaining(["currentExecution"]);
		expect(updated).toHaveBeenCalledWith(expect.objectContaining({ changedFields }));
		expect(broadcast.mock.calls[0][0]).toMatchObject({
			type: "process.updated",
			payload: { changedFields },
		});
		vi.setSystemTime(new Date("2026-10-14T12:00:04Z"));
		s.engine = createProcessEngine(s.engineDeps);
		expect(await recover()).toMatchObject({
			data: { status: "waiting", nextRetryAt: deadline },
		});
		expect(s.currentStart().updatedAt).toBe(s.start.updatedAt);
		vi.setSystemTime(new Date("2026-10-14T12:00:30Z"));
		expect(await recover()).toMatchObject({ data: { status: "retried", starts: 2 } });
		await s.engine.recordWorkerFailure(s.process.id, {
			errorCode: "startup_timeout",
			message: "Timed out",
		});
		expect(await recover()).toMatchObject({
			data: { status: "waiting", starts: 2, nextRetryAt: expect.any(String) },
		});
		vi.setSystemTime(new Date("2026-10-14T12:01:30Z"));
		s.engine = createProcessEngine(s.engineDeps);
		expect(await recover()).toMatchObject({ data: { status: "retried", starts: 3 } });
		await s.engine.recordWorkerFailure(s.process.id, {
			errorCode: "startup_timeout",
			message: "Timed out",
		});
		vi.setSystemTime(new Date("2026-10-15T12:00:00Z"));
		expect(await recover()).toMatchObject({ data: { status: "retried", starts: 4 } });
		await s.engine.recordWorkerFailure(s.process.id, {
			errorCode: "startup_timeout",
			message: "Timed out",
		});
		expect(await recover()).toMatchObject({ data: { status: "exhausted", starts: 4 } });
		expect(s.deps.turnStarts.listByInstance(s.process.id)).toHaveLength(4);
		expect(s.deps.turnRecords.listByInstance(s.process.id)).toEqual([]);
		expect(await s.engine.retryProcess(s.process.id, { actor: ADMIN_ACTOR })).toMatchObject({
			ok: true,
		});
		expect(s.currentStart()?.state.automaticRetry).toMatchObject({
			starts: 1,
			episodeStartRecordId: s.currentStart()?.id,
		});
	});

	it("blocks permanent and unknown failures without creating replacement starts", async () => {
		const s = setup("preparation_failed");
		const failed = s.currentStart();
		if (failed.state.kind !== "preparation_failed")
			throw new Error("Expected fixture preparation failure");
		s.deps.turnStarts.compareAndSetState({
			id: failed.id,
			expectedKind: "preparation_failed",
			state: { ...failed.state, code: "invalid_model_configuration" },
		});
		expect(await s.engine.retryStartupAutomatically(s.process.id, failed.id)).toMatchObject({
			ok: true,
			data: { status: "blocked" },
		});
		expect(s.deps.turnStarts.listByInstance(s.process.id)).toHaveLength(1);
		expect(s.supervisor.spawnCalls).toEqual([]);
	});

	it("fences duplicate triggers and a queued Stop", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-10-14T12:00:00Z"));
		const s = setup();
		vi.setSystemTime(new Date("2026-10-14T12:00:30Z"));
		const results = await Promise.all([
			s.engine.retryStartupAutomatically(s.process.id, s.start.id),
			s.engine.retryStartupAutomatically(s.process.id, s.start.id),
		]);
		expect(results.filter((r) => r.ok)).toHaveLength(1);
		expect(results).toContainEqual(
			expect.objectContaining({ ok: false, code: "stale_turn_start" }),
		);
		expect(s.supervisor.spawnCalls).toHaveLength(1);
		await s.engine.recordWorkerFailure(s.process.id, {
			errorCode: "startup_timeout",
			message: "Timed out",
		});
		const current = s.currentStart();
		const gate = Promise.withResolvers<void>();
		const locked = s.processOperations.runExclusive(s.process.id, () => gate.promise);
		const stopped = s.engine.abortProcess(s.process.id);
		const retry = s.engine.retryStartupAutomatically(s.process.id, current.id);
		gate.resolve();
		await locked;
		expect(await stopped).toMatchObject({ ok: true });
		expect(await retry).toMatchObject({ ok: false, code: "stale_turn_start" });
	});
});
