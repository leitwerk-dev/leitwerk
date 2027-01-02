import type {
	PreparedTurnStart,
	ProcessInstance,
	TurnStartContinuation,
} from "@leitwerk-dev/domain";
import { describe, expect, it } from "vitest";
import { getDefaultConfig } from "../../config/config-loader.js";
import { buildProcessActionRegistry } from "../../process-action-registry.js";
import { createProcessOperationCoordinator } from "../../process-operation-coordinator.js";
import { createWorkerStartPayloadBuilder } from "../../supervisor/worker-start-payload-builder.js";
import { createAcceptedWorkerTurn } from "../../test-helpers/accepted-turn-start.js";
import { createOwnedTestDeps } from "../../test-helpers/owned-test-deps.js";
import {
	createDefaultTestProcessGraphRegistry,
	createFixtureLlmTurn,
	createFixtureProcess,
	createProcessGraphRegistry,
	createTicketFixture,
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
	retryFork,
	startupRetry,
	metadata,
}: {
	processId?: string;
	turnId?: string;
	processGraphs?: ProcessEngineDeps["processGraphs"];
	preparedStart?: PreparedTurnStart | null;
	continuation?: TurnStartContinuation;
	retryFork?: string | null;
	startupRetry?: boolean;
	metadata?: ProcessInstance["metadata"];
} = {}) {
	const deps = createOwnedTestDeps();
	const processActionRegistry = buildProcessActionRegistry({ processes: processGraphs });
	const engine = createProcessEngine({
		...deps,
		processOperations: createProcessOperationCoordinator(),
		getSupervisor: () => undefined,
		getProcessActionRegistry: () => processActionRegistry,
		processGraphs,
	});
	const { id } = deps.processes.create({
		processId,
		selectedTurnId: turnId,
		lifecycleStatus: "active",
		metadata,
	});
	const recovery = continuation || retryFork !== undefined;
	if (recovery)
		createAcceptedWorkerTurn(
			{ deps },
			{
				instanceId: id,
				id: "failed",
				turnId,
				turnType: "llm",
				forkPiEntryId: retryFork ?? null,
				status: "failed",
				attemptNumber: 1,
			},
		);
	const start = deps.turnStarts.create(
		createTestTurnStart({
			instanceId: id,
			turnId,
			startKind: startupRetry
				? "startup_retry"
				: continuation
					? "continue"
					: recovery
						? "retry"
						: "selected_turn",
			recoveryTurnRecordId: recovery ? "failed" : null,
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
	const config = getDefaultConfig();
	config.pi.model_profiles = [
		{ id: "first", provider: "test", model_id: "one", thinking_level: "off" },
	];
	const builder = createWorkerStartPayloadBuilder({
		...deps,
		config,
		processGraphs,
		processActionRegistry,
	});
	const payload = (workerId = "worker") => builder.buildStartMessage(id, workerId)?.payload;
	return { deps, id, start, lease, accept, engine, payload };
}

describe("worker turn acceptance", () => {
	it("keeps only acknowledged members of the accepted targeted batch for a replacement", async () => {
		const { deps, id, start, lease, accept, payload } = setup();
		const queue = (sequence: number, targeted = true) =>
			deps.inputs.create({
				instanceId: id,
				sequence,
				source: targeted ? "action_prompt" : "app_steer",
				kind: "instruction",
				target: targeted ? { semanticRef: "currentPrimaryPathLeaf" } : null,
				bodyMarkdown: `Instruction ${sequence}`,
			});
		const prior = queue(1);
		deps.inputs.markConsumed(id, prior.id, 1);
		const ordinary = queue(2, false);
		const first = queue(3);
		const second = queue(4);
		queue(5, false);
		queue(6);
		expect(await accept()).toMatchObject({ ok: true });
		deps.inputs.markConsumed(id, ordinary.id, 2);
		deps.inputs.markConsumed(id, first.id, 3);
		expect(await accept()).toMatchObject({ ok: true });
		deps.leases.update(lease.id, { state: "exited", exitedAt: new Date().toISOString() });
		deps.leases.create({
			instanceId: id,
			workerId: "replacement",
			state: "busy",
			turnStartRecordId: start.id,
		});
		expect(payload("replacement")).toMatchObject({
			acknowledgedTargetedInputs: [{ inputId: first.id, bodyMarkdown: "Instruction 3" }],
			pendingInputs: [{ inputId: second.id }, { sequence: 5 }, { sequence: 6 }],
		});
		deps.inputs.markConsumed(id, second.id, 4);
		expect(payload("replacement")?.acknowledgedTargetedInputs?.map((row) => row.inputId)).toEqual([
			first.id,
			second.id,
		]);
	});

	it("rejects a foreign input in an accepted batch and permits a legacy start without a batch", async () => {
		const { deps, id, start, accept, payload } = setup();
		const foreign = deps.processes.create({ processId: "ticket_issue_process" });
		const input = deps.inputs.create({
			instanceId: foreign.id,
			sequence: 1,
			source: "action_prompt",
			kind: "instruction",
			target: { semanticRef: "currentPrimaryPathLeaf" },
			bodyMarkdown: "Other process",
		});
		deps.inputs.markConsumed(foreign.id, input.id, 1);
		expect(await accept()).toMatchObject({ ok: true });
		const state = deps.turnStarts.getById(start.id)?.state;
		if (state?.kind !== "accepted") throw new Error("Missing acceptance");
		expect(payload()).toMatchObject({ processSnapshot: { id }, pendingInputs: [] });
		expect(payload()?.acknowledgedTargetedInputs).toBeUndefined();
		deps.turnStarts.compareAndSetState({
			id: start.id,
			expectedKind: "accepted",
			state: { ...state, targetedInputIds: [input.id] },
		});
		expect(() => payload()).toThrow("Missing or invalid targeted input");
	});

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
		"original-fork",
	])("retains the Retry fork %j through startup retry", async (retryFork) => {
		const { deps, accept, start, payload } = setup({
			retryFork,
			startupRetry: true,
			preparedStart: {
				pathType: "primary",
				contextMode: "fresh",
				startTarget: retryFork === null ? { kind: "root" } : { kind: "entry", entryId: retryFork },
				forkPiEntryId: retryFork,
			},
		});
		expect(payload()).toHaveProperty("retryForkPiEntryId", retryFork);
		expect(await accept()).toMatchObject({ ok: true });
		expect(deps.turnRecords.getById(start.proposedTurnRecordId)).toMatchObject({
			forkPiEntryId: retryFork,
			parentTurnRecordId: "failed",
			attemptNumber: 2,
		});
	});

	it("carries the same Continue checkpoint through startup retry, replacement and the outcome", async () => {
		const seen: unknown[] = [];
		const processGraphs = createProcessGraphRegistry([
			{
				...createTicketFixture(),
				server: {
					turnOutcomeHandlers: {
						generate_plan: [
							(event) => {
								seen.push(event.prepared);
							},
						],
					},
				},
			},
		]);
		const { deps, id, start, lease, accept, engine, payload } = setup({
			processGraphs,
			startupRetry: true,
			continuation: {
				continueFromPiEntryId: "failed-leaf",
				continuePrompt: "Keep going",
				savedPrimaryLeafEntryId: null,
			},
			preparedStart: {
				pathType: "primary",
				contextMode: "fresh",
				startTarget: { kind: "entry", entryId: "failed-leaf" },
				forkPiEntryId: "failed-leaf",
			},
		});
		const data = { path: "snapshot.json" };
		deps.events.create({
			instanceId: id,
			eventType: "turn.prepared",
			data: { turnRecordId: "failed", data },
		});
		const checkpoint = { sourceTurnRecordId: "failed", data };
		expect(payload()?.llmPreparation).toEqual(checkpoint);
		expect(await accept()).toMatchObject({ ok: true });
		deps.leases.update(lease.id, { state: "exited", exitedAt: new Date().toISOString() });
		deps.leases.create({
			instanceId: id,
			workerId: "replacement",
			state: "busy",
			turnStartRecordId: start.id,
		});
		expect(payload("replacement")).toMatchObject({
			llmPreparation: checkpoint,
			acceptedPreparedStart: { forkPiEntryId: "failed-leaf" },
			turnStart: { continuation: start.continuation },
		});
		expect(
			await engine.recordTurnOutcome(id, {
				instanceId: id,
				turnRecordId: start.proposedTurnRecordId,
				turnId: start.turnId,
				turnType: "llm",
				outcome: "plan_saved",
				params: { summary: "Plan", planMarkdown: "## Plan", acceptanceCriteria: ["A"] },
				turnResultMarkdown: "Plan",
			}),
		).toMatchObject({ ok: true });
		expect(seen).toEqual([data]);
		expect(deps.events.listByInstanceEventTypes(id, ["turn.prepared"], -1)).toHaveLength(1);
	});

	it.each([
		{ retryFork: null },
		{ retryFork: "original-fork" },
		{
			continuation: {
				continueFromPiEntryId: "failed-leaf",
				continuePrompt: "continue",
				savedPrimaryLeafEntryId: null,
			},
			startupRetry: true,
		},
	])("rejects a receipt for a different recovery fork %j before creating an attempt", async (recovery) => {
		const { deps, accept, id } = setup({
			...recovery,
			preparedStart: {
				pathType: "primary",
				contextMode: "fresh",
				startTarget: { kind: "entry", entryId: "wrong-fork" },
				forkPiEntryId: "wrong-fork",
			},
		});
		expect(await accept()).toMatchObject({ ok: false, code: "worker_receipt_invalid" });
		expect(deps.turnRecords.listByInstance(id)).toMatchObject([{ id: "failed" }]);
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
