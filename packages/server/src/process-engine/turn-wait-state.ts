import type { ProcessInstance } from "@leitwerk-dev/domain";
import type { ProcessGraphRegistry, TurnWaitPredicate } from "@leitwerk-dev/process-sdk";
import { generateId } from "../db/repo-helpers.js";
import type { DecisionMetadata, Mutation, ReservedStart } from "./mutation.js";

const KEY = "turnWait";

/** Durable scheduling state, separate from worker starts and turn attempts. */
export interface PendingTurnWait {
	id: string;
	turnId: string;
	revision: number;
	status: "waiting" | "error";
	nextCheckAt: number;
	failures: number;
	message: string | null;
	start: ReservedStart;
	metadata?: DecisionMetadata;
	initialSelection?: boolean;
}

export function pendingTurnWait(
	process: Pick<ProcessInstance, "metadata">,
): PendingTurnWait | null {
	const value = process.metadata?.[KEY] as PendingTurnWait | undefined;
	if (!value) return null;
	if (
		typeof value.id !== "string" ||
		typeof value.turnId !== "string" ||
		!Number.isInteger(value.revision) ||
		!Number.isFinite(value.nextCheckAt) ||
		!value.start ||
		value.start.turnId !== value.turnId ||
		(value.status !== "waiting" && value.status !== "error")
	) {
		throw new Error("Invalid persisted turn waiting state");
	}
	return value;
}

export function turnWaitPredicate(
	graphs: ProcessGraphRegistry,
	process: Pick<ProcessInstance, "processId" | "selectedTurnId">,
): TurnWaitPredicate | undefined {
	if (!process.selectedTurnId) return undefined;
	const turn = graphs.get(process.processId)?.turns.get(process.selectedTurnId)?.definition;
	return turn?.kind === "llm" || turn?.kind === "automatic" ? turn.waitFor : undefined;
}

export function writeTurnWait(mutation: Mutation, wait: PendingTurnWait | null): void {
	mutation.updateMetadata([], (metadata) => {
		if (wait) metadata[KEY] = wait;
		else delete metadata[KEY];
	});
}

/** Every start-producing engine path passes here before a start is persisted. */
export function deferTurnWaitStarts(
	graphs: ProcessGraphRegistry,
	mutation: Mutation,
	metadata?: DecisionMetadata,
): void {
	const { process: next, before: process, start } = mutation;
	const previous = pendingTurnWait(process);
	if (!start || start.turnId !== next.selectedTurnId || !turnWaitPredicate(graphs, next)) {
		const currentWait = pendingTurnWait(next);
		if (
			currentWait &&
			(next.selectedTurnId !== currentWait.turnId ||
				next.lifecycleStatus === "completed" ||
				next.lifecycleStatus === "aborted")
		)
			writeTurnWait(mutation, null);
		return;
	}
	// Observed retries already ran this predicate against the guarded snapshot.
	if (mutation.observedRetry) return;
	if (mutation.waitForAdmission === previous?.id && previous?.turnId === start.turnId) return;
	// Subsequent items belong to an already admitted mapped run. Explicit recovery still checks.
	if (start.iteration && start.startKind === "selected_turn") return;
	mutation.start = undefined;
	const wait: PendingTurnWait =
		previous &&
		previous.turnId === start.turnId &&
		start.startKind === "selected_turn" &&
		previous.status === "waiting"
			? previous
			: {
					id: generateId("wait"),
					turnId: start.turnId,
					revision: 0,
					status: "waiting",
					nextCheckAt: 0,
					failures: 0,
					message: null,
					start,
					initialSelection:
						process.selectedTurnId === null &&
						process.lifecycleStatus === "discovered" &&
						process.planRevision === 0,
					...(metadata ? { metadata } : {}),
				};
	writeTurnWait(mutation, wait);
	mutation.patch.currentExecution = null;
	mutation.patch.lifecycleStatus = "waiting";
	mutation.worker = undefined;
}
