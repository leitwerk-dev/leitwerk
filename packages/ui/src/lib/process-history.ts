import type { ProcessHistoryPage } from "@leitwerk-dev/protocol/http-contracts";
import type { ProcessDetailData } from "./api.js";

/** @internal */
export function mergeUniqueBy<T>(
	items: readonly T[],
	incoming: readonly T[],
	key: (item: T) => string,
): T[] {
	return [...new Map([...items, ...incoming].map((item) => [key(item), item])).values()];
}

export function sameHistoryRevision(a: ProcessHistoryPage, b: ProcessHistoryPage) {
	return (
		a.process.id === b.process.id &&
		a.process.planRevision === b.process.planRevision &&
		a.session?.signature === b.session?.signature
	);
}

/** Add older evidence without replacing live process state or newer versions of records. */
export function mergeProcessHistory(
	current: ProcessDetailData,
	older: ProcessHistoryPage,
): ProcessDetailData {
	if (!sameHistoryRevision(current, older)) return current;
	const byId = <T extends { id: string }>(a: readonly T[], b: readonly T[]) =>
		mergeUniqueBy(a, b, (item) => item.id);
	return {
		...current,
		timeline: {
			...current.timeline,
			history: older.timeline.history,
			// Only the current snapshot owns live rows, including temporary current: IDs.
			turns: byId(
				older.timeline.turns.filter((turn) => turn.status !== "in_progress"),
				current.timeline.turns,
			).sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.id.localeCompare(b.id)),
			inputs: byId(older.timeline.inputs, current.timeline.inputs),
			tracePreviewsByTurnRecordId: {
				...older.timeline.tracePreviewsByTurnRecordId,
				...current.timeline.tracePreviewsByTurnRecordId,
			},
		},
		leafOutcomeSnapshots: byId(older.leafOutcomeSnapshots, current.leafOutcomeSnapshots),
		questionRequests: byId(older.questionRequests, current.questionRequests),
		toolApprovalRequests: byId(older.toolApprovalRequests, current.toolApprovalRequests),
	};
}
