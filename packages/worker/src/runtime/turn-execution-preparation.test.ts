import type { ResolvedWorkerProcess } from "@leitwerk-dev/extension-runtime";
import { createTestProcessInstance } from "@leitwerk-dev/extension-runtime/testing";
import { type LlmTurnDefinition, TurnPreparationSupersededError } from "@leitwerk-dev/process-sdk";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { workerProcess } from "../test-helpers/worker-process.js";
import type { PreparedLlmSession } from "./bootstrap-session.js";

const executeLlmTurn = vi.fn();
vi.mock("./llm-turn-execution.js", () => ({ executeLlmTurn }));

const { executeSelectedTurn } = await import("./turn-execution.js");

function session(process: ResolvedWorkerProcess, checkpoint?: unknown): PreparedLlmSession {
	const definition = process.turns.get("analyze")?.definition;
	if (definition?.kind !== "llm") throw new Error("Missing test turn");
	return {
		definition,
		params: process.params,
		state: process.state,
		runtime: process.runtime,
		processSnapshot: createTestProcessInstance({
			id: "proc_1",
			processId: "test_process",
			selectedTurnId: "analyze",
			currentExecution: { kind: "worker_start", id: "start_1" },
			paramsJson: "{}",
			stateJson: "{}",
		}),
		projectSnapshots: [],
		kind: "llm",
		selectedTurnId: "analyze",
		startRecordId: "start_1",
		proposedTurnRecordId: "turn_1",
		startAccepted: true,
		continuation: null,
		...(checkpoint === undefined
			? {}
			: { llmPreparation: { sourceTurnRecordId: "turn_1", data: checkpoint } }),
		treeFile: "/tmp/tree.jsonl",
		workspaceRoot: "/tmp/workspace",
		piAvailable: true,
		preparedTurnStart: {
			pathType: "primary",
			contextMode: "fresh",
			startTarget: { kind: "root" },
			forkPiEntryId: null,
		},
		integrationTools: [],
		settings: {
			heartbeatIntervalMs: 30_000,
			turnMaxDurationMs: 30_000,
			turnInactivityTimeoutMs: 10_000,
			turnAbortGracePeriodMs: 1_000,
		},
	};
}

const scheduler = {
	setTimeout,
	clearTimeout,
	setInterval,
	clearInterval,
	sleep: async () => {},
	now: () => new Date(),
};

async function run(definition: LlmTurnDefinition, checkpoint?: unknown) {
	const emissions: unknown[] = [];
	const process = workerProcess("analyze", definition);
	const result = await executeSelectedTurn({
		session: session(process, checkpoint),
		piHandle: {} as never,
		turnRecordId: "turn_1",
		targetedInputs: [],
		scheduler,
		resultImageTools: { create: () => null },
		integrationTools: [],
		signal: new AbortController().signal,
		emit: (emission) => emissions.push(emission),
	});
	return { emissions, result };
}

describe("LLM turn preparation execution", () => {
	beforeEach(() => {
		executeLlmTurn.mockReset();
		executeLlmTurn.mockResolvedValue({
			kind: "protocol",
			type: "worker.turn_outcome",
			payload: {
				outcome: "done",
				params: {},
				turnId: "analyze",
				turnRecordId: "turn_1",
				turnType: "llm",
				pathType: "primary",
			},
		});
	});

	it("checkpoints preparation before invoking the LLM", async () => {
		const prepare = vi.fn(async () => ({ snapshotDir: "/tmp/snapshot" }));
		const { emissions, result } = await run({
			kind: "llm",
			description: "Analyze",
			availableTools: [],
			branchType: "primary",
			context: "fresh",
			prepare,
			prompt: () => "Analyze",
			turnEnd: { outcome: "done", complete: true },
		});

		expect(prepare).toHaveBeenCalledOnce();
		expect(emissions).toContainEqual({
			kind: "prepared",
			turnRecordId: "turn_1",
			data: { snapshotDir: "/tmp/snapshot" },
		});
		expect(executeLlmTurn).toHaveBeenCalledWith(
			expect.objectContaining({ prepared: { snapshotDir: "/tmp/snapshot" } }),
		);
		expect(result.terminal).toMatchObject({
			type: "worker.turn_outcome",
			payload: { outcome: "done" },
		});
	});

	it("reuses a durable checkpoint without running preparation again", async () => {
		const prepare = vi.fn();
		await run(
			{
				kind: "llm",
				description: "Analyze",
				availableTools: [],
				branchType: "primary",
				context: "fresh",
				prepare,
				prompt: () => "Analyze",
				turnEnd: { outcome: "done", complete: true },
			},
			{ snapshotDir: "/tmp/checkpoint" },
		);

		expect(prepare).not.toHaveBeenCalled();
		expect(executeLlmTurn).toHaveBeenCalledWith(
			expect.objectContaining({ prepared: { snapshotDir: "/tmp/checkpoint" } }),
		);
	});

	it("fails the LLM turn before prompting when preparation fails", async () => {
		const { result, emissions } = await run({
			kind: "llm",
			description: "Analyze",
			availableTools: [],
			branchType: "primary",
			context: "fresh",
			prepare: async (ctx) => {
				ctx.reportDiagnostic?.({
					level: "warn",
					code: "example.preparation",
					message: "Download failed",
					details: { durationMs: 10 },
				});
				throw new Error("snapshot unavailable");
			},
			prompt: () => "Analyze",
			turnEnd: { outcome: "done", complete: true },
		});

		expect(executeLlmTurn).not.toHaveBeenCalled();
		expect(emissions).toContainEqual({
			kind: "trace",
			payload: {
				level: "warn",
				code: "example.preparation",
				message: "Download failed",
				details: { durationMs: 10 },
				turnRecordId: "turn_1",
				turnId: "analyze",
				timestamp: expect.any(String),
			},
		});
		expect(result.terminal).toMatchObject({
			type: "worker.turn_failed",
			payload: {
				turnRecordId: "turn_1",
				errorClass: "infrastructure",
				errorSummary: expect.stringContaining("snapshot unavailable"),
			},
		});
	});

	it("preserves typed preparation_superseded failure code and stops before prompting", async () => {
		const { result, emissions } = await run({
			kind: "llm",
			description: "Fix CI",
			availableTools: [],
			branchType: "primary",
			context: "fresh",
			prepare: async () => {
				throw new TurnPreparationSupersededError("CI failure is no longer current", {
					reason: "pipeline_not_failed",
					pipelineId: 42,
				});
			},
			prompt: () => "Fix CI",
			turnEnd: { outcome: "done", complete: true },
		});

		expect(executeLlmTurn).not.toHaveBeenCalled();
		expect(emissions.some((e) => (e as { kind?: string }).kind === "prepared")).toBe(false);
		expect(result.terminal).toMatchObject({
			type: "worker.turn_failed",
			payload: {
				turnRecordId: "turn_1",
				errorClass: "infrastructure",
				failureCode: "preparation_superseded",
				errorSummary: "Turn 'analyze' preparation failed: CI failure is no longer current",
				failureDetails: { reason: "pipeline_not_failed", pipelineId: 42 },
			},
		});
	});
});
