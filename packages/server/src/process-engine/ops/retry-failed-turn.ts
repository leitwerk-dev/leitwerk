import type { Actor } from "@leitwerk-dev/domain";
import type { AutomaticFailedTurnRetry } from "@leitwerk-dev/process-sdk";
import {
	appendProcessEvent,
	applyMetadataPatch,
	stampActorOnEvents,
	updateProcessMetadata,
	type Writes,
} from "../../process-engine/writes/writes.js";
import { getProcessTurnGraph, type ProcessGraphRegistry } from "../../process-graph.js";
import { accept, modelOverrideMetadata, reject } from "../decision.js";
import { defineOperation } from "../operation.js";
import {
	buildRecoveryStartWrites,
	type RecoveryStartWritesInput,
} from "../writes/build-recovery-start-writes.js";

/** @internal */
export interface RetryWritesInput extends RecoveryStartWritesInput {
	/** @internal */
	processGraphs: ProcessGraphRegistry;
}

/** @internal */
export function buildRetryWrites(input: RetryWritesInput): Writes {
	const { process, failedRun } = input;
	const retryTurn = getProcessTurnGraph(input.processGraphs, process.processId, failedRun.turnId);
	if (!retryTurn) {
		throw new Error(
			`Could not derive a retryable selected turn for '${failedRun.turnId}' on process '${process.processId}'`,
		);
	}
	if (retryTurn.turnType !== "llm" && retryTurn.turnType !== "automatic") {
		throw new Error(
			`Worker retry cannot target '${retryTurn.turnType}' turn '${failedRun.turnId}'`,
		);
	}
	const plan = buildRecoveryStartWrites(input, {
		startKind: "retry",
		turnType: retryTurn.turnType,
		continuation: null,
	});
	updateProcessMetadata(plan, process, ["retry", "continuation"], (metadata) => {
		if (failedRun.forkPiEntryId) {
			metadata.retryForkPiEntryId = failedRun.forkPiEntryId;
			metadata.retryFromTurnRecordId = failedRun.id;
		}
	});

	const message = `Retry scheduled for turn ${failedRun.turnId}`;
	const data = {
		fromTurnId: process.selectedTurnId,
		toTurnId: failedRun.turnId,
		selectedTurnId: failedRun.turnId,
		failedTurnRecord: failedRun.id,
		retryForkPiEntryId: failedRun.forkPiEntryId ?? null,
		attemptNumber: failedRun.attemptNumber,
	};
	appendProcessEvent(plan, process, {
		eventType: "retry_scheduled",
		level: "info",
		message,
		data,
	});

	return plan;
}

export interface RetryFailedTurnInput {
	instanceId: string;
	nextTurnModelProfileId?: string | null;
	providerOptions?: Readonly<Record<string, string>>;
	actor?: Actor;
	automatic?: AutomaticFailedTurnRetry;
}

export const RetryFailedTurn = defineOperation<"retry_failed_turn", RetryFailedTurnInput, void>({
	kind: "retry_failed_turn",
	label: "Retry failed turn",
	admission: "new_turn",
	messages: {
		reconcileErrorMessage: "Process was reactivated, but the worker could not be started cleanly",
	},
	decide(ctx, input) {
		const currentStartId =
			ctx.process.currentExecution?.kind === "worker_start"
				? ctx.process.currentExecution.id
				: null;
		const currentStart = currentStartId ? ctx.deps.turnStarts.getById(currentStartId) : null;
		const failedRun =
			currentStart?.state.kind === "accepted"
				? ctx.deps.turnRecords.getById(currentStart.state.turnRecordId)
				: null;
		if (
			!currentStart ||
			currentStart.state.kind !== "accepted" ||
			!failedRun ||
			failedRun.status !== "failed"
		) {
			return reject("retry_target_missing", "No failed turn record is available for retry");
		}
		if (ctx.process.lifecycleStatus !== "error") {
			return reject("invalid_transition", "Process is not in an error state");
		}

		const automatic = input.automatic;
		if (automatic) {
			const { expected, turnRecordId, metadata } = automatic;
			if (
				failedRun.id !== turnRecordId ||
				failedRun.turnId !== ctx.process.selectedTurnId ||
				expected.id !== ctx.process.id ||
				expected.currentExecution?.kind !== "worker_start" ||
				expected.currentExecution.id !== currentStart.id ||
				expected.lifecycleStatus !== ctx.process.lifecycleStatus ||
				expected.selectedTurnId !== ctx.process.selectedTurnId ||
				expected.planRevision !== ctx.process.planRevision ||
				expected.paramsJson !== ctx.process.paramsJson ||
				expected.stateJson !== ctx.process.stateJson ||
				Object.keys(metadata).some(
					(key) =>
						JSON.stringify(expected.metadata?.[key]) !==
						JSON.stringify(ctx.process.metadata?.[key]),
				)
			)
				return reject("retry_target_missing", "The observed failed turn is no longer current");
		}

		const writes = buildRetryWrites({
			processGraphs: ctx.deps.processGraphs,
			process: ctx.process,
			failedRun,
			acceptedStart: currentStart,
		});
		if (automatic) {
			const metadata =
				"metadata" in writes.processPatch ? writes.processPatch.metadata : ctx.process.metadata;
			applyMetadataPatch(writes, ctx.process, { ...metadata, ...automatic.metadata });
		}
		stampActorOnEvents(writes, input.actor, "retry_scheduled");
		return accept({
			writes,
			metadata: modelOverrideMetadata(input),
		});
	},
});
