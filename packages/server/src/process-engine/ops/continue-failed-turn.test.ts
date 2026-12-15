import { buildFailedTurnRecoveryMetadata } from "@leitwerk-dev/domain";
import { describe, expect, it } from "vitest";
import { createProcessOperationCoordinator } from "../../process-operation-coordinator.js";
import { ProcessSessionReader } from "../../process-session-store.js";
import { createFakeWorkerSupervisor } from "../../test-helpers/fake-worker-supervisor.js";
import { createOwnedTestDeps } from "../../test-helpers/owned-test-deps.js";
import { createDefaultTestProcessGraphRegistry } from "../../test-helpers/process-fixtures.js";
import { createEngineRunner } from "../runner.js";
import { ContinueFailedTurn } from "./continue-failed-turn.js";

async function continueFailedTurn(options: {
	metadata?: Record<string, unknown>;
	pathType?: "primary" | "root_branch";
	errorSummary?: string;
	prompt?: string;
}) {
	const deps = createOwnedTestDeps();
	const { id: instanceId } = deps.processes.create({
		processId: "ticket_issue_process",
		selectedTurnId: "implement",
		lifecycleStatus: "error",
		metadata: options.metadata,
		stateJson: JSON.stringify({
			semanticEntryRefs: {
				currentPrimaryPathLeaf: { entryId: "primary", turnRecordId: "previous" },
			},
		}),
	});
	const failed = deps.turnRecords.create({
		id: "failed",
		instanceId,
		turnId: "implement",
		status: "failed",
		attemptNumber: 2,
		modelProfileId: "claude_fast",
		pathType: options.pathType ?? "primary",
		startedAt: "2026-04-25T10:00:00.000Z",
		resultPiEntryId: "saved",
		errorClass: "infrastructure",
		errorSummary: options.errorSummary,
	});
	const entries = [
		{
			type: "session",
			version: 3,
			id: "session",
			cwd: "/tmp",
			timestamp: "2026-04-25T09:00:00.000Z",
		},
		{
			type: "message",
			id: "primary",
			parentId: null,
			timestamp: "2026-04-25T09:30:00.000Z",
			message: { role: "assistant", content: "Primary" },
		},
		{
			type: "message",
			id: "saved",
			parentId: "primary",
			timestamp: "2026-04-25T10:00:01.000Z",
			message: { role: "assistant", content: "Saved" },
		},
	];
	const sessionReader = new ProcessSessionReader({
		readSnapshotHandle: async () => ({
			signature: "test",
			load: async () => entries.map((e) => JSON.stringify(e)).join("\n"),
		}),
	});
	const supervisor = createFakeWorkerSupervisor();
	const run = createEngineRunner({
		...deps,
		sessionReader,
		processOperations: createProcessOperationCoordinator(),
		processGraphs: createDefaultTestProcessGraphRegistry(),
		getSupervisor: () => supervisor,
	});
	const result = await run(ContinueFailedTurn, {
		instanceId,
		turnRecordId: failed.id,
		options: { prompt: options.prompt },
	});
	const current = deps.processes.getById(instanceId);
	const start =
		current?.currentExecution?.kind === "worker_start"
			? deps.turnStarts.getById(current.currentExecution.id)
			: null;
	expect(deps.turnRecords.listByInstance(instanceId)).toEqual([failed]);
	return { result, current, start, events: deps.events.listByInstance(instanceId) };
}

describe("ContinueFailedTurn", () => {
	it("continues legacy terminal recording failures without recovery metadata", async () => {
		const { result, current } = await continueFailedTurn({
			errorSummary: "Server could not durably record worker turn outcome: invalid transition",
		});
		expect(result.ok).toBe(true);
		expect(current).toMatchObject({
			lifecycleStatus: "active",
			metadata: {
				continueFromTurnRecordId: "failed",
				continueFromPiEntryId: "saved",
				continuePrompt: "continue",
			},
		});
	});
	it("rejects unrelated infrastructure failures without recovery metadata", async () => {
		const { result, current, start, events } = await continueFailedTurn({
			errorSummary: "Worker unavailable",
		});
		expect(result).toMatchObject({ ok: false, code: "invalid_transition" });
		expect(current?.lifecycleStatus).toBe("error");
		expect(start?.state.kind).toBe("accepted");
		expect(events).toHaveLength(0);
	});
	it.each([
		["primary", { continuePrompt: "Persisted instructions." }, "Persisted instructions."],
		["root_branch", {}, "Please finish the result."],
	] as const)("preserves recovery instructions and branch lineage for %s", async (pathType, storedPrompt, expectedPrompt) => {
		const recovery = buildFailedTurnRecoveryMetadata("failed", {
			suggestedContinuePrompt: "Please finish the result.",
		});
		const { result, current, start, events } = await continueFailedTurn({
			pathType,
			metadata: {
				...recovery,
				externalRef: "JRA-123",
				retryForkPiEntryId: "stale",
				retryFromTurnRecordId: "old",
				continueSavedPrimaryLeafEntryId: "stale",
				...storedPrompt,
			},
		});
		expect(result.ok).toBe(true);
		// This catalog has no profiles. Retain the request on the start only.
		expect(current?.selectedTurnModelProfileId).toBeNull();
		expect(current?.metadata).toEqual({
			...recovery,
			externalRef: "JRA-123",
			continueFromTurnRecordId: "failed",
			continueFromPiEntryId: "saved",
			continuePrompt: expectedPrompt,
			...(pathType === "root_branch" ? { continueSavedPrimaryLeafEntryId: "primary" } : {}),
		});
		expect(start).toMatchObject({
			startKind: "continue",
			turnType: "llm",
			recoveryTurnRecordId: "failed",
			continuation: {
				continueFromPiEntryId: "saved",
				continuePrompt: expectedPrompt,
				savedPrimaryLeafEntryId: "primary",
			},
			state: { requestedModelProfileId: "claude_fast" },
		});
		expect(events).toMatchObject([
			{
				eventType: "continue_scheduled",
				data: {
					continueFromTurnRecordId: "failed",
					continueFromPiEntryId: "saved",
					continuePrompt: expectedPrompt,
					attemptNumber: 2,
				},
			},
		]);
	});
});
