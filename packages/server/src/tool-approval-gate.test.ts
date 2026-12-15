import { describe, expect, it, onTestFinished, vi } from "vitest";
import { closeDatabase } from "./db/database.js";
import { buildProcessActionRegistry } from "./process-action-registry.js";
import { createProcessEngine } from "./process-engine/engine.js";
import { createProcessOperationCoordinator } from "./process-operation-coordinator.js";
import {
	createFixtureProcess,
	createProcessGraphRegistry,
} from "./test-helpers/process-fixtures.js";
import { createTestDeps } from "./test-helpers/unit-deps.js";
import { createToolApprovalGate } from "./tool-approval-gate.js";

function createGateFixture() {
	const repos = createTestDeps();
	const process = repos.processes.create({
		processId: "approval_process",
		selectedTurnId: "run",
		lifecycleStatus: "active",
	});
	const turn = repos.turnRecords.create({
		instanceId: process.id,
		turnId: "run",
		status: "running",
	});
	const processOperations = createProcessOperationCoordinator();
	const gate = createToolApprovalGate({ repos, processOperations, broadcaster: repos.broadcaster });
	onTestFinished(() => {
		gate.cancelTurn(process.id, turn.id);
		closeDatabase(repos.db);
	});
	return { repos, process, turn, gate, processOperations };
}

describe("tool approval gate", () => {
	it.each([
		"accepted",
		"feedback",
		"declined",
		"cancelled",
	] as const)("invalidates connected clients when approval opens and becomes %s", async (outcome) => {
		const { repos, process, turn, gate } = createGateFixture();
		const broadcast = vi.spyOn(repos.broadcaster, "sendDurable");
		const input = {
			instanceId: process.id,
			turnRecordId: turn.id,
			toolCallId: "review-call",
			toolName: "tracker_create_issue",
			arguments: { title: "Review the garden" },
		};
		const first = gate.review(input);
		const replay = gate.review(input);
		expect(broadcast).toHaveBeenCalledExactlyOnceWith(
			"process.event",
			expect.objectContaining({ eventType: "tool_approval_updated" }),
			process.id,
		);
		const request = gate.listOpen(process.id)[0];
		if (!request) throw new Error("Missing approval");
		if (outcome === "cancelled") gate.cancelTurn(process.id, turn.id);
		else
			await gate.resolve(
				process.id,
				request.id,
				outcome === "feedback" ? { kind: outcome, feedback: "Add reminders" } : { kind: outcome },
				{ id: "operator", kind: "user", provider: null },
			);
		await Promise.all([first, replay]);
		expect(broadcast).toHaveBeenCalledTimes(2);
		expect(gate.listOpen(process.id)).toEqual([]);
	});

	it.each([
		"accepted",
		"cancelled",
	] as const)("settles every replayed waiter when %s", async (outcome) => {
		const { process, turn, gate } = createGateFixture();
		const requestInput = {
			instanceId: process.id,
			turnRecordId: turn.id,
			toolCallId: "replayed-call",
			toolName: "dangerous_tool",
			arguments: { value: 1 },
		};
		const first = gate.review(requestInput);
		const replay = gate.review(requestInput);
		const requests = gate.listOpen(process.id);
		expect(requests).toHaveLength(1);
		const request = requests[0];
		if (!request) throw new Error("Expected approval request");
		if (outcome === "cancelled") gate.cancelTurn(process.id, turn.id);
		else
			await gate.resolve(
				process.id,
				request.id,
				{ kind: "accepted" },
				{ id: "operator", kind: "user", provider: null },
			);
		await expect(Promise.all([first, replay])).resolves.toEqual([
			{ kind: outcome === "cancelled" ? "declined" : "accepted" },
			{ kind: outcome === "cancelled" ? "declined" : "accepted" },
		]);
	});
	it("does not reuse approval for a different tool call in the same turn", async () => {
		const { repos, process, turn: turnRecord, gate } = createGateFixture();
		const first = gate.review({
			instanceId: process.id,
			turnRecordId: turnRecord.id,
			toolCallId: "call-1",
			toolName: "dangerous_tool",
			arguments: { value: 1 },
		});
		const request = repos.toolApprovalRequests.listByInstance(process.id)[0];
		if (!request) throw new Error("Expected approval request");

		await gate.resolve(
			process.id,
			request.id,
			{ kind: "accepted" },
			{
				id: "operator",
				kind: "user",
				provider: null,
			},
		);
		await expect(first).resolves.toEqual({ kind: "accepted" });

		const second = gate.review({
			instanceId: process.id,
			turnRecordId: turnRecord.id,
			toolCallId: "call-2",
			toolName: "dangerous_tool",
			arguments: { value: 2 },
		});
		expect(repos.toolApprovalRequests.listByInstance(process.id)).toHaveLength(2);

		gate.cancelTurn(process.id, turnRecord.id);
		await expect(second).resolves.toEqual({ kind: "declined" });
	});

	it.each([
		"failed",
		"superseded",
		"succeeded",
	] as const)("cancels approvals and settles waiters when the turn becomes %s without worker cancellation", async (status) => {
		const { repos, process, turn, gate, processOperations } = createGateFixture();
		const processGraphs = createProcessGraphRegistry([
			createFixtureProcess({ id: process.processId, entry: turn.turnId }),
		]);
		const engine = createProcessEngine({
			...repos,
			processOperations,
			processGraphs,
			getProcessActionRegistry: () => buildProcessActionRegistry({ processes: processGraphs }),
			getSupervisor: () => undefined,
			afterRecord: () => gate.reconcile(process.id),
		});
		const pending = gate.review({
			instanceId: process.id,
			turnRecordId: turn.id,
			toolCallId: "call-1",
			toolName: "dangerous_tool",
			arguments: { value: 1 },
		});
		const correlation = {
			instanceId: process.id,
			turnRecordId: turn.id,
			turnId: turn.turnId,
			turnType: turn.turnType,
			pathType: turn.pathType,
		};
		const result =
			status === "superseded"
				? await engine.abortProcess(process.id)
				: status === "failed"
					? await engine.recordTurnFailed(process.id, { ...correlation, errorSummary: "Failed" })
					: await engine.recordTurnOutcome(process.id, {
							...correlation,
							outcome: "done",
							params: {},
						});
		expect(result).toMatchObject({ ok: true });
		expect(repos.turnRecords.getById(turn.id)?.status).toBe(status);

		await expect(pending).resolves.toEqual({ kind: "declined" });
		expect(gate.listOpen(process.id)).toEqual([]);
		expect(repos.toolApprovalRequests.listByInstance(process.id)[0]).toMatchObject({
			status: "cancelled",
			resolvedAt: expect.any(String),
		});
	});

	it.each([
		"accepted",
		"feedback",
		"declined",
	] as const)("rejects a stale %s decision after a replacement turn starts", async (kind) => {
		const { repos, process, turn: original, gate } = createGateFixture();
		const pending = gate.review({
			instanceId: process.id,
			turnRecordId: original.id,
			toolCallId: "call-1",
			toolName: "dangerous_tool",
			arguments: { value: 1 },
		});
		const request = gate.listOpen(process.id)[0];
		if (!request) throw new Error("Expected approval request");
		// Persisted requests from before terminal cancellation was enforced can remain open.
		repos.turnRecords.update(original.id, { status: "failed" });
		const replacement = repos.turnRecords.create({
			instanceId: process.id,
			turnId: "run",
			status: "running",
		});

		await expect(
			gate.resolve(
				process.id,
				request.id,
				kind === "feedback" ? { kind, feedback: "Change the title" } : { kind },
				{ id: "operator", kind: "user", provider: null },
			),
		).resolves.toBeNull();
		await expect(pending).resolves.toEqual({ kind: "declined" });
		expect(repos.turnRecords.getById(replacement.id)?.status).toBe("running");
		expect(gate.listOpen(process.id)).toEqual([]);
	});
});
