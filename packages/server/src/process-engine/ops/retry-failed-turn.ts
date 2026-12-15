import { type Actor, SYSTEM_ACTOR } from "@leitwerk-dev/domain";
import type { AutomaticFailedTurnRetry } from "@leitwerk-dev/process-sdk";
import { getProcessTurnGraph } from "../../process-graph.js";
import { accept, modelOverrideMetadata, type OperationSpec, reject } from "../decision.js";
import { Mutation } from "../mutation.js";
import { reserveRecoveryStart } from "../transitions.js";

export interface RetryFailedTurnInput {
	instanceId: string;
	nextTurnModelProfileId?: string | null;
	providerOptions?: Readonly<Record<string, string>>;
	actor?: Actor;
	automatic?: AutomaticFailedTurnRetry;
}

export const RetryFailedTurn: OperationSpec<RetryFailedTurnInput> = {
	kind: "retry_failed_turn",
	admission: "new_turn",
	reconcileErrorMessage: "Process was reactivated, but the worker could not be started cleanly",
	decide({ process, deps }, input) {
		const currentStartId =
			process.currentExecution?.kind === "worker_start" ? process.currentExecution.id : null;
		const currentStart = currentStartId ? deps.turnStarts.getById(currentStartId) : null;
		const failedRun =
			currentStart?.state.kind === "accepted"
				? deps.turnRecords.getById(currentStart.state.turnRecordId)
				: null;
		if (
			!currentStart ||
			currentStart.state.kind !== "accepted" ||
			!failedRun ||
			failedRun.status !== "failed"
		) {
			return reject("retry_target_missing", "No failed turn record is available for retry");
		}
		if (process.lifecycleStatus !== "error") {
			return reject("invalid_transition", "Process is not in an error state");
		}

		const automatic = input.automatic;
		if (automatic) {
			const { expected, turnRecordId, metadata } = automatic;
			if (
				failedRun.id !== turnRecordId ||
				failedRun.turnId !== process.selectedTurnId ||
				expected.id !== process.id ||
				expected.currentExecution?.kind !== "worker_start" ||
				expected.currentExecution.id !== currentStart.id ||
				expected.lifecycleStatus !== process.lifecycleStatus ||
				expected.selectedTurnId !== process.selectedTurnId ||
				expected.planRevision !== process.planRevision ||
				expected.paramsJson !== process.paramsJson ||
				expected.stateJson !== process.stateJson ||
				Object.keys(metadata).some(
					(key) =>
						JSON.stringify(expected.metadata?.[key]) !== JSON.stringify(process.metadata?.[key]),
				)
			)
				return reject("retry_target_missing", "The observed failed turn is no longer current");
		}

		const target = getProcessTurnGraph(deps.processGraphs, process.processId, failedRun.turnId);
		if (target?.turnType !== "llm" && target?.turnType !== "automatic") {
			return reject("invalid_transition", "Only worker turns can be retried");
		}
		const mutation = new Mutation(process);
		reserveRecoveryStart(mutation, failedRun, currentStart, {
			startKind: "retry",
			turnType: target.turnType,
			continuation: null,
		});
		mutation.updateMetadata(["retry", "continuation"], (metadata) => {
			if (failedRun.forkPiEntryId) {
				metadata.retryForkPiEntryId = failedRun.forkPiEntryId;
				metadata.retryFromTurnRecordId = failedRun.id;
			}
			if (automatic) Object.assign(metadata, automatic.metadata);
		});
		mutation.event(
			{
				eventType: "retry_scheduled",
				level: "info",
				message: `Retry scheduled for turn ${failedRun.turnId}`,
				data: {
					fromTurnId: process.selectedTurnId,
					toTurnId: failedRun.turnId,
					selectedTurnId: failedRun.turnId,
					failedTurnRecord: failedRun.id,
					retryForkPiEntryId: failedRun.forkPiEntryId ?? null,
					attemptNumber: failedRun.attemptNumber,
				},
			},
			input.actor ?? SYSTEM_ACTOR,
		);
		return accept({ mutation, metadata: modelOverrideMetadata(input) });
	},
};
