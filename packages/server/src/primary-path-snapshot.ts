import type {
	ProcessEvent,
	ProcessInstance,
	ProcessSemanticEntryRefKey,
	ProcessSemanticEntryRefs,
	ProcessTurnAnnotation,
	ProcessTurnRecord,
	SemanticEntryRef,
	WorkerLease,
} from "@leitwerk-dev/domain";
import { parseProcessStateJsonLenient } from "@leitwerk-dev/domain";
import { parseStructuralProcessState } from "@leitwerk-dev/process-sdk";
import {
	asWsEventPayloadRecord,
	createLiveTurnProjection,
	type PrimaryPathActiveTurnSnapshot,
	type PrimaryPathEntrySnapshot,
	type PrimaryPathSnapshot,
	readWsEventTurnRecordId,
} from "@leitwerk-dev/protocol";
import type { ReadonlyPiSessionTree } from "./pi-session-tree.js";

function getContentEntry(
	tree: ReadonlyPiSessionTree,
	entryId: string,
): PrimaryPathEntrySnapshot | null {
	const entry = tree.getEntry(entryId);
	return entry && entry.type !== "label" ? (entry as unknown as PrimaryPathEntrySnapshot) : null;
}

function primaryPathIds(tree: ReadonlyPiSessionTree, refs: ProcessSemanticEntryRefs) {
	const root = refs.rootEntry?.entryId;
	const ids = new Set<string>();
	let id = refs.currentPrimaryPathLeaf?.entryId ?? root;
	while (id && !ids.has(id)) {
		const entry = getContentEntry(tree, id);
		if (!entry) break;
		ids.add(id);
		if (id === root) break;
		id = entry.parentId ?? undefined;
	}
	// A retained root on another branch is the only visible entry.
	return root && !ids.has(root) ? new Set([root]) : ids;
}

function getLatestSucceededPrimaryTurnRecord(
	turnRecords: readonly ProcessTurnRecord[],
): ProcessTurnRecord | null {
	return (
		turnRecords.findLast(
			(turnRecord) =>
				turnRecord?.status === "succeeded" &&
				turnRecord.pathType === "primary" &&
				typeof turnRecord.resultPiEntryId === "string" &&
				turnRecord.resultPiEntryId.trim() !== "",
		) ?? null
	);
}

function resolveEntryRefIfPresent(
	entryRef: SemanticEntryRef | null,
	tree: ReadonlyPiSessionTree,
): SemanticEntryRef | null {
	if (!entryRef) {
		return null;
	}
	return getContentEntry(tree, entryRef.entryId) ? entryRef : null;
}

function deriveRootEntryRef(input: {
	tree: ReadonlyPiSessionTree;
	currentLeaf: SemanticEntryRef | null;
}): SemanticEntryRef | null {
	if (input.currentLeaf) {
		let currentEntry = getContentEntry(input.tree, input.currentLeaf.entryId);
		const visited = new Set<string>();
		while (currentEntry) {
			if (visited.has(currentEntry.id)) {
				break;
			}
			visited.add(currentEntry.id);
			if (currentEntry.parentId === null) {
				return { entryId: currentEntry.id, turnRecordId: null };
			}
			currentEntry = getContentEntry(input.tree, currentEntry.parentId);
		}
	}

	for (const entry of input.tree.entries) {
		if (entry.type !== "label" && entry.parentId === null) {
			return { entryId: entry.id, turnRecordId: null };
		}
	}

	return null;
}

function deriveCurrentLeafRef(input: {
	turnRecords: readonly ProcessTurnRecord[];
	tree: ReadonlyPiSessionTree;
	rootEntry: SemanticEntryRef | null;
}): SemanticEntryRef | null {
	const latestSucceededPrimaryTurnRecord = getLatestSucceededPrimaryTurnRecord(input.turnRecords);
	if (
		latestSucceededPrimaryTurnRecord?.resultPiEntryId &&
		getContentEntry(input.tree, latestSucceededPrimaryTurnRecord.resultPiEntryId)
	) {
		return {
			entryId: latestSucceededPrimaryTurnRecord.resultPiEntryId,
			turnRecordId: latestSucceededPrimaryTurnRecord.id,
		};
	}

	return input.rootEntry;
}

function resolveSemanticEntryRefs(input: {
	semanticEntryRefs: ProcessSemanticEntryRefs;
	turnRecords: readonly ProcessTurnRecord[];
	tree: ReadonlyPiSessionTree;
}): ProcessSemanticEntryRefs {
	const currentPrimaryPathLeaf =
		resolveEntryRefIfPresent(input.semanticEntryRefs.currentPrimaryPathLeaf, input.tree) ?? null;
	const provisionalRootEntry =
		resolveEntryRefIfPresent(input.semanticEntryRefs.rootEntry, input.tree) ?? null;
	const rootEntry =
		provisionalRootEntry ??
		deriveRootEntryRef({
			tree: input.tree,
			currentLeaf: currentPrimaryPathLeaf,
		});
	const resolvedCurrentPrimaryPathLeaf =
		currentPrimaryPathLeaf ??
		deriveCurrentLeafRef({
			turnRecords: input.turnRecords,
			tree: input.tree,
			rootEntry,
		});

	return {
		...input.semanticEntryRefs,
		rootEntry,
		currentPrimaryPathLeaf: resolvedCurrentPrimaryPathLeaf,
	};
}

function collectDisplayedSemanticEntryRefKeys(
	semanticEntryRefs: ProcessSemanticEntryRefs,
	displayedEntryIds: ReadonlySet<string>,
): ProcessSemanticEntryRefKey[] {
	return (
		Object.entries(semanticEntryRefs) as Array<
			[ProcessSemanticEntryRefKey, SemanticEntryRef | null]
		>
	)
		.filter(([, ref]) => Boolean(ref?.entryId) && displayedEntryIds.has(ref?.entryId ?? ""))
		.map(([key]) => key as ProcessSemanticEntryRefKey);
}

function collectRelevantTurnRecordIds(input: {
	turnRecords: readonly ProcessTurnRecord[];
	displayedEntryIds: ReadonlySet<string>;
	semanticEntryRefs: ProcessSemanticEntryRefs;
	currentTurnRecordId: string | null;
}): Set<string> {
	const ids = new Set<string>();
	for (const turnRecord of input.turnRecords) {
		if (
			(turnRecord.resultPiEntryId && input.displayedEntryIds.has(turnRecord.resultPiEntryId)) ||
			(turnRecord.forkPiEntryId && input.displayedEntryIds.has(turnRecord.forkPiEntryId))
		) {
			ids.add(turnRecord.id);
		}
	}

	for (const ref of Object.values(input.semanticEntryRefs) as Array<SemanticEntryRef | null>) {
		if (ref?.turnRecordId && input.displayedEntryIds.has(ref.entryId)) {
			ids.add(ref.turnRecordId);
		}
	}

	if (input.currentTurnRecordId) {
		ids.add(input.currentTurnRecordId);
	}

	return ids;
}

function eventPayload(event: ProcessEvent) {
	return asWsEventPayloadRecord(event.data);
}

function eventTurnRecordId(event: ProcessEvent): string | null {
	return readWsEventTurnRecordId(eventPayload(event));
}

function buildActiveTurnSnapshot(input: {
	currentTurnRecordId: string | null;
	turnRecords: readonly ProcessTurnRecord[];
	events: readonly ProcessEvent[];
	eventWindowTruncated: boolean;
}): PrimaryPathActiveTurnSnapshot | null {
	if (!input.currentTurnRecordId) {
		return null;
	}
	const currentTurnRecord = input.turnRecords.find(
		(turnRecord) => turnRecord.id === input.currentTurnRecordId,
	);
	if (!currentTurnRecord || currentTurnRecord.status !== "running") {
		return null;
	}

	const activeTurnEvents = input.events.filter((event) => {
		if (!event.eventType.startsWith("pi.")) {
			return false;
		}
		const correlatedTurnRecordId = eventTurnRecordId(event);
		if (correlatedTurnRecordId) {
			return correlatedTurnRecordId === currentTurnRecord.id;
		}
		return event.createdAt >= currentTurnRecord.startedAt;
	});
	const { assistant, toolCalls, traceItems, usage } =
		createLiveTurnProjection(activeTurnEvents).rawSnapshot();

	return {
		turnRecordId: currentTurnRecord.id,
		turnId: currentTurnRecord.turnId,
		turnType: currentTurnRecord.turnType,
		pathType: currentTurnRecord.pathType,
		startedAt: currentTurnRecord.startedAt,
		assistant,
		toolCalls,
		traceItems,
		usage,
		eventWindowTruncated: input.eventWindowTruncated,
	};
}

/** @internal */
export interface PrimaryPathSnapshotProjectionInput {
	process: ProcessInstance;
	currentExecutionTurnRecordId?: string | null;
	workerLease: WorkerLease | null;
	turnRecords: readonly ProcessTurnRecord[];
	turnAnnotations: readonly ProcessTurnAnnotation[];
	events: readonly ProcessEvent[];
	eventWindowTruncated?: boolean;
}

/** @internal */
export function projectPrimaryPathSummaryFromTree(input: {
	process: ProcessInstance;
	currentExecutionTurnRecordId?: string | null;
	turnRecords: readonly ProcessTurnRecord[];
	turnAnnotations: readonly ProcessTurnAnnotation[];
	tree: ReadonlyPiSessionTree;
}) {
	const structuralState = parseStructuralProcessState(
		parseProcessStateJsonLenient(input.process.stateJson),
	);
	const semanticEntryRefs = resolveSemanticEntryRefs({
		semanticEntryRefs: structuralState.semanticEntryRefs,
		turnRecords: input.turnRecords,
		tree: input.tree,
	});
	const currentLeaf = semanticEntryRefs.currentPrimaryPathLeaf;
	const displayedEntryIds = primaryPathIds(input.tree, semanticEntryRefs);
	const displayedSemanticEntryRefs = collectDisplayedSemanticEntryRefKeys(
		semanticEntryRefs,
		displayedEntryIds,
	);
	const currentTurnRecordId = input.currentExecutionTurnRecordId ?? null;
	const relevantTurnRecordIds = collectRelevantTurnRecordIds({
		turnRecords: input.turnRecords,
		displayedEntryIds,
		semanticEntryRefs,
		currentTurnRecordId,
	});
	const displayedSemanticEntryRefSet = new Set(displayedSemanticEntryRefs);
	const turnAnnotations =
		displayedEntryIds.size === 0 &&
		displayedSemanticEntryRefs.length === 0 &&
		relevantTurnRecordIds.size === 0
			? []
			: input.turnAnnotations.filter(
					(annotation) =>
						(typeof annotation.payload.targetTurnRecordId === "string" &&
							relevantTurnRecordIds.has(annotation.payload.targetTurnRecordId)) ||
						annotation.references.some((reference: ProcessTurnAnnotation["references"][number]) => {
							switch (reference.kind) {
								case "entry":
									return displayedEntryIds.has(reference.entryId);
								case "turn_record":
									return relevantTurnRecordIds.has(reference.turnRecordId);
								case "semantic_entry_ref":
									return displayedSemanticEntryRefSet.has(reference.ref);
								default:
									return false;
							}
						}),
				);
	return {
		currentLeaf,
		semanticEntryRefs,
		displayedEntryIds,
		turnAnnotations,
	};
}

/** @internal */
export function buildPrimaryPathSnapshotFromTree(
	input: PrimaryPathSnapshotProjectionInput & { tree: ReadonlyPiSessionTree },
): PrimaryPathSnapshot {
	const summary = projectPrimaryPathSummaryFromTree(input);
	const labels = Object.fromEntries(
		[...input.tree.labelsByEntryId.entries()].filter(([entryId]) =>
			summary.displayedEntryIds.has(entryId),
		),
	);
	const currentTurnRecordId = input.currentExecutionTurnRecordId ?? null;
	const activeTurn = buildActiveTurnSnapshot({
		currentTurnRecordId,
		turnRecords: input.turnRecords,
		events: input.events,
		eventWindowTruncated: input.eventWindowTruncated === true,
	});

	return {
		instanceId: input.process.id,
		rebuiltAt: new Date().toISOString(),
		primaryPathEntries: [...summary.displayedEntryIds]
			.reverse()
			.map((id) => getContentEntry(input.tree, id))
			.filter((entry) => entry !== null),
		currentLeaf: summary.currentLeaf,
		semanticEntryRefs: summary.semanticEntryRefs,
		labels,
		turnAnnotations: summary.turnAnnotations,
		detailRail: {
			keyPoints: [],
			futureTurns: [],
			currentPosition: null,
		},
		turnState: {
			currentTurnRecordId,
			workerState: input.workerLease?.state ?? null,
			isStreaming: currentTurnRecordId !== null && input.workerLease?.state === "busy",
			activeTurn,
		},
	};
}
