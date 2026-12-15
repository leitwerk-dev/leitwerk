import { SYSTEM_ACTOR } from "@leitwerk-dev/domain";
import { describe, expect, it } from "vitest";
import { createProcessOperationCoordinator } from "../../process-operation-coordinator.js";
import { createFakeWorkerSupervisor } from "../../test-helpers/fake-worker-supervisor.js";
import { createOwnedTestDeps } from "../../test-helpers/owned-test-deps.js";
import { createDefaultTestProcessGraphRegistry } from "../../test-helpers/process-fixtures.js";
import { createEngineRunner } from "../runner.js";
import { RetryFailedTurn } from "./retry-failed-turn.js";

describe("RetryFailedTurn", () => {
	it.each([
		"pi_pre_impl",
		null,
	])("retains only the current fork %s and reserves a retry without creating an attempt", async (forkPiEntryId) => {
		const deps = createOwnedTestDeps();
		const supervisor = createFakeWorkerSupervisor();
		const run = createEngineRunner({
			...deps,
			processGraphs: createDefaultTestProcessGraphRegistry(),
			processOperations: createProcessOperationCoordinator(),
			getSupervisor: () => supervisor,
		});
		const { id: instanceId } = deps.processes.create({
			processId: "ticket_issue_process",
			selectedTurnId: "plan_review",
			lifecycleStatus: "error",
			metadata: {
				externalRef: "JRA-123",
				retryForkPiEntryId: "stale",
				retryFromTurnRecordId: "old",
				continueFromPiEntryId: "assistant-timeout",
				continueFromTurnRecordId: "old",
				continueSavedPrimaryLeafEntryId: "primary-leaf",
				continuePrompt: "Finish the summary.",
				failedTurnRecovery: { turnRecordId: "old", strategy: "continue" },
			},
		});
		const failed = deps.turnRecords.create({
			id: "trn_impl_2",
			instanceId,
			turnId: "implement",
			status: "failed",
			attemptNumber: 2,
			pathType: "primary",
			forkPiEntryId,
		});
		const result = await run(RetryFailedTurn, { instanceId });
		expect(result.ok).toBe(true);
		const current = deps.processes.getById(instanceId);
		expect(current).toMatchObject({ selectedTurnId: "implement", lifecycleStatus: "active" });
		expect(current?.metadata).toEqual({
			externalRef: "JRA-123",
			...(forkPiEntryId
				? { retryForkPiEntryId: "pi_pre_impl", retryFromTurnRecordId: failed.id }
				: {}),
		});
		if (current?.currentExecution?.kind !== "worker_start") throw new Error("Missing retry start");
		expect(deps.turnStarts.getById(current.currentExecution.id)).toMatchObject({
			startKind: "retry",
			turnType: "llm",
			recoveryTurnRecordId: failed.id,
			continuation: null,
			state: { modelSelectionProvenance: { kind: "inherited", source: "legacy_persisted" } },
		});
		expect(deps.turnRecords.listByInstance(instanceId)).toEqual([failed]);
		expect(deps.events.listByInstance(instanceId)).toMatchObject([
			{
				eventType: "retry_scheduled",
				data: {
					actor: SYSTEM_ACTOR,
					fromTurnId: "plan_review",
					toTurnId: "implement",
					failedTurnRecord: failed.id,
					retryForkPiEntryId: forkPiEntryId,
					attemptNumber: 2,
				},
			},
		]);
		expect(supervisor.spawnCalls).toEqual([instanceId]);
	});
});
