import {
	normalizeContinuePrompt,
	parseSemanticEntryRefsFromStateJsonLenient,
	SYSTEM_ACTOR,
	toErrorMessage,
} from "@leitwerk-dev/domain";
import { createTurnContinuationIndex } from "@leitwerk-dev/protocol";
import type { ReadonlyPiSessionTree } from "../../pi-session-tree.js";
import { isTurnAvailableForProcessGraph } from "../../process-graph.js";
import { failedTurnRecovery, matchesAcceptedAttempt } from "../../turn-recovery.js";
import { accept, modelOverrideMetadata, type OperationSpec, reject } from "../decision.js";
import { Mutation } from "../mutation.js";
import { reserveRecoveryStart } from "../transitions.js";
import type { ProcessEngine } from "../types.js";

export interface ContinueFailedTurnInput {
	instanceId: string;
	turnRecordId: string;
	options?: NonNullable<Parameters<ProcessEngine["continueFailedTurn"]>[2]>;
}

export const ContinueFailedTurn: OperationSpec<ContinueFailedTurnInput> = {
	kind: "continue_failed_turn",
	admission: "new_turn",
	reconcileErrorMessage: "Process was reactivated, but the worker could not be started cleanly",
	async decide({ process, deps }, input) {
		if (process.lifecycleStatus !== "error") {
			return reject("invalid_transition", "Process is not in an error state");
		}
		const startId =
			process.currentExecution?.kind === "worker_start" ? process.currentExecution.id : null;
		const acceptedStart = startId ? deps.turnStarts.getById(startId) : null;
		if (
			acceptedStart?.state.kind !== "accepted" ||
			acceptedStart.state.turnRecordId !== input.turnRecordId
		) {
			return reject("stale_turn_record", "Only the current failed turn record can be continued");
		}
		const failedRun = deps.turnRecords.getById(input.turnRecordId);
		if (
			failedRun?.status !== "failed" ||
			acceptedStart.instanceId !== process.id ||
			!matchesAcceptedAttempt(acceptedStart, failedRun)
		) {
			return reject("retry_target_missing", "No failed turn record is available for continuation");
		}
		if (failedRun.turnType !== "llm") {
			return reject("invalid_transition", "Only failed LLM turns can be continued");
		}

		const recovery = failedTurnRecovery(process.metadata, failedRun);
		if (
			!recovery.eligible ||
			!isTurnAvailableForProcessGraph(deps.processGraphs, process.processId, failedRun.turnId)
		)
			return reject("invalid_transition", "This failed turn is not continuable");

		if (!deps.sessionReader)
			return reject(
				"invalid_transition",
				"Saved progress inspection is not configured, so this failed turn cannot be continued",
			);
		let tree: ReadonlyPiSessionTree;
		try {
			tree = await deps.sessionReader.readPiSessionTree(process.id);
		} catch (error) {
			return reject(
				"invalid_transition",
				`Could not inspect saved progress for continuation: ${toErrorMessage(error)}`,
			);
		}

		const { leafEntryId: continueFromPiEntryId, userPrompt } = createTurnContinuationIndex(
			tree.entries,
		).resolve(failedRun, { endedAt: failedRun.endedAt });
		if (!continueFromPiEntryId)
			return reject(
				"invalid_transition",
				"This failed turn does not have saved progress that can be continued",
			);

		const savedPrimaryLeafEntryId =
			parseSemanticEntryRefsFromStateJsonLenient(process.stateJson).currentPrimaryPathLeaf
				?.entryId ?? null;
		const restoreLeaf =
			failedRun.pathType !== "primary" && savedPrimaryLeafEntryId !== continueFromPiEntryId
				? savedPrimaryLeafEntryId
				: null;
		if (restoreLeaf && !tree.getEntry(restoreLeaf))
			return reject(
				"invalid_transition",
				"This failed turn cannot be continued safely because the saved process state is incomplete",
			);

		const continuePrompt =
			normalizeContinuePrompt(input.options?.prompt) ?? recovery.defaultPrompt(userPrompt);
		const mutation = new Mutation(process);
		reserveRecoveryStart(mutation, failedRun, acceptedStart, {
			startKind: "continue",
			turnType: "llm",
			continuation: {
				continueFromPiEntryId,
				continuePrompt,
				savedPrimaryLeafEntryId,
			},
		});
		mutation.resetTurnRecovery();
		mutation.event(
			{
				eventType: "continue_scheduled",
				level: "info",
				message: `Continue scheduled for turn ${failedRun.turnId}`,
				data: {
					fromTurnId: process.selectedTurnId,
					toTurnId: failedRun.turnId,
					selectedTurnId: failedRun.turnId,
					failedTurnRecord: failedRun.id,
					continueFromTurnRecordId: failedRun.id,
					continueFromPiEntryId,
					continuePrompt,
					attemptNumber: failedRun.attemptNumber,
				},
			},
			input.options?.actor ?? SYSTEM_ACTOR,
		);
		return accept({ mutation, metadata: modelOverrideMetadata(input.options) });
	},
};
