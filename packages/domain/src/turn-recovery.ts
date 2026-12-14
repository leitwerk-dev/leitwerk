import { normalizeStringArray, readNonBlankString, trimToNull } from "./string-normalize.js";
import { isUnknownRecord as isRecord } from "./unknown-record.js";

/** @internal */
export const DEFAULT_CONTINUE_PROMPT = "continue";

/** @internal */
export const FAILED_TURN_RECOVERY_CODES = [
	"generic_continue",
	"outcome_rejected",
	"missing_outcome_tool",
	"missing_markdown_result",
	"missing_required_tool_calls",
] as const;

/** @internal */
export type FailedTurnRecoveryCode = (typeof FAILED_TURN_RECOVERY_CODES)[number];

/** @internal */
export interface FailedTurnRecoveryContext {
	/** @internal */
	strategy: "continue";
	/** @internal */
	suggestedContinuePrompt: string;
	/** @internal */
	failureCode: FailedTurnRecoveryCode;
	/** @internal */
	missingToolNames?: string[];
}

/** @internal */
export type FailedTurnRecoveryOverrides = Partial<Omit<FailedTurnRecoveryContext, "strategy">>;

/** @internal */
export const FAILED_TURN_RECOVERY_METADATA_KEY = "failedTurnRecovery";
/** @internal */
export const CONTINUE_PROMPT_METADATA_KEY = "continuePrompt";
/** @internal */
export const CONTINUE_FROM_PI_ENTRY_ID_METADATA_KEY = "continueFromPiEntryId";
/** @internal */
export const CONTINUE_FROM_TURN_RECORD_ID_METADATA_KEY = "continueFromTurnRecordId";
/** @internal */
export const CONTINUE_SAVED_PRIMARY_LEAF_ENTRY_ID_METADATA_KEY = "continueSavedPrimaryLeafEntryId";
/** @internal */
export const TURN_CONTINUATION_METADATA_KEYS = [
	CONTINUE_FROM_PI_ENTRY_ID_METADATA_KEY,
	CONTINUE_FROM_TURN_RECORD_ID_METADATA_KEY,
	CONTINUE_SAVED_PRIMARY_LEAF_ENTRY_ID_METADATA_KEY,
	CONTINUE_PROMPT_METADATA_KEY,
	FAILED_TURN_RECOVERY_METADATA_KEY,
] as const;

/** @internal */
export interface TurnContinuationMetadata {
	/** @internal */
	continueFromPiEntryId: string;
	/** @internal */
	continueFromTurnRecordId: string;
	/** @internal */
	continuePrompt: string;
	/** @internal */
	savedPrimaryLeafEntryId: string | null;
}

/** @internal */
export function readTurnContinuationMetadata(
	metadata: Record<string, unknown> | null | undefined,
): TurnContinuationMetadata | null {
	if (!metadata) {
		return null;
	}
	const continueFromPiEntryId = readNonBlankString(
		metadata[CONTINUE_FROM_PI_ENTRY_ID_METADATA_KEY],
	);
	const continueFromTurnRecordId = readNonBlankString(
		metadata[CONTINUE_FROM_TURN_RECORD_ID_METADATA_KEY],
	);
	if (!continueFromPiEntryId || !continueFromTurnRecordId) {
		return null;
	}
	return {
		continueFromPiEntryId,
		continueFromTurnRecordId,
		continuePrompt: trimToNull(metadata[CONTINUE_PROMPT_METADATA_KEY]) ?? DEFAULT_CONTINUE_PROMPT,
		savedPrimaryLeafEntryId: readNonBlankString(
			metadata[CONTINUE_SAVED_PRIMARY_LEAF_ENTRY_ID_METADATA_KEY],
		),
	};
}
const TERMINAL_OUTCOME_RECORDING_FAILURE_PREFIX =
	"Server could not durably record worker turn outcome:";

/** @internal */
export function isFailedTurnRecoveryCode(value: string): value is FailedTurnRecoveryCode {
	return (FAILED_TURN_RECOVERY_CODES as readonly string[]).includes(value);
}

function normalizeUniqueStringArray(value: unknown): string[] | undefined {
	const normalized = normalizeStringArray(value);
	return normalized.length > 0 ? [...new Set(normalized)] : undefined;
}

export { trimToNull as normalizeContinuePrompt };

/** @internal */
export function createGenericFailedTurnRecoveryContext(
	overrides: FailedTurnRecoveryOverrides = {},
): FailedTurnRecoveryContext {
	return {
		strategy: "continue",
		suggestedContinuePrompt: DEFAULT_CONTINUE_PROMPT,
		failureCode: "generic_continue",
		...overrides,
	};
}

/** @internal */
export function inferTerminalRecordingFailedTurnRecoveryContext(input: {
	/** @internal */
	errorSummary?: string | null;
	/** @internal */
	errorClass?: string | null;
}): FailedTurnRecoveryContext | null {
	if (
		input.errorClass !== "infrastructure" ||
		!input.errorSummary?.startsWith(TERMINAL_OUTCOME_RECORDING_FAILURE_PREFIX)
	) {
		return null;
	}
	return createGenericFailedTurnRecoveryContext();
}

/** @internal */
export function buildFailedTurnRecoveryMetadata(
	turnRecordId: string,
	context: FailedTurnRecoveryOverrides = {},
) {
	return {
		/** @internal */
		[FAILED_TURN_RECOVERY_METADATA_KEY]: {
			/** @internal */
			turnRecordId,
			...createGenericFailedTurnRecoveryContext(context),
		},
	};
}

/** @internal */
export function readFailedTurnRecoveryContext(
	metadata: Record<string, unknown> | null | undefined,
	expectedTurnRecordId?: string | null,
): FailedTurnRecoveryContext | null {
	if (!metadata) {
		return null;
	}
	const raw = metadata[FAILED_TURN_RECOVERY_METADATA_KEY];
	if (!isRecord(raw)) {
		return null;
	}
	if (expectedTurnRecordId) {
		const turnRecordId = trimToNull(raw.turnRecordId);
		if (turnRecordId !== expectedTurnRecordId) {
			return null;
		}
	}
	if (raw.strategy !== "continue") {
		return null;
	}
	const suggestedContinuePrompt = trimToNull(raw.suggestedContinuePrompt);
	const failureCode = trimToNull(raw.failureCode);
	if (!suggestedContinuePrompt || !failureCode || !isFailedTurnRecoveryCode(failureCode)) {
		return null;
	}
	const missingToolNames = normalizeUniqueStringArray(raw.missingToolNames);
	return {
		strategy: "continue",
		suggestedContinuePrompt,
		failureCode,
		...(missingToolNames ? { missingToolNames } : {}),
	};
}
