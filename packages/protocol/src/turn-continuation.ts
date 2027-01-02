import { trimToNull } from "@leitwerk-dev/domain";
import {
	extractPiSessionMessageText,
	isPiSessionMessageEntryType,
	isPiSessionMessageEntryWithRecord,
} from "./pi-session-message.js";
import type { ReadonlyEntryTree } from "./session-entry-tree.js";
import { compareTimestampStrings, happenedOnOrAfterStart } from "./timestamp-ordering.js";

/** @internal */
export interface ContinuationTreeEntry {
	id: string;
	parentId: string | null;
	timestamp: string;
	type: string;
	message?: {
		/** @internal */
		role?: string;
		/** @internal */
		content?: unknown;
	};
}

/** @internal */
export interface ContinuationTurnRecordLike {
	forkPiEntryId?: string | null;
	resultPiEntryId?: string | null;
	startedAt?: string | null;
	status?: string | null;
}

/** @internal */
export interface ContinuationSliceBounds {
	endedAt?: string | null;
}

/** @internal */
export interface TurnContinuationIndex<TEntry extends ContinuationTreeEntry> {
	resolveLeafEntryId(
		turnRecord: ContinuationTurnRecordLike,
		bounds?: ContinuationSliceBounds,
	): string | null;
	resolve(
		turnRecord: ContinuationTurnRecordLike,
		bounds?: ContinuationSliceBounds,
	): { leafEntryId: string | null; userPrompt: string | null };
	buildSlice(turnRecord: ContinuationTurnRecordLike, bounds?: ContinuationSliceBounds): TEntry[];
}

function branchContainsAncestor(
	entriesById: ReadonlyMap<string, ContinuationTreeEntry>,
	entryId: string,
	ancestorId: string,
): boolean {
	const visited = new Set<string>();
	let current = entriesById.get(entryId);
	while (current) {
		if (visited.has(current.id)) {
			return false;
		}
		visited.add(current.id);
		if (current.id === ancestorId) {
			return true;
		}
		current = current.parentId ? entriesById.get(current.parentId) : undefined;
	}
	return false;
}

function happenedOnOrBeforeEnd(entryTimestamp: string, endedAt: string | null): boolean {
	if (!endedAt) {
		return true;
	}
	return compareTimestampStrings(entryTimestamp, endedAt) <= 0;
}

function isContinuableEntryWithinBounds(
	entry: ContinuationTreeEntry | undefined,
	startedAt: string | null,
	endedAt: string | null,
): entry is ContinuationTreeEntry {
	return (
		(isPiSessionMessageEntryType(entry) || entry?.type === "compaction") &&
		happenedOnOrAfterStart(entry.timestamp, startedAt) &&
		happenedOnOrBeforeEnd(entry.timestamp, endedAt)
	);
}

function isExplicitLeafUsable(
	entriesById: ReadonlyMap<string, ContinuationTreeEntry>,
	leafId: string,
	forkPiEntryId: string | null,
	startedAt: string | null,
	endedAt: string | null,
): boolean {
	const leafEntry = entriesById.get(leafId);
	if (!isContinuableEntryWithinBounds(leafEntry, startedAt, endedAt)) {
		return false;
	}
	return !forkPiEntryId || branchContainsAncestor(entriesById, leafId, forkPiEntryId);
}

function findLatestContinuableEntryIdOnBranch(
	entries: readonly ContinuationTreeEntry[],
	entriesById: ReadonlyMap<string, ContinuationTreeEntry>,
	options: { startedAt: string | null; endedAt: string | null; ancestorId: string | null },
): string | null {
	for (let index = entries.length - 1; index >= 0; index -= 1) {
		const entry = entries[index];
		if (!isContinuableEntryWithinBounds(entry, options.startedAt, options.endedAt)) {
			continue;
		}
		if (options.ancestorId && !branchContainsAncestor(entriesById, entry.id, options.ancestorId)) {
			continue;
		}
		return entry.id;
	}
	return null;
}

function resolveTurnContinuationLeafEntryIdFromIndex(
	entries: readonly ContinuationTreeEntry[],
	entriesById: ReadonlyMap<string, ContinuationTreeEntry>,
	turnRecord: ContinuationTurnRecordLike,
	bounds: ContinuationSliceBounds = {},
): string | null {
	const startedAt = trimToNull(turnRecord.startedAt);
	const endedAt = trimToNull(bounds.endedAt);
	const forkPiEntryId = trimToNull(turnRecord.forkPiEntryId);
	const explicitLeafId = trimToNull(turnRecord.resultPiEntryId);
	if (
		explicitLeafId &&
		isExplicitLeafUsable(entriesById, explicitLeafId, forkPiEntryId, startedAt, endedAt)
	) {
		if (turnRecord.status !== "failed") {
			return explicitLeafId;
		}
		return findLatestContinuableEntryIdOnBranch(entries, entriesById, {
			startedAt,
			endedAt,
			ancestorId: explicitLeafId,
		});
	}

	return findLatestContinuableEntryIdOnBranch(entries, entriesById, {
		startedAt,
		endedAt,
		ancestorId: forkPiEntryId,
	});
}

/** @internal */
export function createTurnContinuationIndex<TEntry extends ContinuationTreeEntry>(
	entries: readonly TEntry[],
): TurnContinuationIndex<TEntry> {
	const entriesById = new Map(entries.map((entry) => [entry.id, entry]));

	const resolveLeafEntryId = (
		turnRecord: ContinuationTurnRecordLike,
		bounds: ContinuationSliceBounds = {},
	): string | null =>
		resolveTurnContinuationLeafEntryIdFromIndex(entries, entriesById, turnRecord, bounds);

	const buildSlice = (
		turnRecord: ContinuationTurnRecordLike,
		bounds: ContinuationSliceBounds = {},
	): TEntry[] => {
		const continuationLeafId = resolveLeafEntryId(turnRecord, bounds);
		if (!continuationLeafId) {
			return [];
		}
		const forkPiEntryId = trimToNull(turnRecord.forkPiEntryId);
		const reversedSlice: TEntry[] = [];
		const visited = new Set<string>();
		let current = entriesById.get(continuationLeafId);
		let foundFork = forkPiEntryId === null;
		while (current && !visited.has(current.id)) {
			visited.add(current.id);
			if (current.id === forkPiEntryId) {
				foundFork = true;
				break;
			}
			reversedSlice.push(current);
			current = current.parentId ? entriesById.get(current.parentId) : undefined;
		}
		if (!foundFork) {
			return [];
		}
		const startedAt = trimToNull(turnRecord.startedAt);
		const endedAt = trimToNull(bounds.endedAt);
		return reversedSlice
			.reverse()
			.filter(
				(entry) =>
					happenedOnOrAfterStart(entry.timestamp, startedAt) &&
					happenedOnOrBeforeEnd(entry.timestamp, endedAt),
			);
	};

	function resolve(turnRecord: ContinuationTurnRecordLike, bounds?: ContinuationSliceBounds) {
		const leafEntryId = resolveLeafEntryId(turnRecord, bounds);
		const leaf = leafEntryId ? entriesById.get(leafEntryId) : undefined;
		const userPrompt =
			isPiSessionMessageEntryWithRecord(leaf) && leaf.message.role === "user"
				? extractPiSessionMessageText(leaf.message.content).trim() || null
				: null;
		return { leafEntryId, userPrompt };
	}
	return { resolveLeafEntryId, resolve, buildSlice };
}

/** @internal */
export function resolveTurnContinuationLeafEntryId(
	entries: readonly ContinuationTreeEntry[],
	turnRecord: ContinuationTurnRecordLike,
	bounds: ContinuationSliceBounds = {},
): string | null {
	return createTurnContinuationIndex(entries).resolveLeafEntryId(turnRecord, bounds);
}

/** @internal */
export function buildTurnContinuationSliceFromTree<TEntry extends ContinuationTreeEntry>(
	tree: ReadonlyEntryTree<TEntry>,
	turnRecord: ContinuationTurnRecordLike,
	bounds: ContinuationSliceBounds = {},
): TEntry[] {
	return createTurnContinuationIndex(tree.entries).buildSlice(turnRecord, bounds);
}

/** @internal */
export function buildTurnContinuationSlice<TEntry extends ContinuationTreeEntry>(
	entries: readonly TEntry[],
	turnRecord: ContinuationTurnRecordLike,
	bounds: ContinuationSliceBounds = {},
): TEntry[] {
	return createTurnContinuationIndex(entries).buildSlice(turnRecord, bounds);
}

/** @internal */
export interface BranchUserPromptSnapshot {
	text: string | null;
	createdAt: string | null;
}

/** @internal */
export function extractFirstUserPromptOnBranch<TEntry extends ContinuationTreeEntry>(
	tree: ReadonlyEntryTree<TEntry>,
	leafId: string | null | undefined,
): BranchUserPromptSnapshot {
	const resolvedLeafId = trimToNull(leafId);
	if (!resolvedLeafId) {
		return { text: null, createdAt: null };
	}
	const branch = tree.getBranch(resolvedLeafId);
	for (const entry of branch) {
		if (!isPiSessionMessageEntryWithRecord(entry) || entry.message.role !== "user") {
			continue;
		}
		const text = extractPiSessionMessageText(entry.message.content).trim();
		if (text === "") {
			continue;
		}
		return {
			text,
			createdAt: entry.timestamp,
		};
	}
	return { text: null, createdAt: null };
}

/** @internal */
export function resolveTurnContinuationUserPrompt(
	entries: readonly ContinuationTreeEntry[],
	turnRecord: ContinuationTurnRecordLike,
	bounds: ContinuationSliceBounds = {},
): string | null {
	return createTurnContinuationIndex(entries).resolve(turnRecord, bounds).userPrompt;
}

/** @internal */
export function hasTurnContinuationProgress(
	entries: readonly ContinuationTreeEntry[],
	turnRecord: ContinuationTurnRecordLike,
	bounds: ContinuationSliceBounds = {},
): boolean {
	return resolveTurnContinuationLeafEntryId(entries, turnRecord, bounds) !== null;
}
