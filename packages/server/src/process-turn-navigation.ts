import type { ProcessLifecycleStatus } from "@leitwerk-dev/domain";
import type { ProcessGraphView } from "@leitwerk-dev/process-sdk";
import type { ProcessTimelineIteration, ProcessTimelineTurnSummary } from "@leitwerk-dev/protocol";

function withItemLabel(description: string, iteration: ProcessTimelineIteration): string {
	return `${description}: ${iteration.label}`;
}

/** Navigation retains human decisions omitted by the business-flow diagram. */
export function presentProcessTurnNavigation(input: {
	graph: ProcessGraphView;
	turns: readonly ProcessTimelineTurnSummary[];
	selectedTurnId: string | null;
	lifecycleStatus: ProcessLifecycleStatus;
	iterations?: ReadonlyMap<string, ProcessTimelineIteration>;
	nextIteration?: ProcessTimelineIteration | null;
}): {
	turns: ProcessTimelineTurnSummary[];
	plannedNextTurn: {
		turnId: string;
		description: string;
		iteration?: ProcessTimelineIteration;
	} | null;
} {
	const describe = (turnId: string) => input.graph.turns.get(turnId)?.description.trim();

	const path = input.graph.happyPath ?? [];
	const currentIndex = path.indexOf(input.selectedTurnId ?? "");
	const nextId =
		input.lifecycleStatus === "active" && currentIndex >= 0 ? path[currentIndex + 1] : undefined;
	const next = nextId ? input.graph.turns.get(nextId) : undefined;
	let plannedNextTurn: {
		turnId: string;
		description: string;
		iteration?: ProcessTimelineIteration;
	} | null = next && nextId ? { turnId: nextId, description: next.description } : null;
	if (input.lifecycleStatus === "active" && input.selectedTurnId && input.nextIteration) {
		const iteration = input.nextIteration;
		plannedNextTurn = {
			turnId: input.selectedTurnId,
			description: withItemLabel(describe(input.selectedTurnId) || input.selectedTurnId, iteration),
			iteration,
		};
	}

	return {
		turns: input.turns.map((turn) => {
			const displayTurn = describe(turn.turnId) || turn.displayTurn;
			const iteration = input.iterations?.get(turn.id);
			return iteration
				? { ...turn, displayTurn: withItemLabel(displayTurn, iteration), iteration }
				: { ...turn, displayTurn };
		}),
		plannedNextTurn,
	};
}
