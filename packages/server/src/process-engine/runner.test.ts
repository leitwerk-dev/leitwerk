import { describe, expect, it, vi } from "vitest";
import { createExtensionHost } from "../extensions/extension-host.js";
import { PendingWork } from "../pending-work.js";
import { buildProcessActionRegistry } from "../process-action-registry.js";
import { createProcessOperationCoordinator } from "../process-operation-coordinator.js";
import { createFakeWorkerSupervisor } from "../test-helpers/fake-worker-supervisor.js";
import { createOwnedTestDeps } from "../test-helpers/owned-test-deps.js";
import {
	createFixtureAutomaticTurn,
	createFixtureHumanTurn,
	createFixtureProcess,
	createProcessGraphRegistry,
} from "../test-helpers/process-fixtures.js";
import { createProcessEngine } from "./engine.js";
import { Mutation } from "./mutation.js";
import type { ProcessEngineDeps } from "./types.js";

const instruction = {
	source: "action_prompt",
	kind: "instruction",
	bodyMarkdown: "Publish",
} as const;
const definition = createFixtureProcess({
	id: "review_flow",
	entry: "review",
	turns: {
		review: createFixtureHumanTurn({
			actions: {
				approve: {
					label: "Approve",
					acceptanceState: "accepted",
					schedulable: true,
					to: "publish",
					effect: () => ({
						queueInput: [instruction],
						emit: [{ type: "plan_approved", data: { planRevision: 1, externalId: null } }],
					}),
				},
			},
		}),
		publish: createFixtureAutomaticTurn(),
	},
});
const processGraphs = createProcessGraphRegistry([definition]);
const registry = buildProcessActionRegistry({ processes: processGraphs });

function fixture(active = false) {
	const deps = createOwnedTestDeps();
	const process = deps.processes.create({
		processId: definition.id,
		selectedTurnId: active ? "publish" : "review",
		lifecycleStatus: active ? "active" : "waiting",
	});
	const id = process.id;
	const supervisor = createFakeWorkerSupervisor(active ? [id] : []);
	const logger = { error: vi.fn() };
	const host = createExtensionHost();
	const afterSuccess = vi.fn();
	const engineDeps: ProcessEngineDeps = {
		...deps,
		processOperations: createProcessOperationCoordinator(),
		processGraphs,
		getProcessActionRegistry: () => registry,
		getSupervisor: () => supervisor,
		extensionHost: host,
		afterSuccessHooks: new Set([afterSuccess]),
		logger,
	};
	const engine = createProcessEngine(engineDeps);
	function schedule() {
		const execution = deps.futureExecutions.create({
			kind: "action",
			scheduleKind: "once",
			processId: definition.id,
			instanceId: id,
			actionId: "approve",
			payloadJson: "{}",
			nextRunAt: "2099-01-01T00:00:00.000Z",
		});
		return {
			source: "scheduled",
			scheduledExecutionId: execution.id,
			consumeScheduledExecutionOnSuccess: true,
		} as const;
	}
	return {
		deps,
		id,
		process,
		engine,
		engineDeps,
		host,
		supervisor,
		logger,
		afterSuccess,
		schedule,
	};
}

describe("process command failures", () => {
	it("does not start a new turn after a development pause", async () => {
		const { id, engine, engineDeps, deps } = fixture();
		engineDeps.reload = { paused: true, pending: new PendingWork() };
		expect(await engine.executeProcessAction(id, "approve", {})).toMatchObject({
			ok: false,
			code: "server_reloading",
			stage: "pre_commit",
		});
		expect(deps.processes.getById(id)?.selectedTurnId).toBe("review");
		expect(engineDeps.reload.pending.busy).toBe(false);
	});

	it("rejects missing processes and blocks only commands that admit a new turn", async () => {
		const { id, engine, engineDeps, deps } = fixture();
		engineDeps.isNewTurnBlocked = (instanceId) => instanceId === id;
		expect(await engine.queueInputs("missing", [instruction])).toMatchObject({
			ok: false,
			code: "process_not_found",
			stage: "pre_commit",
		});
		expect(await engine.executeProcessAction(id, "approve", {})).toMatchObject({
			ok: false,
			code: "session_transfer_in_progress",
			stage: "pre_commit",
		});
		expect(deps.turnRecords.listByInstance(id)).toEqual([]);
		expect((await engine.queueInputs(id, [instruction])).ok).toBe(true);
	});

	it("keeps decision failures out of storage and internal details out of the response", async () => {
		const { id, engine, engineDeps, logger, afterSuccess } = fixture();
		const transaction = vi.spyOn(engineDeps, "transaction");
		const failure = new Error("secret provider token");
		expect(await engine.retryProcess(id)).toMatchObject({
			ok: false,
			code: "retry_target_missing",
		});
		const result = await engine.run(
			{
				kind: "broken",
				decide() {
					throw failure;
				},
			},
			{ instanceId: id },
		);
		expect(result).toMatchObject({
			ok: false,
			code: "operation_failed",
			stage: "pre_commit",
			message: "Process operation failed before commit",
		});
		expect(logger.error).toHaveBeenCalledWith(
			expect.objectContaining({
				err: failure,
				operationKind: "broken",
				instanceId: id,
				stage: "pre_commit",
			}),
			expect.any(String),
		);
		expect(transaction).not.toHaveBeenCalled();
		expect(afterSuccess).not.toHaveBeenCalled();
	});

	it("rejects a change for a process outside the held lock", async () => {
		const { id, engine, deps } = fixture();
		const other = deps.processes.create({ processId: definition.id });
		const mutation = new Mutation(other);
		mutation.patch.title = "Wrong process";
		const result = await engine.run(
			{ kind: "mismatched", decide: () => ({ ok: true, mutation, data: undefined }) },
			{ instanceId: id },
		);
		expect(result).toMatchObject({ ok: false, stage: "pre_commit", code: "record_failed" });
		expect(deps.processes.getById(other.id)).toEqual(other);
	});

	it("rolls back a scheduled action if its occurrence changes before commit", async () => {
		const { id, deps, process, engine, engineDeps, schedule, supervisor, afterSuccess, host } =
			fixture();
		const options = schedule();
		const nextRunAt = "2099-01-02T00:00:00.000Z";
		engineDeps.transaction = (commit) => {
			deps.futureExecutions.update(options.scheduledExecutionId, { nextRunAt });
			return deps.transaction(commit);
		};
		const broadcast = vi.spyOn(deps.broadcaster, "broadcast");
		const emit = vi.spyOn(host, "emit");
		expect(await engine.executeProcessAction(id, "approve", {}, options)).toMatchObject({
			ok: false,
			stage: "pre_commit",
			code: "record_failed",
		});
		expect(deps.futureExecutions.getById(options.scheduledExecutionId)?.nextRunAt).toBe(nextRunAt);
		expect(deps.processes.getById(id)).toEqual(process);
		expect(deps.turnRecords.listByInstance(id)).toEqual([]);
		expect(deps.turnAnnotations.listByInstance(id)).toEqual([]);
		expect(deps.turnStarts.listByInstance(id)).toEqual([]);
		expect(deps.inputs.listByInstance(id)).toEqual([]);
		expect(deps.events.listByInstance(id)).toEqual([]);
		expect(supervisor.callLog).toEqual([]);
		expect(broadcast).not.toHaveBeenCalled();
		expect(emit).not.toHaveBeenCalled();
		expect(afterSuccess).not.toHaveBeenCalled();
	});

	it("cancels and reports the action present when the abort commits", async () => {
		const { id, deps, engine, engineDeps, schedule } = fixture();
		const original = schedule();
		let replacementId: string | undefined;
		engineDeps.transaction = (commit) => {
			deps.futureExecutions.delete(original.scheduledExecutionId);
			replacementId = schedule().scheduledExecutionId;
			return deps.transaction(commit);
		};
		const broadcast = vi.spyOn(deps.broadcaster, "broadcast");
		expect((await engine.abortProcess(id)).ok).toBe(true);
		expect(deps.futureExecutions.getScheduledActionByInstance(id)).toBeNull();
		const updates = broadcast.mock.calls.filter(([frame]) => frame.type === "future.updated");
		expect(updates).toHaveLength(1);
		expect(updates[0][0]).toMatchObject({
			instanceId: id,
			payload: { futureExecutionId: replacementId, operation: "deleted", kind: "action" },
		});
	});

	it("delivers pending inputs in sequence when a later batch overtakes the first", async () => {
		const { id, engine, supervisor, engineDeps } = fixture(true);
		const delivered = vi.spyOn(supervisor, "deliverInputs");
		engineDeps.afterRecord = async () => {
			engineDeps.afterRecord = undefined;
			await engine.queueInputs(id, [{ ...instruction, bodyMarkdown: "Second" }]);
		};
		expect((await engine.queueInputs(id, [instruction])).ok).toBe(true);
		expect(delivered.mock.calls[0]?.[1].map((item) => item.sequence)).toEqual([1, 2]);
	});

	it("returns committed inputs in FIFO order when direct delivery fails", async () => {
		const { id, engine, supervisor, deps, afterSuccess, logger } = fixture(true);
		const failure = new Error("worker disconnected");
		vi.spyOn(supervisor, "deliverInputs").mockImplementation(() => {
			throw failure;
		});
		const result = await engine.queueInputs(
			id,
			[instruction, { ...instruction, bodyMarkdown: "Second" }],
			{
				dispatchErrorMessage: "Worker unavailable",
			},
		);
		expect(result).toMatchObject({
			ok: false,
			stage: "post_commit",
			code: "input_dispatch_failed",
			message: "Worker unavailable",
			data: [
				{ sequence: 1, bodyMarkdown: "Publish" },
				{ sequence: 2, bodyMarkdown: "Second" },
			],
		});
		expect(result.data).toEqual(deps.inputs.listByInstance(id));
		expect(logger.error).toHaveBeenCalledWith(
			expect.objectContaining({ err: failure, code: "input_dispatch_failed", instanceId: id }),
			expect.any(String),
		);
		expect(afterSuccess).not.toHaveBeenCalled();
	});

	it("keeps the selected turn and input when worker startup fails", async () => {
		const { id, engine, supervisor, deps, afterSuccess, host } = fixture();
		const approved = vi.fn();
		host.on("plan_approved", approved);
		vi.spyOn(supervisor, "spawnWorker").mockRejectedValue(new Error("spawn failed"));
		const result = await engine.executeProcessAction(id, "approve", {});
		expect(result).toMatchObject({
			ok: false,
			stage: "post_commit",
			code: "worker_reconcile_failed",
			process: { selectedTurnId: "publish", lifecycleStatus: "active" },
		});
		expect(result.process).toEqual(deps.processes.getById(id));
		expect(deps.inputs.listByInstance(id)).toMatchObject([instruction]);
		expect(approved).not.toHaveBeenCalled();
		expect(afterSuccess).not.toHaveBeenCalled();
	});

	it("reports a sanitized failure when a success hook throws after commit", async () => {
		const { id, engine, deps, afterSuccess } = fixture();
		afterSuccess.mockRejectedValue(new Error("secret hook error"));
		const result = await engine.queueInputs(id, [instruction]);
		expect(result).toMatchObject({
			ok: false,
			stage: "post_commit",
			code: "post_commit_failed",
			message: "Process operation failed after commit",
			process: { id },
		});
		expect(result.data).toEqual(deps.inputs.listByInstance(id));
		expect(result.data).toMatchObject([instruction]);
	});
});

describe("post-commit notifications", () => {
	it.each([
		"ui",
		"scheduled",
	])("continues after a failed broadcast for a %s action", async (source) => {
		const { id, deps, engine, host, supervisor, afterSuccess, schedule, logger } = fixture();
		const delivered = vi.spyOn(supervisor, "deliverInputs");
		const options = source === "scheduled" ? schedule() : undefined;
		const approved = vi.fn();
		host.on("plan_approved", approved);
		const broadcast = vi.spyOn(deps.broadcaster, "broadcast").mockImplementationOnce(() => {
			throw new Error("websocket unavailable");
		});
		const result = await engine.executeProcessAction(id, "approve", {}, options);
		if (options) {
			expect(result).toMatchObject({
				ok: false,
				stage: "post_commit",
				code: "post_commit_failed",
				error: "Process operation failed after commit",
			});
			expect(deps.futureExecutions.getById(options.scheduledExecutionId)).toBeNull();
			expect(afterSuccess).not.toHaveBeenCalled();
		} else {
			expect(result.ok).toBe(true);
			expect(afterSuccess).toHaveBeenCalledExactlyOnceWith(id);
		}
		expect(logger.error).toHaveBeenCalledWith(
			expect.objectContaining({ code: "broadcast_failed", instanceId: id, stage: "post_commit" }),
			expect.any(String),
		);
		expect(deps.inputs.listByInstance(id)).toMatchObject([instruction]);
		expect(supervisor.spawnCalls).toEqual([id]);
		expect(delivered).not.toHaveBeenCalled();
		expect(broadcast).toHaveBeenCalledWith(
			expect.objectContaining({ type: "process.input.queued", instanceId: id }),
		);
		expect(approved).toHaveBeenCalledExactlyOnceWith({
			instanceId: id,
			planRevision: 1,
			externalId: null,
		});
	});

	it("continues after a failed acknowledgment callback or extension listener", async () => {
		const { id, deps, engine, host, afterSuccess, logger } = fixture(true);
		const turn = deps.turnRecords.create({
			instanceId: id,
			turnId: "publish",
			turnType: "automatic",
			status: "running",
		});
		const order: string[] = [];
		host.on("turn_failed", ({ turnRecord }) => {
			order.push(`failed:${turnRecord.id}`);
			throw new Error("extension unavailable");
		});
		host.on("process_updated", ({ process }) => {
			order.push(`status:${process.lifecycleStatus}`);
		});
		const result = await engine.recordTurnFailed(
			id,
			{
				instanceId: id,
				turnId: turn.turnId,
				turnRecordId: turn.id,
				turnType: turn.turnType,
				pathType: turn.pathType,
				errorSummary: "Publish failed",
			},
			{
				onRecorded() {
					order.push("ack");
					throw new Error("worker disconnected");
				},
			},
		);
		expect(result.ok).toBe(true);
		expect(order).toEqual(["ack", `failed:${turn.id}`, "status:error"]);
		expect(logger.error.mock.calls.map(([details]) => details.code)).toEqual([
			"after_record_callback_failed",
			"extension_event_failed",
		]);
		expect(afterSuccess).toHaveBeenCalledExactlyOnceWith(id);
	});
});
