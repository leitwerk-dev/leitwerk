import {
	CONTINUE_FROM_PI_ENTRY_ID_METADATA_KEY,
	CONTINUE_FROM_TURN_RECORD_ID_METADATA_KEY,
	CONTINUE_PROMPT_METADATA_KEY,
	CONTINUE_SAVED_PRIMARY_LEAF_ENTRY_ID_METADATA_KEY,
	inferTerminalRecordingFailedTurnRecoveryContext,
	normalizeContinuePrompt,
	type ProcessTurnRecord,
	parseSemanticEntryRefsFromStateJsonLenient,
	readFailedTurnRecoveryContext,
	toErrorMessage,
} from "@leitwerk-dev/domain";
import {
	resolveTurnContinuationLeafEntryId,
	resolveTurnContinuationUserPrompt,
} from "@leitwerk-dev/protocol";
import type { ReadonlyPiSessionTree } from "../../pi-session-tree.js";
import { isTurnAvailableForProcessGraph, type ProcessGraphRegistry } from "../../process-graph.js";
import { accept, modelOverrideMetadata, reject } from "../decision.js";
import { defineOperation } from "../operation.js";
import type { ProcessEngine, ProcessEngineDeps } from "../types.js";
import {
	buildRecoveryStartWrites,
	type RecoveryStartWritesInput,
} from "../writes/build-recovery-start-writes.js";
import {
	appendProcessEvent,
	stampActorOnEvents,
	updateProcessMetadata,
	type Writes,
} from "../writes/writes.js";

function readCurrentPrimaryPathLeafEntryId(stateJson: string | null | undefined): string | null {
	return (
		parseSemanticEntryRefsFromStateJsonLenient(stateJson).currentPrimaryPathLeaf?.entryId ?? null
	);
}

/** @internal */
export interface ContinueFailedTurnWritesInput extends RecoveryStartWritesInput {
	processGraphs: ProcessGraphRegistry;
	continueFromPiEntryId: string;
	prompt?: string | null;
}

/** @internal */
export function buildContinueFailedTurnWrites(input: ContinueFailedTurnWritesInput): Writes {
	const { process, failedRun, continueFromPiEntryId } = input;
	if (!isTurnAvailableForProcessGraph(input.processGraphs, process.processId, failedRun.turnId)) {
		throw new Error(
			`Could not derive a continuable selected turn for '${failedRun.turnId}' on process '${process.processId}'`,
		);
	}
	const failedTurnRecovery =
		readFailedTurnRecoveryContext(process.metadata, failedRun.id) ??
		inferTerminalRecordingFailedTurnRecoveryContext(failedRun);
	if (!failedTurnRecovery) {
		throw new Error(`Failed turn '${failedRun.id}' is missing recovery context`);
	}
	const continuePrompt =
		normalizeContinuePrompt(input.prompt) ??
		normalizeContinuePrompt(process.metadata?.[CONTINUE_PROMPT_METADATA_KEY]) ??
		failedTurnRecovery.suggestedContinuePrompt;
	const currentPrimaryPathLeafEntryId = readCurrentPrimaryPathLeafEntryId(process.stateJson);
	const plan = buildRecoveryStartWrites(input, {
		startKind: "continue",
		turnType: "llm",
		continuation: {
			continueFromPiEntryId,
			continuePrompt: continuePrompt ?? "",
			savedPrimaryLeafEntryId: currentPrimaryPathLeafEntryId,
		},
	});
	updateProcessMetadata(plan, process, ["retry"], (metadata) => {
		metadata[CONTINUE_FROM_TURN_RECORD_ID_METADATA_KEY] = failedRun.id;
		metadata[CONTINUE_FROM_PI_ENTRY_ID_METADATA_KEY] = continueFromPiEntryId;
		metadata[CONTINUE_PROMPT_METADATA_KEY] = continuePrompt;
		if (
			failedRun.pathType !== "primary" &&
			currentPrimaryPathLeafEntryId &&
			currentPrimaryPathLeafEntryId !== continueFromPiEntryId
		) {
			metadata[CONTINUE_SAVED_PRIMARY_LEAF_ENTRY_ID_METADATA_KEY] = currentPrimaryPathLeafEntryId;
		} else {
			delete metadata[CONTINUE_SAVED_PRIMARY_LEAF_ENTRY_ID_METADATA_KEY];
		}
	});

	const message = `Continue scheduled for turn ${failedRun.turnId}`;
	const data = {
		fromTurnId: process.selectedTurnId,
		toTurnId: failedRun.turnId,
		selectedTurnId: failedRun.turnId,
		failedTurnRecord: failedRun.id,
		continueFromTurnRecordId: failedRun.id,
		continueFromPiEntryId,
		continuePrompt,
		attemptNumber: failedRun.attemptNumber,
	};
	appendProcessEvent(plan, process, {
		eventType: "continue_scheduled",
		level: "info",
		message,
		data,
	});

	return plan;
}

export interface ContinueFailedTurnInput {
	instanceId: string;
	turnRecordId: string;
	options?: NonNullable<Parameters<ProcessEngine["continueFailedTurn"]>[2]>;
}

async function validateContinueFailedTurnPreflight(
	deps: ProcessEngineDeps,
	process: { id: string; stateJson: string | null },
	failedRun: Pick<
		ProcessTurnRecord,
		"id" | "forkPiEntryId" | "resultPiEntryId" | "startedAt" | "endedAt" | "pathType"
	>,
): Promise<
	| { ok: true; continueFromPiEntryId: string; continuePrompt: string | null }
	| { ok: false; message: string }
> {
	if (!deps.sessionReader) {
		return {
			ok: false,
			message:
				"Saved progress inspection is not configured, so this failed turn cannot be continued",
		};
	}

	let tree: ReadonlyPiSessionTree;
	try {
		tree = await deps.sessionReader.readPiSessionTree(process.id);
	} catch (error) {
		return {
			ok: false,
			message: `Could not inspect saved progress for continuation: ${toErrorMessage(error)}`,
		};
	}

	const continuationBounds = { endedAt: failedRun.endedAt };
	const continueFromPiEntryId = resolveTurnContinuationLeafEntryId(
		tree.entries,
		failedRun,
		continuationBounds,
	);
	if (!continueFromPiEntryId) {
		return {
			ok: false,
			message: "This failed turn does not have saved progress that can be continued",
		};
	}
	const continuePrompt = resolveTurnContinuationUserPrompt(
		tree.entries,
		failedRun,
		continuationBounds,
	);

	const savedPrimaryLeafEntryId = readCurrentPrimaryPathLeafEntryId(process.stateJson);
	if (
		failedRun.pathType !== "primary" &&
		savedPrimaryLeafEntryId &&
		savedPrimaryLeafEntryId !== continueFromPiEntryId &&
		!tree.getEntry(savedPrimaryLeafEntryId)
	) {
		return {
			ok: false,
			message:
				"This failed turn cannot be continued safely because the saved process state is incomplete",
		};
	}

	return { ok: true, continueFromPiEntryId, continuePrompt };
}

export const ContinueFailedTurn = defineOperation<
	"continue_failed_turn",
	ContinueFailedTurnInput,
	void
>({
	kind: "continue_failed_turn",
	label: "Continue failed turn",
	admission: "new_turn",
	messages: {
		reconcileErrorMessage: "Process was reactivated, but the worker could not be started cleanly",
	},
	async decide(ctx, input) {
		if (ctx.process.lifecycleStatus !== "error") {
			return reject("invalid_transition", "Process is not in an error state");
		}
		const startId =
			ctx.process.currentExecution?.kind === "worker_start"
				? ctx.process.currentExecution.id
				: null;
		const acceptedStart = startId ? ctx.deps.turnStarts.getById(startId) : null;
		if (
			acceptedStart?.state.kind !== "accepted" ||
			acceptedStart.state.turnRecordId !== input.turnRecordId
		) {
			return reject("stale_turn_record", "Only the current failed turn record can be continued");
		}
		const failedRun = ctx.deps.turnRecords.getById(input.turnRecordId);
		if (failedRun?.status !== "failed") {
			return reject("retry_target_missing", "No failed turn record is available for continuation");
		}
		if (failedRun.turnType !== "llm") {
			return reject("invalid_transition", "Only failed LLM turns can be continued");
		}
		if (!readFailedTurnRecoveryContext(ctx.process.metadata, failedRun.id)) {
			return reject("invalid_transition", "This failed turn is not continuable");
		}
		const preflight = await validateContinueFailedTurnPreflight(ctx.deps, ctx.process, failedRun);
		if (!preflight.ok) {
			return reject("invalid_transition", preflight.message);
		}

		const writes = buildContinueFailedTurnWrites({
			processGraphs: ctx.deps.processGraphs,
			process: ctx.process,
			failedRun,
			acceptedStart,
			continueFromPiEntryId: preflight.continueFromPiEntryId,
			prompt: normalizeContinuePrompt(input.options?.prompt) ?? preflight.continuePrompt,
		});
		stampActorOnEvents(writes, input.options?.actor, "continue_scheduled");
		return accept({
			writes,
			metadata: modelOverrideMetadata(input.options),
		});
	},
});
