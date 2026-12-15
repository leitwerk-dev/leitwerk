import { type LlmTurnDefinition, llmTurn } from "@leitwerk-dev/process-sdk";

type TestLlmTurnOverrides<TOutcome extends string, TParams = unknown, TState = unknown> = Omit<
	Partial<LlmTurnDefinition<TOutcome, TParams, TState>>,
	"kind" | "outcomes"
>;

export function createTestLlmTurn<TOutcome extends string, TParams = unknown, TState = unknown>(
	id: string,
	outcomes: NonNullable<LlmTurnDefinition<TOutcome, TParams, TState>["outcomes"]>,
	overrides: TestLlmTurnOverrides<TOutcome, TParams, TState> = {},
): LlmTurnDefinition<TOutcome, TParams, TState> {
	const prompt = overrides.prompt ?? (async () => id);
	return llmTurn<TParams, TState, TOutcome>({
		description: id,
		availableTools: [],
		completionMode: "turn_end",
		branchType: "primary",
		context: "full",
		...overrides,
		prompt,
		outcomes,
	});
}
