import type {
	PreparedTurnStart,
	ProcessInstance,
	TurnStartContinuation,
} from "@leitwerk-dev/domain";
import { describe, expect, it } from "vitest";
import { createProcessOperationCoordinator } from "../../process-operation-coordinator.js";
import { createAcceptedWorkerTurn } from "../../test-helpers/accepted-turn-start.js";
import { createOwnedTestDeps } from "../../test-helpers/owned-test-deps.js";
import {
	createDefaultTestProcessGraphRegistry,
	createFixtureLlmTurn,
	createFixtureProcess,
	createProcessGraphRegistry,
} from "../../test-helpers/process-fixtures.js";
import { createTestTurnStart } from "../../test-helpers/process-model-fixtures.js";
import { createProcessEngine } from "../engine.js";
import type { ProcessEngineDeps } from "../types.js";

function setup({
	processId = "ticket_issue_process",
	turnId = "generate_plan",
	processGraphs = createDefaultTestProcessGraphRegistry(),
	preparedStart = {
		pathType: "primary",
		contextMode: "fresh",
		startTarget: { kind: "root" },
		forkPiEntryId: null,
	},
	continuation,
	metadata,
}: {
	processId?: string;
	turnId?: string;
	processGraphs?: ProcessEngineDeps["processGraphs"];
	preparedStart?: PreparedTurnStart | null;
	continuation?: TurnStartContinuation;
	metadata?: ProcessInstance["metadata"];
} = {}) {
	const deps = createOwnedTestDeps();
	const engine = createProcessEngine({
		...deps,
		processOperations: createProcessOperationCoordinator(),
		getSupervisor: () => undefined,
		processGraphs,
	});
	const { id } = deps.processes.create({
		processId,
		selectedTurnId: turnId,
		lifecycleStatus: "active",
		metadata,
	});
	if (continuation)
		createAcceptedWorkerTurn(
			{ deps },
			{
				instanceId: id,
				id: "failed",
				turnId,
				turnType: "llm",
				status: "failed",
				attemptNumber: 1,
			},
		);
	const start = deps.turnStarts.create(
		createTestTurnStart({
			instanceId: id,
			turnId,
			startKind: continuation ? "continue" : "selected_turn",
			recoveryTurnRecordId: continuation ? "failed" : null,
			continuation: continuation ?? null,
		}),
	);
	deps.processes.update(id, { currentExecution: { kind: "worker_start", id: start.id } });
	const lease = deps.leases.create({
		instanceId: id,
		workerId: "worker",
		state: "busy",
		turnStartRecordId: start.id,
	});
	deps.leases.compareAndSetBootstrapReceipt(lease.id, {
		kind: "llm",
		startRecordId: start.id,
		workerLeaseId: lease.id,
		receiptEpoch: "epoch",
		verifiedResourceSnapshotDigest: "digest",
		credentialRevision: 1,
		loadedResourceIds: [],
		resolvedModel: { providerId: "test", modelId: "one" },
		preparedStart,
		readyAt: new Date().toISOString(),
	});
	const input = {
		workerLeaseId: lease.id,
		startRecordId: start.id,
		proposedTurnRecordId: start.proposedTurnRecordId,
	};
	const accept = (overrides: Partial<typeof input> = {}) =>
		engine.acceptWorkerTurnStart(id, { ...input, ...overrides });
	return { deps, id, start, lease, accept };
}

describe("worker turn acceptance", () => {
	it("replays acceptance without creating a second attempt or replacing the start", async () => {
		const { id, deps, start, accept } = setup();
		const expected = { ok: true, data: { turnRecordId: start.proposedTurnRecordId } };
		expect(await accept()).toMatchObject(expected);
		const events = deps.events.listByInstance(id);
		expect(await accept()).toMatchObject(expected);
		expect(deps.events.listByInstance(id)).toEqual(events);
		expect(deps.turnRecords.listByInstance(id)).toMatchObject([
			{
				id: start.proposedTurnRecordId,
				attemptNumber: 1,
				modelProfileId: "first",
				modelSelectionProvenance: { kind: "inherited", source: "catalog_default" },
			},
		]);
		expect(deps.processes.getById(id)?.currentExecution).toEqual({
			kind: "worker_start",
			id: start.id,
		});
		expect(deps.turnStarts.getById(start.id)?.state.kind).toBe("accepted");
	});

	it("links the next attempt and clears continuation metadata when Continue is accepted", async () => {
		const { deps, id, accept, start } = setup({
			preparedStart: {
				pathType: "primary",
				contextMode: "fresh",
				startTarget: { kind: "entry", entryId: "assistant-failed" },
				forkPiEntryId: "assistant-failed",
			},
			continuation: {
				continueFromPiEntryId: "assistant-failed",
				continuePrompt: "continue",
				savedPrimaryLeafEntryId: "primary",
			},
			metadata: {
				launcherId: "test-launcher",
				continueFromPiEntryId: "assistant-failed",
				continueFromTurnRecordId: "failed",
				continueSavedPrimaryLeafEntryId: "primary",
				continuePrompt: "continue",
				failedTurnRecovery: {
					turnRecordId: "failed",
					strategy: "continue",
					suggestedContinuePrompt: "continue",
					failureCode: "generic_continue",
				},
			},
		});
		expect(await accept()).toMatchObject({ ok: true });
		expect(deps.processes.getById(id)?.metadata).toEqual({ launcherId: "test-launcher" });
		expect(deps.turnRecords.getById(start.proposedTurnRecordId)).toMatchObject({
			parentTurnRecordId: "failed",
			attemptNumber: 2,
		});
	});

	it("records root-branch provenance from the accepting lease receipt", async () => {
		const definition = createFixtureProcess({
			id: "root_review",
			entry: "review",
			turns: {
				review: createFixtureLlmTurn("review", {
					branchType: "root_branch",
					context: "full",
					startFrom: { kind: "session_root" },
				}),
			},
		});
		const { deps, lease, accept, start } = setup({
			processId: definition.id,
			turnId: definition.entry,
			processGraphs: createProcessGraphRegistry([definition]),
			preparedStart: {
				pathType: "root_branch",
				contextMode: "full",
				startTarget: { kind: "entry", entryId: "root-user" },
				forkPiEntryId: "root-user",
			},
		});
		expect(await accept()).toMatchObject({ ok: true });
		expect(deps.turnRecords.getById(start.proposedTurnRecordId)).toMatchObject({
			pathType: "root_branch",
			forkPiEntryId: "root-user",
			acceptedWorkerLeaseId: lease.id,
		});
	});

	it.each([
		null,
		{
			pathType: "primary",
			contextMode: "fresh",
			startTarget: { kind: "entry", entryId: "expected" },
			forkPiEntryId: "different",
		},
	] as const)("rejects an invalid prepared start %j", async (preparedStart) => {
		const { accept, deps, id } = setup({ preparedStart });
		expect(await accept()).toMatchObject({ ok: false, code: "worker_receipt_invalid" });
		expect(deps.turnRecords.listByInstance(id)).toEqual([]);
	});

	it("rejects stale identities, mismatched leases and inactive processes", async () => {
		const { accept, deps, id } = setup();
		expect(await accept({ proposedTurnRecordId: "wrong" })).toMatchObject({
			ok: false,
			code: "stale_turn_start",
		});
		expect(await accept({ workerLeaseId: "other" })).toMatchObject({
			ok: false,
			code: "worker_receipt_invalid",
		});
		deps.processes.update(id, { lifecycleStatus: "completed", currentExecution: null });
		expect(await accept()).toMatchObject({ ok: false, code: "stale_turn_start" });
		expect(deps.turnRecords.listByInstance(id)).toEqual([]);
	});

	it("does not let a prior lease receipt authorize a replacement worker", async () => {
		const { accept, deps, id, lease } = setup();
		deps.leases.update(lease.id, { state: "exited", exitedAt: new Date().toISOString() });
		const replacement = deps.leases.create({
			instanceId: id,
			workerId: "replacement",
			state: "busy",
		});
		expect(await accept({ workerLeaseId: replacement.id })).toMatchObject({
			ok: false,
			code: "worker_receipt_invalid",
		});
		expect(deps.turnRecords.listByInstance(id)).toEqual([]);
	});
});
