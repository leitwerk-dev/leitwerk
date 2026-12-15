import type { TurnId } from "@leitwerk-dev/domain";
import {
	type AutomaticTurnDefinition,
	automaticTurn,
	type CompiledProcess,
	compileProcess,
	defineProcess,
	type ExtensionProcessDefinition,
	emptyParamsCodec,
	type HumanTurnDefinition,
	humanTurn,
	type LlmTurnDefinition,
	llmTurn,
	type ProcessActionDefinition,
	type TurnDefinition,
} from "@leitwerk-dev/process-sdk";
import { createTestLlmTurn } from "./turn-fixtures.js";

export function createFixtureLlmTurn(
	description: string,
	overrides: Partial<LlmTurnDefinition<string, Record<string, never>, Record<string, never>>> = {},
): LlmTurnDefinition<string, Record<string, never>, Record<string, never>> {
	return llmTurn({
		availableTools: [],
		description,
		branchType: "primary",
		context: "fresh",
		prompt: async () => description,
		turnResultMarkdown: overrides.publishedProduct ? { mode: "assistant_output" } : undefined,
		turnEnd: { outcome: "done", params: {}, complete: true },
		...overrides,
	});
}

export function createFixtureHumanTurn(
	overrides: Partial<HumanTurnDefinition<Record<string, never>, Record<string, never>>> = {},
): HumanTurnDefinition<Record<string, never>, Record<string, never>> {
	return humanTurn({
		description: "Review",
		reviewSemanticRef: "plan",
		actions: {
			mark_done: {
				label: "Mark done",
				acceptanceState: "accepted",
				complete: true,
			},
		},
		...overrides,
	});
}

export function createFixtureAutomaticTurn(
	description = "Automatic turn",
): AutomaticTurnDefinition<"done", Record<string, never>, Record<string, never>> {
	return automaticTurn<Record<string, never>, Record<string, never>, "done">({
		description,
		run: async () => ({ outcome: "done", params: {} }),
		turnEnd: { outcome: "done", params: {}, complete: true },
	});
}

function ensureFixtureTurnIsValid(
	definition: TurnDefinition<Record<string, never>, Record<string, never>>,
): TurnDefinition<Record<string, never>, Record<string, never>> {
	if (definition.kind === "human" && Object.keys(definition.actions).length === 0) {
		return {
			...definition,
			actions: {
				__fixture_noop: { label: "No-op", acceptanceState: "neutral", complete: true },
			},
		};
	}
	if (
		(definition.kind === "llm" || definition.kind === "automatic") &&
		Object.keys(definition.outcomes ?? {}).length === 0 &&
		!definition.turnEnd
	) {
		return {
			...definition,
			turnEnd: { outcome: "done", params: {}, complete: true },
		} as TurnDefinition<Record<string, never>, Record<string, never>>;
	}
	return definition;
}

export function createFixtureProcess(input: {
	id: string;
	entry: TurnId;
	alternateEntries?: readonly TurnId[];
	turns?: Record<string, TurnDefinition<Record<string, never>, Record<string, never>>>;
}): ExtensionProcessDefinition<Record<string, never>, Record<string, never>> {
	const turns = input.turns ?? {};
	const entries = [input.entry, ...(input.alternateEntries ?? [])];
	return defineProcess<Record<string, never>, Record<string, never>>({
		id: input.id,
		displayName: input.id,
		entry: input.entry,
		...(input.alternateEntries ? { alternateEntries: input.alternateEntries } : {}),
		paramsCodec: emptyParamsCodec,
		stateCodec: emptyParamsCodec,
		initialState: () => ({}),
		turns:
			Object.keys(turns).length > 0
				? Object.fromEntries(
						Object.entries(turns).map(([turnId, definition]) => [
							turnId,
							ensureFixtureTurnIsValid(definition),
						]),
					)
				: Object.fromEntries(entries.map((turnId) => [turnId, createFixtureLlmTurn(turnId)])),
	});
}

export function createProcessGraphRegistry(
	processes: readonly ExtensionProcessDefinition[],
): ReadonlyMap<string, CompiledProcess> {
	return new Map(processes.map((process) => [process.id, compileProcess(process)]));
}

// Exercise the server's handling of legacy action implementations independently
// of the planner generated for the corresponding human turn.
export function withActionOverrides<P, S>(
	process: CompiledProcess<P, S>,
	overrides: readonly ProcessActionDefinition<P, S>[],
): CompiledProcess<P, S> {
	const actions = new Map(overrides.map((action) => [action.id, action]));
	return { ...process, server: { ...process.server, actions } };
}

export function createTurnOwnershipFixtureProcess(
	id = "turn_ownership_process",
): ExtensionProcessDefinition<Record<string, never>, Record<string, never>> {
	return createFixtureProcess({
		id,
		entry: "llm_turn",
		turns: {
			llm_turn: createFixtureLlmTurn("LLM turn"),
			automatic_turn: createFixtureAutomaticTurn(),
			human_turn: createFixtureHumanTurn(),
		},
	});
}

function requiredString(description: string, requiredErrorCode: string) {
	return { type: "string" as const, description, required: true, requiredErrorCode };
}

const summary = requiredString("summary", "summary_required");

function reviewTurns(reviewTurnId: string) {
	return {
		address_review: createTestLlmTurn("address_review", {
			comments_addressed: {
				description: "comments addressed",
				parameters: { summary },
				to: "verify_build",
			},
		}),
		verify_build: createTestLlmTurn("verify_build", {
			build_failing: { description: "build failing", parameters: { summary }, to: "fix_build" },
			build_passing: { description: "build passing", parameters: {}, to: "commit_and_complete" },
		}),
		fix_build: createTestLlmTurn("fix_build", {
			build_fixed: { description: "build fixed", parameters: { summary }, to: "verify_build" },
		}),
		commit_and_complete: createTestLlmTurn("commit_and_complete", {
			committed: { description: "committed", parameters: { summary }, to: reviewTurnId },
		}),
		[reviewTurnId]: humanTurn({
			description: "Review",
			reviewSemanticRef: "review",
			actions: { mark_done: { label: "Mark done", acceptanceState: "accepted", complete: true } },
		}),
	};
}

export function createTicketFixture(): ExtensionProcessDefinition {
	return {
		id: "ticket_issue_process",
		displayName: "ticket_issue_process",
		entry: "generate_plan",
		paramsCodec: emptyParamsCodec,
		stateCodec: emptyParamsCodec,
		initialState: () => ({}),
		turns: {
			generate_plan: createTestLlmTurn(
				"generate_plan",
				{
					plan_saved: {
						description: "plan saved",
						parameters: {
							summary,
							acceptanceCriteria: {
								type: "array",
								description: "criteria",
								items: { type: "string" },
								required: true,
								requiredErrorCode: "acceptance_criteria_required",
								minItems: 1,
								minItemsErrorCode: "acceptance_criteria_required",
							},
							planMarkdown: requiredString("plan markdown", "plan_markdown_required"),
						},
						to: "plan_review",
					},
				},
				{ resultSemanticRef: "plan", context: "fresh" },
			),
			plan_review: humanTurn({
				description: "Review",
				reviewSemanticRef: "plan",
				actions: {
					revision_requested: {
						label: "Request revision",
						acceptanceState: "requires_changes",
						to: "generate_plan",
					},
					plan_approved: { label: "Approve plan", acceptanceState: "accepted", to: "implement" },
				},
			}),
			implement: createTestLlmTurn("implement", {
				done: {
					description: "done",
					parameters: {
						summary,
						changedProjects: {
							type: "array",
							description: "changed projects",
							items: { type: "string" },
						},
					},
					to: "handoff_review",
				},
			}),
			handoff_review: createTestLlmTurn("handoff_review", {
				created: { description: "created", parameters: {}, to: "run_llm_review" },
			}),
			run_llm_review: createTestLlmTurn(
				"run_llm_review",
				{
					issues_found: {
						description: "issues found",
						parameters: {
							reviewMarkdown: requiredString("review", "review_markdown_required"),
							issueCount: {
								type: "number",
								description: "count",
								minimum: 0,
								minimumErrorCode: "invalid_issue_count",
								invalidErrorCode: "invalid_issue_count",
							},
						},
						to: "address_review",
					},
					no_issues: { description: "no issues", parameters: {}, to: "implementation_review" },
				},
				{ resultSemanticRef: "review" },
			),
			...reviewTurns("implementation_review"),
		},
	};
}

export function createDefaultTestProcessGraphRegistry() {
	return createProcessGraphRegistry([
		createTicketFixture(),
		{
			id: "mr_polish_process",
			displayName: "mr_polish_process",
			entry: "address_review",
			paramsCodec: emptyParamsCodec,
			stateCodec: emptyParamsCodec,
			initialState: () => ({}),
			turns: reviewTurns("mr_polish_review"),
		},
	]);
}
