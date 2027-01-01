import type { PiPromptOptions } from "@leitwerk-dev/process-sdk";
import { describe, expect, it, vi } from "vitest";
import type { WorkerOperationEmission } from "./diagnostics.js";
import { executeLogicalPromptPlan, runMissingToolRecovery } from "./logical-prompt-runner.js";
import type { PiTreeHandle } from "./pi-adapter.js";
import { createTestLlmTurn } from "./test-helpers/llm-turn.js";
import { createManualWorkerRuntimeScheduler } from "./test-helpers/manual-scheduler.test-helper.js";
import { createTurnOutcomeToolSession } from "./turn-outcome-tool-session.js";

const turnDef = createTestLlmTurn({
	description: "Save a plan",
	prompt: () => "Create a plan",
	turnResultMarkdown: { mode: "outcome_tool_argument", parameterName: "markdown", required: true },
});

describe("executeLogicalPromptPlan terminal acknowledgement", () => {
	it("keeps accepted outcome Markdown and traces an ignored acknowledgement failure", async () => {
		const emissions: WorkerOperationEmission[] = [];
		const toolSession = createTurnOutcomeToolSession({ turnId: "plan", turnDef });
		const promptCustom = vi.fn(async (_message: unknown, options: PiPromptOptions) => {
			const outcomeTool = options.tools?.find((tool) => tool.name === "plan_saved");
			await outcomeTool?.execute({ markdown: "## Durable plan" });
			options.terminalAcknowledgement?.markFailed("provider unavailable");
			return {
				startLeafId: "user-1",
				endLeafId: "assistant-error",
				createdEntryIds: ["assistant-error"],
				resultEntryId: "assistant-error",
				assistantMarkdown: null,
			};
		});
		const piHandle = {
			promptCustom,
			getTree: () => [],
			getLeafId: () => "assistant-error",
			getEntry: () => undefined,
			subscribe: () => () => {},
			abortTurn: async () => {},
		} as unknown as PiTreeHandle;

		const result = await executeLogicalPromptPlan({
			plan: {
				continueUserPrompt: "Create a plan",
				identifiedPrompt: { kind: "turn_prompt", startRecordId: "start_plan", purpose: "kickoff" },
			},
			turnId: "plan",
			turnRecordId: "trn_plan_1",
			piHandle,
			turnDef,
			toolSession,
			scheduler: createManualWorkerRuntimeScheduler(),
			emit: (emission) => emissions.push(emission),
			reportFailedTurn: async () => {
				throw new Error("unexpected failed turn");
			},
		});

		expect(result.resolvedOutcome).toEqual({ outcome: "plan_saved", params: {} });
		expect(result.completionState.markdownState.markdown).toBe("## Durable plan");
		expect(emissions).toContainEqual({
			kind: "trace",
			payload: {
				level: "warn",
				code: "turn.terminal_acknowledgement_failed_ignored",
				message: "provider unavailable",
				turnRecordId: "trn_plan_1",
				turnId: "plan",
			},
		});
	});
});

it("carries Pi argument-validation errors into outcome recovery without executing the tool", async () => {
	const toolSession = createTurnOutcomeToolSession({ turnId: "plan", turnDef });
	const entry = {
		id: "tool-error",
		parentId: "call",
		type: "message",
		timestamp: "2026-10-07T10:29:21Z",
		message: {
			role: "toolResult",
			toolName: "plan_saved",
			isError: true,
			content: [{ type: "text", text: "assessment.findings must be an object" }],
		},
	};
	const piHandle = {
		getTree: () => [],
		promptCustom: async () => ({
			startLeafId: "user",
			endLeafId: "reply",
			resultEntryId: "reply",
			createdEntryIds: ["tool-error", "reply"],
			assistantMarkdown: null,
		}),
		getLeafId: () => "reply",
		getEntry: (id: string) => (id === entry.id ? entry : undefined),
		subscribe: () => () => {},
		abortTurn: async () => {},
	} as unknown as PiTreeHandle;
	const result = await executeLogicalPromptPlan({
		plan: {
			continueUserPrompt: "Submit findings",
			identifiedPrompt: { kind: "turn_prompt", startRecordId: "start_plan", purpose: "kickoff" },
		},
		turnId: "plan",
		turnRecordId: "record",
		piHandle,
		turnDef,
		toolSession,
		scheduler: createManualWorkerRuntimeScheduler(),
		reportFailedTurn: async () => {
			throw new Error("Unexpected turn failure");
		},
	});
	const recovery = toolSession.resolveMissingToolRecovery(result.completionState);
	expect(recovery?.failureCode).toBe("outcome_rejected");
	expect(recovery?.rejectedOutcome?.errors).toEqual(["assessment.findings must be an object"]);
	expect(result.resolvedOutcome).toBeNull();
});

it("adds sharper guidance when a retry repeats the same validation rejection", async () => {
	const turnDef = createTestLlmTurn({
		description: "Address review feedback",
		prompt: () => "Address feedback",
		outcomes: {
			changes_ready: {
				description: "Ready",
				parameters: {
					titleChange: {
						type: "object",
						description: "Optional rename",
						properties: { title: { type: "string" } },
						requiredProperties: ["title"],
						additionalProperties: false,
					},
				},
				complete: true,
			},
		},
	});
	const toolSession = createTurnOutcomeToolSession({
		turnId: "revise",
		turnDef,
		validateOutcome: async ({ params }) => {
			if (params.titleChange) return ["titleChange: omit unless a rename was requested"];
			return [];
		},
	});
	const changesReady = toolSession.tools.find((t) => t.name === "changes_ready");
	expect(changesReady).toBeDefined();

	// Passing null for an optional object parameter is stripped before validateOutcome.
	const nullResult = await changesReady?.execute({ titleChange: null }, {} as never);
	expect(nullResult).toMatchObject({ status: "ok", outcome: "changes_ready" });
	toolSession.reset();

	// Simulate repeated identical rejection across missing-tool recovery prompts.
	await changesReady?.execute({ titleChange: { title: "" } }, {} as never);
	const initialState = toolSession.getCompletionState();
	const seenPrompts: string[] = [];
	await runMissingToolRecovery({
		turnId: "revise",
		turnRecordId: "trn_1",
		piHandle: { branch: async () => undefined } as unknown as PiTreeHandle,
		initialAttempt: {
			completionState: initialState,
			promptResult: {
				resultEntryId: "entry_1",
				assistantMarkdown: "",
				stopReason: "stop",
			},
			resolvedOutcome: null,
		},
		toolSession,
		executeLogicalPromptPlan: async (plan) => {
			expect(plan.submissionTools).toContain("abort_turn");
			expect(plan.submissionTools).not.toContain("bash");
			seenPrompts.push(plan.continueUserPrompt ?? "");
			toolSession.reset();
			await changesReady?.execute({ titleChange: { title: "" } }, {} as never);
			return {
				completionState: toolSession.getCompletionState(),
				promptResult: {
					resultEntryId: "entry_2",
					assistantMarkdown: "",
					stopReason: "stop",
				},
				resolvedOutcome: null,
			};
		},
	});
	expect(seenPrompts).toHaveLength(2);
	expect(seenPrompts[0]).not.toContain("same validation errors");
	expect(seenPrompts[1]).toContain("Your previous retry failed with the same validation errors");
});
