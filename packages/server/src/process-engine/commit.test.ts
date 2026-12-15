import { WS_PRIMARY_PATH_TYPES } from "@leitwerk-dev/protocol";
import { describe, expect, it, vi } from "vitest";
import { createExtensionHost } from "../extensions/extension-host.js";
import { buildProcessActionRegistry } from "../process-action-registry.js";
import { createProcessOperationCoordinator } from "../process-operation-coordinator.js";
import { ProcessSessionReader } from "../process-session-store.js";
import { createOwnedTestDeps } from "../test-helpers/owned-test-deps.js";
import {
	createFixtureAutomaticTurn,
	createFixtureHumanTurn,
	createFixtureLlmTurn,
	createFixtureProcess,
	createProcessGraphRegistry,
} from "../test-helpers/process-fixtures.js";
import { createSelectedTurnStart } from "../test-helpers/unit-deps.js";
import { createProcessEngine } from "./engine.js";
import { Mutation } from "./mutation.js";
import type { ProcessEngineDeps } from "./types.js";

const definition = createFixtureProcess({
	id: "publication",
	entry: "draft",
	turns: {
		draft: createFixtureLlmTurn("Draft", { turnEnd: { outcome: "ready", to: "review" } }),
		review: createFixtureHumanTurn(),
		publish: createFixtureAutomaticTurn(),
	},
});
const rendererId = "test:publication.leaf_outcome";
definition.ui = {
	leafOutcome: {
		rendererId,
		capture: ({ leaf }) => ({ rendererId, props: { entry: leaf.entryId } }),
	},
};
const processGraphs = createProcessGraphRegistry([definition]);
const registry = buildProcessActionRegistry({ processes: processGraphs });

function fixture(turnId: "draft" | "publish" = "draft") {
	const deps = createOwnedTestDeps();
	const { id } = deps.processes.create({
		processId: definition.id,
		selectedTurnId: turnId,
		lifecycleStatus: "active",
	});
	const host = createExtensionHost();
	const broadcast = vi.spyOn(deps.broadcaster, "broadcast");
	const logger = { error: vi.fn() };
	const processOperations = createProcessOperationCoordinator();
	const engineDeps: ProcessEngineDeps = {
		...deps,
		processOperations,
		processGraphs,
		getProcessActionRegistry: () => registry,
		getSupervisor: () => undefined,
		sessionReader: new ProcessSessionReader({ readSnapshotHandle: async () => null }),
		extensionHost: host,
		logger,
	};
	const engine = createProcessEngine(engineDeps);
	const frames = () => broadcast.mock.calls.map(([frame]) => frame);
	const lifecycle = () =>
		deps.events.listByInstance(id).filter((e) => e.eventType === "turn.lifecycle");
	return { deps, id, engine, engineDeps, host, logger, frames, lifecycle };
}

describe("durable process changes", () => {
	it("rolls back acceptance and withholds acknowledgements and notifications until commit", async () => {
		const { deps, id, engine, engineDeps, host, logger, frames, lifecycle } = fixture("publish");
		const start = createSelectedTurnStart(deps, {
			instanceId: id,
			turnId: "publish",
			turnType: "automatic",
			proposedTurnRecordId: "attempt",
			state: { kind: "starting", start: { kind: "automatic" } },
		});
		const lease = deps.leases.create({ instanceId: id, workerId: "worker", state: "busy" });
		deps.leases.compareAndSetBootstrapReceipt(lease.id, {
			kind: "automatic",
			startRecordId: start.id,
			workerLeaseId: lease.id,
			receiptEpoch: "epoch",
			readyAt: new Date().toISOString(),
		});
		const order: string[] = [];
		const coordinator = engineDeps.processOperations;
		let locked = false;
		engineDeps.processOperations = {
			runExclusive(instanceId, operation) {
				return coordinator.runExclusive(instanceId, async () => {
					locked = true;
					try {
						return await operation();
					} finally {
						locked = false;
					}
				});
			},
		};
		host.on("turn_started", ({ turnRecord }) => {
			order.push(`started:${turnRecord.id}`);
		});
		engineDeps.afterRecord = () => {
			order.push("hook");
		};
		const accept = () =>
			engine.acceptWorkerTurnStart(
				id,
				{
					startRecordId: start.id,
					workerLeaseId: lease.id,
					proposedTurnRecordId: "attempt",
				},
				{ onRecorded: (turnId) => order.push(locked ? "locked" : `ack:${turnId}`) },
			);
		const failure = new Error("SQLITE_BUSY at /private/state.sqlite");
		engineDeps.transaction = (commit) =>
			deps.transaction((tx) => {
				commit(tx);
				throw failure;
			});
		expect(await accept()).toMatchObject({
			ok: false,
			code: "record_failed",
			stage: "pre_commit",
			message: "Process operation failed during durable recording",
		});
		expect(logger.error).toHaveBeenCalledWith(
			expect.objectContaining({ err: failure, instanceId: id, stage: "pre_commit" }),
			expect.any(String),
		);
		expect(deps.turnStarts.getById(start.id)?.state.kind).toBe("starting");
		expect(deps.turnRecords.listByInstance(id)).toEqual([]);
		expect(lifecycle()).toEqual([]);
		expect(frames()).toEqual([]);
		expect(order).toEqual([]);

		engineDeps.transaction = deps.transaction;
		expect(await accept()).toMatchObject({ ok: true, data: { turnRecordId: "attempt" } });
		expect(order).toEqual(["ack:attempt", "hook", "started:attempt"]);
		expect(deps.turnStarts.getById(start.id)?.state.kind).toBe("accepted");
		expect(lifecycle()).toMatchObject([
			{ data: { turnRecordId: "attempt", status: "running" }, eventSequence: expect.any(Number) },
		]);
		expect(frames()).toContainEqual(
			expect.objectContaining({
				type: WS_PRIMARY_PATH_TYPES.TURN_STARTED,
				eventSequence: lifecycle()[0].eventSequence,
				payload: { turnRecord: deps.turnRecords.getById("attempt") },
			}),
		);
	});

	it("publishes the committed primary path, milestone and captured leaf after unlock", async () => {
		const { deps, id, engine, engineDeps, host, frames, lifecycle } = fixture();
		const turn = deps.turnRecords.create({ instanceId: id, turnId: "draft", status: "running" });
		const question = deps.questionRequests.createIdempotent({
			instanceId: id,
			turnRecordId: turn.id,
			toolCallId: "questions",
			questions: [],
		}).request;
		const order: string[] = [];
		host.on("leaf_outcome_captured", async ({ snapshot }) => {
			await engineDeps.processOperations.runExclusive(id, () => {
				order.push(`leaf:${snapshot.leafEntryId}`);
			});
		});
		host.on("process_updated", ({ process }) => {
			order.push(`selected:${process.selectedTurnId}`);
		});
		host.on("turn_outcome", ({ outcome }) => {
			order.push(`outcome:${outcome}`);
		});
		const result = await engine.recordTurnOutcome(
			id,
			{
				instanceId: id,
				turnId: "draft",
				turnRecordId: turn.id,
				turnType: "llm",
				outcome: "ready",
				params: {},
				pathType: "primary",
				rootEntryId: "root",
				resultPiEntryId: "assistant",
				turnResultMarkdown: "## Draft",
			},
			{ onRecorded: () => order.push(`ack:${deps.turnRecords.getById(turn.id)?.status}`) },
		);

		expect(result).toMatchObject({
			ok: true,
			process: { selectedTurnId: "review", lifecycleStatus: "waiting" },
		});
		expect(order).toEqual(["ack:succeeded", "leaf:assistant", "selected:review", "outcome:ready"]);
		expect(deps.questionRequests.getById(question.id)).toMatchObject({
			status: "cancelled",
			cancelledAt: expect.any(String),
		});
		expect(deps.leafOutcomeSnapshots.listByInstance(id)).toMatchObject([
			{
				turnRecordId: turn.id,
				leafEntryId: "assistant",
				status: "ready",
				props: { entry: "assistant" },
			},
		]);
		expect(lifecycle()).toMatchObject([
			{ data: { turnRecordId: turn.id, status: "succeeded" }, eventSequence: expect.any(Number) },
		]);
		const sent = frames();
		expect(
			sent.filter((frame) => frame.type === WS_PRIMARY_PATH_TYPES.ASSISTANT_COMMITTED),
		).toMatchObject([
			{
				instanceId: id,
				eventSequence: lifecycle()[0].eventSequence,
				payload: {
					turnRecord: { id: turn.id, resultPiEntryId: "assistant", turnResultMarkdown: "## Draft" },
					currentLeaf: { entryId: "assistant", turnRecordId: turn.id },
					rootEntry: { entryId: "root", turnRecordId: null },
				},
			},
		]);
		expect(sent.some((frame) => frame.type === WS_PRIMARY_PATH_TYPES.CHANGED)).toBe(false);
		expect(
			sent.find((frame) => frame.type === WS_PRIMARY_PATH_TYPES.TURN_ANNOTATION_CHANGED),
		).toMatchObject({
			payload: {
				change: "created",
				annotation: { annotationType: "turn_milestone", payload: { outcome: "ready" } },
			},
		});
		expect(sent.find((frame) => frame.type === "process.updated")).toMatchObject({
			payload: { process: { selectedTurnId: "review", updatedAt: result.process?.updatedAt } },
		});
	});

	it("reports the title saved by SQLite and omits unchanged fields", async () => {
		const { id, engine, frames, host } = fixture();
		const updated = vi.fn();
		host.on("process_updated", updated);
		for (const title of ["   ", "  A   title "]) {
			await engine.run(
				{
					kind: "rename",
					decide({ process }) {
						const mutation = new Mutation(process);
						mutation.patch = { title, planRevision: process.planRevision + 1 };
						return { ok: true, mutation, data: undefined };
					},
				},
				{ instanceId: id },
			);
		}
		expect(updated.mock.calls[0][0].changedFields).not.toContain("title");
		expect(frames().filter((frame) => frame.type === "process.updated")).toMatchObject([
			{ payload: { changedFields: expect.not.arrayContaining(["title"]) } },
			{
				payload: {
					process: { title: "A title" },
					changedFields: expect.arrayContaining(["title"]),
				},
			},
		]);
	});

	it("reports committed closure timestamps and the human decision to connected clients", async () => {
		const { deps, id, engine, frames } = fixture();
		deps.processes.update(id, { selectedTurnId: "review", lifecycleStatus: "waiting" });
		deps.db.$client
			.prepare("UPDATE process_instances SET updated_at = ? WHERE id = ?")
			.run("2000-01-01T00:00:00.000Z", id);
		expect(await engine.executeProcessAction(id, "mark_done", {})).toMatchObject({ ok: true });
		const updated = deps.processes.getById(id);
		expect(updated?.closedAt).toEqual(expect.any(String));
		expect(frames().find((frame) => frame.type === "process.updated")).toMatchObject({
			payload: {
				process: {
					selectedTurnId: null,
					lifecycleStatus: "completed",
					updatedAt: updated?.updatedAt,
					closedAt: updated?.closedAt,
				},
				changedFields: expect.arrayContaining([
					"selectedTurnId",
					"lifecycleStatus",
					"updatedAt",
					"closedAt",
				]),
			},
		});
		expect(
			frames().find((frame) => frame.type === WS_PRIMARY_PATH_TYPES.TURN_ANNOTATION_CHANGED),
		).toMatchObject({
			payload: {
				change: "created",
				annotation: {
					annotationType: "acceptance_state",
					payload: { acceptanceState: "accepted" },
				},
			},
		});
	});

	it("announces a primary path move without an assistant commit only once", async () => {
		const { id, engine, frames } = fixture();
		const patch = {
			rootEntry: { entryId: "root", turnRecordId: null },
			currentPrimaryPathLeaf: { entryId: "followup", turnRecordId: null },
		};
		for (let i = 0; i < 2; i++)
			expect((await engine.updateSemanticEntryRefs(id, patch)).ok).toBe(true);
		expect(frames().filter((frame) => frame.type === WS_PRIMARY_PATH_TYPES.CHANGED)).toMatchObject([
			{
				payload: { rootEntry: patch.rootEntry, currentLeaf: patch.currentPrimaryPathLeaf },
			},
		]);
	});
});
