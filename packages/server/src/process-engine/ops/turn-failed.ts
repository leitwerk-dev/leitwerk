import {
	buildFailedTurnRecoveryMetadata,
	isWorkerErrorClass,
	type ProcessTurnRecord,
	type TurnFailedPayload,
} from "@leitwerk-dev/domain";
import { accept, admitTerminalReport, type OperationSpec, reject } from "../decision.js";
import { Mutation } from "../mutation.js";

/** @internal */
export function failTurn(
	mutation: Mutation,
	record: ProcessTurnRecord,
	payload: TurnFailedPayload,
) {
	const modelProfileId = record.modelProfileId ?? mutation.before.selectedTurnModelProfileId;
	const resultPiEntryId =
		payload.failureCode === "branch_drift" ? null : (payload.resultPiEntryId ?? null);
	mutation.write((tx) => {
		tx.updateTurn(record.id, {
			status: "failed",
			resultPiEntryId,
			...(modelProfileId != null ? { modelProfileId } : {}),
			errorSummary: payload.errorSummary,
			errorClass: payload.errorClass,
			endedAt: new Date().toISOString(),
		});
	});
	// The accepted worker-start anchor remains current while its linked record fails.
	mutation.patch.lifecycleStatus = "error";
	mutation.updateMetadata(["retry", "continuation"], (metadata) => {
		if (
			record.turnType === "llm" &&
			payload.recoveryContext &&
			payload.failureCode !== "branch_drift" &&
			payload.failureCode !== "preparation_superseded"
		)
			Object.assign(metadata, buildFailedTurnRecoveryMetadata(record.id, payload.recoveryContext));
	});

	const message = `Turn failed: ${payload.turnId}`;
	const data = {
		turnRecordId: payload.turnRecordId,
		turnId: payload.turnId,
		turnType: record.turnType,
		errorSummary: payload.errorSummary,
		errorClass: payload.errorClass,
		...(payload.failureCode ? { failureCode: payload.failureCode } : {}),
		...(payload.failureDetails ? { failureDetails: payload.failureDetails } : {}),
	};
	mutation.event({
		eventType: "turn_failed",
		level: "warn",
		message,
		data,
	});
}

export interface TurnFailedInput {
	instanceId: string;
	payload: TurnFailedPayload;
	onRecorded?: () => void;
}

export const TurnFailed: OperationSpec<TurnFailedInput> = {
	kind: "turn_failed",
	afterRecord(input) {
		input.onRecorded?.();
	},
	decide(ctx, { payload }) {
		const admission = admitTerminalReport(ctx, payload);
		if (!admission.ok) return admission;
		if (payload.errorClass !== undefined && !isWorkerErrorClass(payload.errorClass))
			return reject("invalid_error_class", "Invalid worker error class");
		const mutation = new Mutation(ctx.process);
		failTurn(mutation, admission.record, payload);
		return accept({ mutation });
	},
};
