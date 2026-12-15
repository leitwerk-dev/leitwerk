import {
	assertValidProcessProductName,
	type ProcessInstance,
	type ProcessProductRefs,
	type ProcessSemanticEntryRefKey,
	type ProcessSemanticEntryRefs,
	type ProcessTurnRecord,
	parseProcessStateJsonStrict,
	parseProductRefsStrict,
	parseSemanticEntryRefsStrict,
	type SemanticEntryRef,
	type TurnStartRecord,
	trimToNull,
} from "@leitwerk-dev/domain";

/** @internal */
export interface TurnRecordMarkdownLookup {
	/** @internal */
	getById(
		id: string,
	): Pick<ProcessTurnRecord, "instanceId" | "resultPiEntryId" | "turnResultMarkdown"> | null;
}

export interface ProcessTurnRecordLookup {
	getById(id: string): ProcessTurnRecord | null;
	listByInstance(instanceId: string): readonly ProcessTurnRecord[];
}

export interface TurnStartRecordLookup {
	getById(id: string): TurnStartRecord | null;
}

/** Parse only the reference sets requested for this process snapshot. @internal */
export function createTurnMarkdownReader(
	process: Pick<ProcessInstance, "id" | "selectedTurnId" | "stateJson">,
	turnRecords: TurnRecordMarkdownLookup,
) {
	const context = { processId: process.id };
	let state: Record<string, unknown> | undefined;
	const readState = () => (state ??= parseProcessStateJsonStrict(process.stateJson, context));
	let semanticRefs: ProcessSemanticEntryRefs | undefined;
	let productRefs: ProcessProductRefs | undefined;

	function productRef(name: string) {
		assertValidProcessProductName(name);
		productRefs ??= parseProductRefsStrict(readState().productRefs, context);
		return Object.hasOwn(productRefs, name) ? productRefs[name] : undefined;
	}

	return {
		productRef,
		product(name: string, required = false) {
			return read(productRef(name), `product '${name}'`, required);
		},
		semantic(key: ProcessSemanticEntryRefKey, required = false) {
			semanticRefs ??= parseSemanticEntryRefsStrict(readState().semanticEntryRefs, context);
			return read(semanticRefs[key], `semantic ref '${key}'`, required);
		},
	};

	function read(
		ref: SemanticEntryRef | null | undefined,
		referenceLabel: string,
		required: boolean,
	) {
		const problem = `Invalid process state for process '${process.id}':`;
		const turn = `turn '${process.selectedTurnId ?? "null"}'`;
		if (!ref) {
			if (required) throw new Error(`${problem} ${turn} requires ${referenceLabel}`);
			return null;
		}
		const source = `${problem} ${referenceLabel} for ${turn}`;
		if (!ref.turnRecordId) throw new Error(`${source} does not reference a turn record`);
		const turnRecord = turnRecords.getById(ref.turnRecordId);
		if (!turnRecord)
			throw new Error(`${source} references missing turn record '${ref.turnRecordId}'`);
		if (turnRecord.instanceId !== process.id) {
			throw new Error(
				`${source} references turn record '${ref.turnRecordId}' from process '${turnRecord.instanceId}'`,
			);
		}
		if (!turnRecord.resultPiEntryId || turnRecord.resultPiEntryId !== ref.entryId) {
			throw new Error(
				`${source} points at entry '${ref.entryId}' but turn record '${ref.turnRecordId}' resolved '${turnRecord.resultPiEntryId ?? "null"}'`,
			);
		}
		const markdown = trimToNull(turnRecord.turnResultMarkdown);
		if (!markdown && required) {
			throw new Error(
				`${source} requires non-empty turn-result markdown on turn record '${ref.turnRecordId}'`,
			);
		}
		return markdown;
	}
}
