import type { ProcessInstance } from "@leitwerk-dev/domain";
import { createTestProcessInstance } from "@leitwerk-dev/extension-runtime/testing";
import {
	automaticTurn,
	compileProcess,
	type DefinedProcessInput,
	emptyParamsCodec,
	externalTurn,
	type HumanTurnDefinition,
	humanTurn,
	llmTurn,
} from "@leitwerk-dev/process-sdk";
import { describe, expect, it } from "vitest";
import { buildProcessActionRegistry } from "./process-action-registry.js";
import { withActionOverrides } from "./test-helpers/process-fixtures.js";
import { createTestLlmTurn } from "./test-helpers/turn-fixtures.js";

function buildRegistry({ server, ...input }: Partial<DefinedProcessInput>) {
	const process = compileProcess<unknown, unknown>({
		id: "ticket_issue_process",
		displayName: "Test process",
		entry: "plan_review",
		paramsCodec: emptyParamsCodec,
		stateCodec: {
			parse: (value) => value ?? {},
			serialize: (value) => value,
		},
		initialState: () => ({}),
		...input,
		turns: {
			plan_review: createPlanReviewTurn(),
			implement: createTestLlmTurn("implement", {
				done: { description: "Done", parameters: {}, complete: true },
			}),
			...input.turns,
		},
	});
	const graph = server?.actions ? withActionOverrides(process, server.actions) : process;
	return buildProcessActionRegistry({ processes: new Map([[graph.id, graph]]) });
}

function makeFakeAgent(overrides: Partial<ProcessInstance> = {}): ProcessInstance {
	return createTestProcessInstance({
		selectedTurnId: "plan_review",
		lifecycleStatus: "waiting",
		...overrides,
	});
}

function createPlanReviewTurn(overrides: Partial<HumanTurnDefinition> = {}) {
	return humanTurn({
		description: "Review the plan",
		reviewSemanticRef: "plan",
		actions: {
			approve_plan: { label: "Approve plan", acceptanceState: "accepted", complete: true },
			request_revision: {
				label: "Request revision",
				acceptanceState: "requires_changes",
				complete: true,
			},
		},
		...overrides,
	});
}

describe("ProcessActionRegistry", () => {
	it("registers standalone actions without surfacing them on the selected human turn", () => {
		const registry = buildRegistry({
			id: "test_process",
			displayName: "Test",
			server: { actions: [{ id: "do_thing", label: "Do thing", async plan() {} }] },
		});

		expect(
			registry.resolveAction(makeFakeAgent({ processId: "test_process" }), "do_thing"),
		).toBeDefined();
		expect(
			registry.resolveAction(makeFakeAgent({ processId: "test_process" }), "nonexistent"),
		).toBeUndefined();
		expect(
			registry.resolveAction(makeFakeAgent({ processId: "unknown_process" }), "do_thing"),
		).toBeUndefined();
		expect(registry.listVisibleActions("test_process", makeFakeAgent())).toEqual([]);
	});

	it("derives human-turn action visibility from the current turn without action-level mapping", () => {
		const registry = buildRegistry({
			server: {
				actions: [
					{ id: "approve_plan", label: "Approve", async plan() {} },
					{
						id: "request_revision",
						label: "Request revision",
						form: { id: "request_revision_form", title: "Request revision", fields: [] },
						async plan() {},
					},
				],
			},
		});

		expect(
			Boolean(registry.resolveAction(makeFakeAgent(), "approve_plan")?.resolvedTurnAction),
		).toBe(true);
		expect(
			Boolean(registry.resolveAction(makeFakeAgent(), "request_revision")?.resolvedTurnAction),
		).toBe(true);
		expect(
			Boolean(registry.resolveAction(makeFakeAgent(), "handoff_review")?.resolvedTurnAction),
		).toBe(false);
		expect(registry.listVisibleActions("ticket_issue_process", makeFakeAgent())).toEqual([
			expect.objectContaining({
				id: "approve_plan",
				label: "Approve plan",
				description: null,
				form: undefined,
			}),
			expect.objectContaining({
				id: "request_revision",
				label: "Request revision",
				description: null,
			}),
		]);
	});

	it("resolves current-turn scheduling previews without executing the action", () => {
		const registry = buildRegistry({
			server: {
				actions: [
					{
						id: "approve_plan",
						label: "Approve",
						preview: { kind: "terminal", lifecycleStatus: "aborted" },
						scheduling: { preview: { kind: "terminal", lifecycleStatus: "aborted" } },
						plan: async () => {
							throw new Error("Preview must not execute the action");
						},
					},
				],
			},
			turns: {
				plan_review: createPlanReviewTurn({
					actions: {
						approve_plan: {
							label: "Approve plan",
							acceptanceState: "accepted",
							trigger: "plan_approved",
							to: "implement",
							preview: { kind: "trigger", trigger: "plan_approved" },
							schedulable: true,
						},
					},
				}),
			},
		});
		const process = makeFakeAgent();

		expect(registry.resolveAction(process, "approve_plan")?.summary.preview).toMatchObject({
			candidateSelectedTurnId: "implement",
			lifecycleStatus: null,
		});
		expect(registry.resolveAction(process, "approve_plan")?.summary.supportsScheduling).toBe(true);
	});

	it.each([
		false,
		true,
	])("resolves unschedulable action previews (side effect: %s)", (sideEffect) => {
		const registry = buildRegistry({
			server: {
				actions: [
					{
						id: "approve_plan",
						label: "Approve",
						plan: async () => {},
						...(sideEffect
							? { executionMode: "side_effect" as const, execute: async () => {} }
							: {}),
					},
				],
			},
			turns: {
				plan_review: createPlanReviewTurn({
					actions: {
						approve_plan: {
							label: "Approve plan",
							acceptanceState: "accepted",
							description: "Approve the saved plan and continue.",
							trigger: "plan_approved",
							to: "implement",
							preview: { kind: "trigger", trigger: "plan_approved" },
						},
					},
				}),
			},
		});
		const process = makeFakeAgent();
		expect(registry.resolveAction(process, "approve_plan")?.summary.supportsScheduling).toBe(false);

		expect(registry.resolveAction(process, "approve_plan")?.summary.preview).toEqual({
			definition: { kind: "trigger", trigger: "plan_approved" },
			candidateSelectedTurnId: "implement",
			lifecycleStatus: null,
		});
		expect(registry.listVisibleActions("ticket_issue_process", process)).toEqual([
			expect.objectContaining({
				id: "approve_plan",
				label: "Approve plan",
				description: "Approve the saved plan and continue.",
				preview: expect.objectContaining({
					definition: { kind: "trigger", trigger: "plan_approved" },
					candidateSelectedTurnId: "implement",
					lifecycleStatus: null,
				}),
			}),
		]);
	});

	it.each([
		[
			{ kind: "fixed_turn", turnId: "implement" },
			{ candidateSelectedTurnId: "implement", lifecycleStatus: null },
		],
		[
			{ kind: "fixed_turn", turnId: null },
			{ candidateSelectedTurnId: null, lifecycleStatus: null },
		],
		[
			{ kind: "terminal", lifecycleStatus: "completed" },
			{ candidateSelectedTurnId: null, lifecycleStatus: "completed" },
		],
		[
			{ kind: "trigger", trigger: "approve_plan" },
			{ candidateSelectedTurnId: null, lifecycleStatus: "completed" },
		],
		[{ kind: "trigger", trigger: "unknown" }, null],
	] as const)("resolves server preview and scheduling targets for %j", (preview, target) => {
		const registry = buildRegistry({
			server: {
				actions: [
					{
						id: "inspect",
						label: "Inspect",
						scheduling: { preview },
						plan: async () => {
							throw new Error("Preview must not execute the action");
						},
					},
				],
			},
		});
		const process = makeFakeAgent();
		expect(registry.resolveAction(process, "inspect")?.summary.preview).toEqual(
			target ? { definition: preview, ...target } : null,
		);
		expect(registry.resolveAction(process, "inspect")?.summary.supportsScheduling).toEqual(
			target !== null,
		);
	});

	it("resolves UI human-turn actions from the selected turn", () => {
		const registry = buildRegistry({
			turns: {
				implementation_review: humanTurn({
					description: "Review the implementation",
					reviewSemanticRef: "review",
					actions: {
						accept_change: { label: "Accept", acceptanceState: "accepted", complete: true },
						apply_review: {
							label: "Revise",
							acceptanceState: "requires_changes",
							complete: true,
						},
					},
				}),
			},
		});
		const planProcess = makeFakeAgent();
		const implementationProcess = makeFakeAgent({ selectedTurnId: "implementation_review" });

		expect(
			registry.resolveAction(planProcess, "approve_plan", "ui")?.resolvedTurnAction,
		).toMatchObject({
			externalTrigger: undefined,
			turnId: "plan_review",
			acceptanceState: "accepted",
			semanticEntryRefKey: "plan",
		});
		expect(
			registry.resolveAction(implementationProcess, "apply_review", "ui")?.resolvedTurnAction,
		).toMatchObject({
			externalTrigger: undefined,
			turnId: "implementation_review",
			acceptanceState: "requires_changes",
			semanticEntryRefKey: "review",
		});
		expect(
			registry.resolveAction(planProcess, "accept_change", "ui")?.resolvedTurnAction,
		).toBeNull();
	});

	it("exposes errorActions on a parked LLM turn only while lifecycleStatus is error", () => {
		const registry = buildRegistry({
			id: "repair_process",
			entry: "watch",
			turns: {
				watch: humanTurn({
					description: "Watch for events",
					actions: {
						done: { label: "Done", acceptanceState: "accepted", complete: true },
					},
				}),
				repair: llmTurn({
					description: "Repair feedback",
					prompt: "Fix it",
					outcomes: {
						fixed: { description: "Fixed", parameters: {}, to: "watch" },
					},
					errorActions: {
						resume_waiting: {
							label: "Resume waiting",
							description: "Return to watching",
							// Dynamically loaded JS can supply fields excluded by the TypeScript definition.
							...{ externalTriggers: [{ id: "external", label: "External" }] },
							acceptanceState: "accepted",
							to: "watch",
						},
					},
				}),
			},
		});
		const activeProcess = makeFakeAgent({
			processId: "repair_process",
			selectedTurnId: "repair",
			lifecycleStatus: "active",
			stateJson: JSON.stringify({}),
		});
		const errorProcess = makeFakeAgent({
			processId: "repair_process",
			selectedTurnId: "repair",
			lifecycleStatus: "error",
			stateJson: JSON.stringify({}),
		});
		expect(registry.resolveAction(errorProcess, "resume_waiting", "external")?.visible).toBe(false);
		expect(
			registry.getSelectedTurnSummary("repair_process", {
				...activeProcess,
				lifecycleStatus: "waiting",
			})?.externalTriggers,
		).toEqual([]);
		expect(registry.listVisibleActions("repair_process", activeProcess)).toEqual([]);
		expect(registry.listVisibleActions("repair_process", errorProcess)).toMatchObject([
			{ id: "resume_waiting", label: "Resume waiting", description: "Return to watching" },
		]);
		expect(
			Boolean(registry.resolveAction(errorProcess, "resume_waiting")?.resolvedTurnAction),
		).toBe(true);
		expect(
			registry.resolveAction(errorProcess, "resume_waiting", "ui")?.resolvedTurnAction,
		).toMatchObject({
			externalTrigger: undefined,
			turnId: "repair",
			acceptanceState: "accepted",
		});
		expect(registry.resolveAction(errorProcess, "resume_waiting")?.summary.supportsScheduling).toBe(
			false,
		);
	});

	it("preserves human-turn actions, resolution, and scheduling while parked in error", () => {
		const registry = buildRegistry({
			id: "human_error_process",
			entry: "review",
			turns: {
				review: humanTurn({
					description: "Review",
					actions: {
						approve: {
							label: "Approve",
							acceptanceState: "accepted",
							schedulable: true,
							complete: true,
						},
					},
				}),
			},
		});
		const errorHuman = makeFakeAgent({
			processId: "human_error_process",
			selectedTurnId: "review",
			lifecycleStatus: "error",
			stateJson: JSON.stringify({}),
		});
		expect(registry.listVisibleActions("human_error_process", errorHuman)).toMatchObject([
			{ id: "approve", label: "Approve" },
		]);
		expect(registry.resolveAction(errorHuman, "approve", "ui")?.resolvedTurnAction).toMatchObject({
			externalTrigger: undefined,
			turnId: "review",
			acceptanceState: "accepted",
		});
		expect(registry.resolveAction(errorHuman, "approve")?.summary.supportsScheduling).toBe(true);
	});

	it("exposes external trigger summaries for the selected human turn", () => {
		const registry = buildRegistry({
			id: "poem_creator_process",
			entry: "poem_review",
			turns: {
				poem_review: humanTurn({
					description: "Review the poem",
					commentary: "Review the poem or trigger a revision externally.",
					actions: {
						request_poem_revision: {
							label: "Request poem revision",
							acceptanceState: "requires_changes",
							complete: true,
							externalTriggers: [
								{
									id: "poem_review_file",
									label: "Configured poem review file",
									description: "Write revision feedback to the poem review trigger file.",
								},
							],
						},
					},
				}),
			},
		});
		const process = makeFakeAgent({
			processId: "poem_creator_process",
			selectedTurnId: "poem_review",
			lifecycleStatus: "waiting",
			stateJson: JSON.stringify({}),
		});

		expect(registry.getSelectedTurnSummary("poem_creator_process", process)).toEqual({
			turnId: "poem_review",
			kind: "human",
			description: "Review the poem",
			commentary: "Review the poem or trigger a revision externally.",
			externalTriggers: [
				{
					id: "poem_review_file",
					kind: "human_action_external_trigger",
					label: "Configured poem review file",
					description: "Write revision feedback to the poem review trigger file.",
				},
			],
		});
		expect(
			registry.resolveAction(process, "request_poem_revision", "external")?.resolvedTurnAction,
		).toMatchObject({
			turnId: "poem_review",
			acceptanceState: "requires_changes",
			externalTrigger: { id: "poem_review_file", actionId: "request_poem_revision" },
		});
	});

	it("surfaces automatic selected turns as leitwerk-owned steps", () => {
		const registry = buildRegistry({
			id: "automatic_process",
			entry: "commit_and_merge",
			turns: {
				commit_and_merge: automaticTurn({
					description: "Commit and merge",
					run: () => ({ outcome: "done", params: {} }),
					turnEnd: { outcome: "done", params: {}, complete: true },
					waitFor: () => false,
					externalActions: {
						change_merged: {
							id: "change_merged",
							source: {
								kind: "example.change.merged",
								label: "Change merged",
								description: "Continue after the external change merges.",
								config: {},
							},
							to: "commit_and_merge",
						},
						private_pipeline_failed: {
							id: "private_pipeline_failed",
							source: {
								kind: "example.pipeline.failed",
								label: "Private pipeline failed",
								description: "Repair the private pipeline.",
								config: {},
							},
							when: ({ state }) => (state as { scope?: string }).scope !== "public-only",
							to: "commit_and_merge",
						},
					},
				}),
			},
		});
		const process = makeFakeAgent({
			processId: "automatic_process",
			selectedTurnId: "commit_and_merge",
			lifecycleStatus: "active",
		});

		expect(registry.getSelectedTurnSummary("automatic_process", process)).toEqual({
			turnId: "commit_and_merge",
			kind: "automatic",
			description: "Commit and merge",
			commentary: null,
			externalTriggers: [],
		});

		const waitingProcess = makeFakeAgent({
			processId: "automatic_process",
			selectedTurnId: "commit_and_merge",
			lifecycleStatus: "waiting",
			stateJson: JSON.stringify({ scope: "public-only" }),
		});
		expect(registry.getSelectedTurnSummary("automatic_process", waitingProcess)).toEqual({
			turnId: "commit_and_merge",
			kind: "automatic",
			description: "Commit and merge",
			commentary: null,
			externalTriggers: [
				{
					id: "commit_and_merge:change_merged",
					externalActionId: "change_merged",
					kind: "example.change.merged",
					sourceKind: "example.change.merged",
					label: "Change merged",
					description: "Continue after the external change merges.",
				},
			],
		});
	});

	it("resolves selected external turns without UI actions", () => {
		const externalCompletionTurn = externalTurn({
			description: "Wait for an external completion trigger",
			routes: [
				{
					source: {
						kind: "example.file.presence",
						label: "Prompt-complete file",
						description: "Write to the prompt-complete trigger file.",
						config: { path: "/tmp/complete-prompt" },
					},
					complete: true,
				},
			],
		});

		const registry = buildRegistry({
			id: "single_prompt_external_complete_process",
			entry: "await_external_prompt_completion",
			turns: { await_external_prompt_completion: externalCompletionTurn },
		});
		const process = makeFakeAgent({
			processId: "single_prompt_external_complete_process",
			selectedTurnId: "await_external_prompt_completion",
			lifecycleStatus: "waiting",
		});

		expect(registry.listVisibleActions("single_prompt_external_complete_process", process)).toEqual(
			[],
		);
		expect(
			registry.getSelectedTurnSummary("single_prompt_external_complete_process", process),
		).toEqual({
			turnId: "await_external_prompt_completion",
			kind: "external",
			description: "Wait for an external completion trigger",
			commentary: null,
			externalTriggers: [
				{
					id: "await_external_prompt_completion:example.file.presence:0",
					kind: "example.file.presence",
					label: "Prompt-complete file",
					description: "Write to the prompt-complete trigger file.",
				},
			],
		});
		expect(
			registry.resolveAction(process, "complete_external_prompt", "external")?.resolvedTurnAction ??
				null,
		).toBeNull();
	});
});
