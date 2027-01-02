import type { ProcessDetailData } from "./api.js";

/** @internal */
export function mergeUniqueBy<T>(
	items: readonly T[],
	incoming: readonly T[],
	key: (item: T) => string,
): T[] {
	return [...new Map([...items, ...incoming].map((item) => [key(item), item])).values()];
}

/** Add older evidence without replacing live process state or newer versions of records. */
export function mergeProcessHistory(
	current: ProcessDetailData,
	older: ProcessDetailData,
): ProcessDetailData {
	const byId = <T extends { id: string }>(a: readonly T[], b: readonly T[]) =>
		mergeUniqueBy(a, b, (item) => item.id);
	return {
		...current,
		primaryPath: {
			...current.primaryPath,
			turnAnnotations: byId(older.primaryPath.turnAnnotations, current.primaryPath.turnAnnotations),
		},
		timeline: {
			...current.timeline,
			history: older.timeline.history,
			// Only the current snapshot owns live rows, including temporary current: IDs.
			turns: byId(
				older.timeline.turns.filter((turn) => turn.status !== "in_progress"),
				current.timeline.turns,
			).sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.id.localeCompare(b.id)),
			// Every current page carries the whole pending queue. A previous page
			// must not resurrect a removed input or a resolved request on refresh.
			inputs: byId(
				older.timeline.inputs.filter((input) => input.consumedAt !== null),
				current.timeline.inputs,
			).sort((a, b) => a.sequence - b.sequence),
			tracePreviewsByTurnRecordId: {
				...older.timeline.tracePreviewsByTurnRecordId,
				...current.timeline.tracePreviewsByTurnRecordId,
			},
		},
		leafOutcomeSnapshots: byId(older.leafOutcomeSnapshots, current.leafOutcomeSnapshots),
		questionRequests: byId(
			older.questionRequests.filter((request) => request.status !== "open"),
			current.questionRequests,
		),
		toolApprovalRequests: byId(
			older.toolApprovalRequests.filter((request) => request.status !== "open"),
			current.toolApprovalRequests,
		),
		instanceTree: {
			...current.instanceTree,
			nodes: byId(older.instanceTree.nodes, current.instanceTree.nodes),
			edges: byId(older.instanceTree.edges, current.instanceTree.edges),
		},
		startup: {
			...current.startup,
			authoritativeAttemptId:
				current.startup.authoritativeAttemptId ?? older.startup.authoritativeAttemptId,
			attempts: mergeUniqueBy(
				older.startup.attempts,
				current.startup.attempts,
				(item) => item.startRecordId,
			),
			workerStarts: mergeUniqueBy(
				older.startup.workerStarts ?? [],
				current.startup.workerStarts ?? [],
				(item) => item.workerLeaseId,
			),
		},
	};
}

/** Reuse the loaded window only if the new page leaves its evidence contiguous. @internal */
export function retainProcessHistory(
	current: ProcessDetailData,
	previous: ProcessDetailData | null,
): ProcessDetailData {
	const cursor = current.timeline.history?.beforeTurnRecordId;
	if (
		!cursor ||
		!previous?.timeline.history ||
		previous.process.id !== current.process.id ||
		!previous.timeline.turns.some((turn) => turn.id === cursor)
	)
		return current;

	// A pending item can be older than the newest 40 turns. Once it resolves
	// off-page, keep the server cursor so its final record remains reachable.
	const disappeared = <T extends { id: string }>(
		before: readonly T[],
		after: readonly T[],
		pending: (row: T) => boolean,
	) => {
		const ids = new Set(before.filter(pending).map((row) => row.id));
		for (const row of after) ids.delete(row.id);
		return ids.size > 0;
	};
	if (
		disappeared(
			previous.timeline.turns,
			current.timeline.turns,
			(turn) => turn.status === "in_progress" && !turn.id.startsWith("current:"),
		) ||
		disappeared(
			previous.questionRequests,
			current.questionRequests,
			(row) => row.status === "open",
		) ||
		disappeared(
			previous.toolApprovalRequests,
			current.toolApprovalRequests,
			(row) => row.status === "open",
		) ||
		disappeared(previous.timeline.inputs, current.timeline.inputs, (row) => row.consumedAt === null)
	)
		return current;
	return mergeProcessHistory(current, previous);
}
