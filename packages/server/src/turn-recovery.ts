import { isDeepStrictEqual } from "node:util";
import {
	DEFAULT_CONTINUE_PROMPT,
	inferTerminalRecordingFailedTurnRecoveryContext,
	normalizeContinuePrompt,
	type ProcessInstance,
	type ProcessTurnRecord,
	readFailedTurnRecoveryContext,
	type TurnStartRecord,
} from "@leitwerk-dev/domain";
import type { RepositoryBundle } from "./db/repositories.js";

function sameTurn(start: TurnStartRecord, record: ProcessTurnRecord) {
	return (
		start.instanceId === record.instanceId &&
		start.turnId === record.turnId &&
		start.turnType === record.turnType &&
		isDeepStrictEqual(start.iteration ?? null, record.iteration ?? null)
	);
}

/** @internal */
export function matchesAcceptedAttempt(start: TurnStartRecord, record: ProcessTurnRecord): boolean {
	return (
		start.state.kind === "accepted" &&
		start.state.start.kind === start.turnType &&
		start.state.turnRecordId === record.id &&
		start.proposedTurnRecordId === record.id &&
		record.turnStartRecordId === start.id &&
		record.parentTurnRecordId === start.recoveryTurnRecordId &&
		record.acceptedWorkerLeaseId === start.state.acceptedWorkerLeaseId &&
		sameTurn(start, record)
	);
}

/** Startup retry keeps the original recovery link even though its start kind changes. @internal */
export function resolveStartRecovery(
	start: TurnStartRecord,
	deps: Pick<RepositoryBundle, "turnStarts" | "turnRecords">,
) {
	const { startKind, continuation, recoveryTurnRecordId } = start;
	if (!recoveryTurnRecordId) {
		if (continuation || startKind === "continue" || startKind === "retry") return null;
		return { start: null, record: null, fork: undefined };
	}
	if (
		startKind === "selected_turn" ||
		(startKind === "continue" && !continuation) ||
		(continuation && (startKind === "retry" || start.turnType !== "llm"))
	)
		return null;
	const record = deps.turnRecords.getById(recoveryTurnRecordId);
	if (
		!record ||
		record.status !== "failed" ||
		!sameTurn(start, record) ||
		!record.turnStartRecordId
	)
		return null;
	const parent = deps.turnStarts.getById(record.turnStartRecordId);
	if (!parent || !matchesAcceptedAttempt(parent, record)) return null;
	return {
		start: parent,
		record,
		fork: continuation?.continueFromPiEntryId ?? record.forkPiEntryId,
	};
}

/** The command and its presentation share eligibility and prompt precedence. @internal */
export function failedTurnRecovery(
	metadata: ProcessInstance["metadata"],
	failed: ProcessTurnRecord,
) {
	const recorded = readFailedTurnRecoveryContext(metadata, failed.id);
	const recovery = recorded ?? inferTerminalRecordingFailedTurnRecoveryContext(failed);
	const legacyParent = metadata?.continueFromTurnRecordId;
	const legacy =
		legacyParent === failed.id || (legacyParent == null && recorded)
			? normalizeContinuePrompt(metadata?.continuePrompt)
			: null;
	return {
		eligible: failed.turnType === "llm" && recovery !== null,
		defaultPrompt(userPrompt: string | null) {
			return (
				normalizeContinuePrompt(userPrompt) ??
				legacy ??
				recovery?.suggestedContinuePrompt ??
				DEFAULT_CONTINUE_PROMPT
			);
		},
	};
}
