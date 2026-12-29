import {
	CONTINUE_FROM_PI_ENTRY_ID_METADATA_KEY,
	CONTINUE_FROM_TURN_RECORD_ID_METADATA_KEY,
	CONTINUE_PROMPT_METADATA_KEY,
	CONTINUE_SAVED_PRIMARY_LEAF_ENTRY_ID_METADATA_KEY,
	inferTerminalRecordingFailedTurnRecoveryContext,
	normalizeContinuePrompt,
	parseSemanticEntryRefsFromStateJsonLenient,
	readFailedTurnRecoveryContext,
	SYSTEM_ACTOR,
	toErrorMessage,
} from "@leitwerk-dev/domain";
import {
	resolveTurnContinuationLeafEntryId,
	resolveTurnContinuationUserPrompt,
} from "@leitwerk-dev/protocol";
import type { ReadonlyPiSessionTree } from "../../pi-session-tree.js";
import { isTurnAvailableForProcessGraph } from "../../process-graph.js";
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
		if (failedRun?.status !== "failed") {
			return reject("retry_target_missing", "No failed turn record is available for continuation");
		}
		if (failedRun.turnType !== "llm") {
			return reject("invalid_transition", "Only failed LLM turns can be continued");
		}

		const milestone = deps.events.latestByTurnRecordEventType(
			process.id,
			failedRun.id,
			"turn.completion_recorded",
		);
		if (milestone) {
			if (
				process.selectedTurnId !== failedRun.turnId ||
				failedRun.turnStartRecordId !== acceptedStart.id
			)
				return reject("stale_turn_record", "Completed result belongs to an older turn");
			const mutation = new Mutation(process);
			mutation.patch.lifecycleStatus = "active";
			mutation.worker = { kind: "restart_worker" };
			mutation.write((tx) => {
				tx.updateTurn(failedRun.id, {
					status: "running",
					endedAt: null,
					errorClass: null,
					errorSummary: null,
				});
			});
			const history = deps.events.listByInstanceTurnRecordEventTypes(process.id, failedRun.id, [
				"recovery.scheduled",
			]);
			mutation.event(
				{
					eventType: "recovery.resumed",
					level: "info",
					message: "Operator resumed completed work",
					data: {
						turnRecordId: failedRun.id,
						operation: "snapshot",
						reason: "operator_resume",
						previousFailure: failedRun.errorClass,
						previousReservations: history.filter((e) => e.eventType === "recovery.scheduled")
							.length,
					},
				},
				input.options?.actor,
			);
			return accept({ mutation });
		}
		const recovery =
			readFailedTurnRecoveryContext(process.metadata, failedRun.id) ??
			inferTerminalRecordingFailedTurnRecoveryContext(failedRun);
		if (
			!recovery ||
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

		const bounds = { endedAt: failedRun.endedAt };
		const continueFromPiEntryId = resolveTurnContinuationLeafEntryId(
			tree.entries,
			failedRun,
			bounds,
		);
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
			normalizeContinuePrompt(input.options?.prompt) ??
			normalizeContinuePrompt(resolveTurnContinuationUserPrompt(tree.entries, failedRun, bounds)) ??
			normalizeContinuePrompt(process.metadata?.[CONTINUE_PROMPT_METADATA_KEY]) ??
			recovery.suggestedContinuePrompt;
		const mutation = new Mutation(process);
		reserveRecoveryStart(mutation, failedRun, acceptedStart, {
			startKind: "continue",
			turnType: "llm",
			continuation: {
				continueFromPiEntryId,
				continuePrompt: continuePrompt ?? "",
				savedPrimaryLeafEntryId,
			},
		});
		mutation.updateMetadata(["retry"], (metadata) => {
			metadata[CONTINUE_FROM_TURN_RECORD_ID_METADATA_KEY] = failedRun.id;
			metadata[CONTINUE_FROM_PI_ENTRY_ID_METADATA_KEY] = continueFromPiEntryId;
			metadata[CONTINUE_PROMPT_METADATA_KEY] = continuePrompt;
			if (restoreLeaf) metadata[CONTINUE_SAVED_PRIMARY_LEAF_ENTRY_ID_METADATA_KEY] = restoreLeaf;
			else delete metadata[CONTINUE_SAVED_PRIMARY_LEAF_ENTRY_ID_METADATA_KEY];
		});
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
