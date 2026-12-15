import {
	buildFailedTurnRecoveryMetadata,
	type ProcessTurnRecord,
	type TurnFailedPayload,
} from "@leitwerk-dev/domain";
import { resolveCurrentExecutionTurnRecordId } from "../../process-execution.js";
import { accept, type OperationSpec, reject, validateTurnCorrelation } from "../decision.js";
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
		const expected = resolveCurrentExecutionTurnRecordId(ctx.process, ctx.deps.turnStarts);
		const error = validateTurnCorrelation("failure", payload.turnRecordId, expected);
		if (error) return error;
		const record = ctx.deps.turnRecords.getById(payload.turnRecordId);
		if (!record || record.instanceId !== ctx.process.id) {
			return reject(
				"stale_turn_record",
				"Accepted worker turn record is missing and cannot be failed",
			);
		}
		if (
			payload.turnId !== ctx.process.selectedTurnId ||
			payload.turnId !== record.turnId ||
			(payload.turnType !== undefined && payload.turnType !== record.turnType)
		)
			return reject("stale_turn", "Failure does not match the selected turn");
		const mutation = new Mutation(ctx.process);
		failTurn(mutation, record, payload);
		return accept({ mutation });
	},
};
