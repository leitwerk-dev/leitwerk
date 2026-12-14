import {
	buildFailedTurnRecoveryMetadata,
	type ProcessInstance,
	type ProcessTurnRecord,
	type TurnFailedPayload,
} from "@leitwerk-dev/domain";
import { resolveCurrentExecutionTurnRecordId } from "../../process-execution.js";
import { accept, reject, validateTurnCorrelation } from "../decision.js";
import { defineOperation } from "../operation.js";
import {
	appendProcessEvent,
	applyProcessPatchField,
	createWrites,
	updateProcessMetadata,
	type Writes,
} from "../writes/writes.js";

/** @internal */
export interface TurnFailedWritesInput {
	/** @internal */
	process: ProcessInstance;
	/** @internal */
	payload: TurnFailedPayload;
	/** @internal */
	existingTurnRecord: ProcessTurnRecord;
	/** @internal */
	endedAt?: string;
}

/** @internal */
export function buildTurnFailedWrites(input: TurnFailedWritesInput): Writes {
	const { process, payload, existingTurnRecord } = input;
	const endedAt = input.endedAt ?? new Date().toISOString();
	const plan = createWrites();

	const modelProfileId =
		existingTurnRecord.modelProfileId ?? process.selectedTurnModelProfileId ?? null;
	const resultPiEntryId =
		payload.failureCode === "branch_drift" ? null : (payload.resultPiEntryId ?? null);
	const failedTurnFields = {
		turnType: payload.turnType,
		status: "failed" as const,
		resultPiEntryId,
		...(modelProfileId !== null ? { modelProfileId } : {}),
		errorSummary: payload.errorSummary,
		...(payload.errorClass !== undefined ? { errorClass: payload.errorClass } : {}),
		endedAt,
	};
	plan.turnRecordWrites.push({
		kind: "update",
		id: payload.turnRecordId,
		input: failedTurnFields,
	});

	applyProcessPatchField(plan, process, "selectedTurnId", payload.turnId);
	// The accepted worker-start anchor remains current while its linked record fails.
	applyProcessPatchField(plan, process, "lifecycleStatus", "error");
	updateProcessMetadata(plan, process, ["retry", "continuation"], (metadata) => {
		const failedTurnRecovery =
			payload.turnType === "llm" &&
			payload.failureCode !== "branch_drift" &&
			payload.failureCode !== "preparation_superseded"
				? (payload.recoveryContext ?? null)
				: null;
		if (failedTurnRecovery) {
			Object.assign(
				metadata,
				buildFailedTurnRecoveryMetadata(payload.turnRecordId, failedTurnRecovery),
			);
		}
	});

	const message = `Turn failed: ${payload.turnId}`;
	const data = {
		turnRecordId: payload.turnRecordId,
		turnId: payload.turnId,
		turnType: payload.turnType,
		errorSummary: payload.errorSummary,
		errorClass: payload.errorClass,
		...(payload.failureCode ? { failureCode: payload.failureCode } : {}),
		...(payload.failureDetails ? { failureDetails: payload.failureDetails } : {}),
	};
	appendProcessEvent(plan, process, {
		eventType: "turn_failed",
		level: "warn",
		message,
		data,
	});

	return plan;
}

export interface TurnFailedInput {
	instanceId: string;
	payload: TurnFailedPayload;
	onRecorded?: () => void;
}

export const TurnFailed = defineOperation<"turn_failed", TurnFailedInput, void>({
	kind: "turn_failed",
	label: "Turn failed",
	afterRecord(input) {
		input.onRecorded?.();
	},
	decide(ctx, input) {
		const expected = resolveCurrentExecutionTurnRecordId(ctx.process, ctx.deps.turnStarts);
		const error = validateTurnCorrelation("failure", input.payload.turnRecordId, expected);
		if (error) return error;
		const existingTurnRecord = ctx.deps.turnRecords.getById(input.payload.turnRecordId);
		if (!existingTurnRecord) {
			return reject(
				"stale_turn_record",
				"Accepted worker turn record is missing and cannot be failed",
			);
		}
		return accept({
			writes: buildTurnFailedWrites({
				process: ctx.process,
				payload: input.payload,
				existingTurnRecord,
			}),
		});
	},
});
