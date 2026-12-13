import type { Actor } from "@leitwerk-dev/domain";
import type { AutomaticFailedTurnRetry } from "@leitwerk-dev/process-sdk";
import { buildRetryWrites } from "../../process-engine/writes/build-retry-writes.js";
import { applyMetadataPatch, stampActorOnEvents } from "../../process-engine/writes/writes.js";
import { accept, modelOverrideMetadata, reject } from "../decision.js";
import { defineOperation } from "../operation.js";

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
