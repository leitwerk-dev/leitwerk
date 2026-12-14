import {
	type FileEntry,
	migrateSessionEntries,
	parseSessionEntries,
	type SessionEntry,
	type SessionHeader,
} from "@earendil-works/pi-coding-agent";
import { createReadonlyEntryTree, type ReadonlyEntryTree } from "@leitwerk-dev/protocol";

/** @internal */
export interface ReadonlyPiSessionTree extends ReadonlyEntryTree<SessionEntry> {
	/** Identifier of the parsed source (instance id or file path). @internal */
	treeFile: string;
	/** @internal */
	header: SessionHeader | null;
	/** @internal */
	readonly labelsByEntryId: ReadonlyMap<string, string>;
}

function isFileRecord(entry: unknown): entry is FileEntry {
	return typeof entry === "object" && entry !== null && !Array.isArray(entry);
}

function isSessionHeader(entry: FileEntry): entry is SessionHeader {
	return entry.type === "session";
}

function isSessionEntry(entry: FileEntry): entry is SessionEntry {
	return (
		typeof entry.type === "string" &&
		entry.type.trim() !== "" &&
		entry.type !== "session" &&
		typeof entry.id === "string" &&
		entry.id.trim() !== "" &&
		(entry.parentId === null || typeof entry.parentId === "string") &&
		typeof entry.timestamp === "string"
	);
}

/** @internal */
export function createEmptyReadonlyPiSessionTree(treeFile: string): ReadonlyPiSessionTree {
	return {
		treeFile,
		header: null,
		...createReadonlyEntryTree<SessionEntry>([]),
		labelsByEntryId: new Map(),
	};
}

function createReadonlyPiSessionTree(
	treeFile: string,
	fileEntries: FileEntry[],
): ReadonlyPiSessionTree {
	fileEntries = fileEntries.filter(isFileRecord);
	migrateSessionEntries(fileEntries);

	const header = fileEntries.find(isSessionHeader) ?? null;
	const entryTree = createReadonlyEntryTree(fileEntries.filter(isSessionEntry));
	const labelsByTargetId = new Map<string, string>();

	for (const entry of entryTree.entries) {
		if (entry.type !== "label") {
			continue;
		}
		const targetId = typeof entry.targetId === "string" ? entry.targetId.trim() : "";
		if (!targetId) {
			continue;
		}
		const label = typeof entry.label === "string" ? entry.label.trim() : "";
		if (label !== "") {
			labelsByTargetId.set(targetId, label);
		} else {
			labelsByTargetId.delete(targetId);
		}
	}

	return { treeFile, header, ...entryTree, labelsByEntryId: labelsByTargetId };
}

/**
 * Parses process session JSONL into a read-only Pi session tree.
 *
 * Pure: the caller owns reading the content. `sourceLabel` is surfaced as
 * `treeFile` for diagnostics.
 * @internal
 */
export function parsePiSessionTreeContent(
	sourceLabel: string,
	content: string,
): ReadonlyPiSessionTree {
	if (content.trim() === "") {
		return createEmptyReadonlyPiSessionTree(sourceLabel);
	}
	return createReadonlyPiSessionTree(sourceLabel, parseSessionEntries(content));
}
