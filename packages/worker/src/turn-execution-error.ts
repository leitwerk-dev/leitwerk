import type {
	FailedTurnRecoveryContext,
	TurnFailureCode,
	WorkerErrorClass,
} from "@leitwerk-dev/domain";
import { isWorkerErrorClass, toErrorMessage } from "@leitwerk-dev/domain";
import type { WorkerOperationEmitter } from "./diagnostics.js";
import { isPiBranchDriftError } from "./pi-branch-guard.js";

export type TurnFailureReportOptions = {
	recoveryContext?: FailedTurnRecoveryContext | null;
	restorePrimaryLeaf?: boolean;
	failureCode?: TurnFailureCode | null;
	failureDetails?: Record<string, unknown> | null;
};

export class TurnExecutionError extends Error {
	constructor(
		readonly turnId: string,
		readonly errorClass: WorkerErrorClass,
		message: string,
		readonly resultPiEntryId: string | null = null,
		readonly options: TurnFailureReportOptions = {},
	) {
		super(message);
		this.name = "TurnExecutionError";
	}
}

export function classifyRuntimeError(
	error: unknown,
	fallbackErrorClass: WorkerErrorClass = "infrastructure",
): {
	errorClass: WorkerErrorClass;
	message: string;
} {
	if (error instanceof TurnExecutionError) {
		return { errorClass: error.errorClass, message: error.message };
	}
	if (
		typeof error === "object" &&
		error !== null &&
		"errorClass" in error &&
		isWorkerErrorClass(String((error as { errorClass?: unknown }).errorClass))
	) {
		const customError = error as { errorClass: WorkerErrorClass; message?: unknown };
		return {
			errorClass: customError.errorClass,
			message:
				typeof customError.message === "string" && customError.message.trim() !== ""
					? customError.message
					: String(error),
		};
	}
	return { errorClass: fallbackErrorClass, message: toErrorMessage(error) };
}

export function turnErrorFromCause(
	error: unknown,
	input: {
		turnId: string;
		turnRecordId: string;
		currentLeafId: string | null;
		code: string;
		emit?: WorkerOperationEmitter;
		emitWorkerError?: boolean;
		fallbackErrorClass?: WorkerErrorClass;
		messagePrefix?: string;
	},
): TurnExecutionError {
	const classified = classifyRuntimeError(error, input.fallbackErrorClass);
	const message = input.messagePrefix
		? `${input.messagePrefix}: ${classified.message}`
		: classified.message;
	const drift = isPiBranchDriftError(error) ? error : null;
	if (drift) input.emit?.({ kind: "session_tainted", reason: `branch_drift:${input.turnId}` });
	if (input.emitWorkerError ?? true) {
		input.emit?.({
			kind: "error",
			payload: {
				level: "error",
				code: input.code,
				message,
				turnRecordId: input.turnRecordId,
				turnId: input.turnId,
				errorClass: classified.errorClass,
				...(drift ? { details: drift.failureDetails } : {}),
			},
		});
	}
	return new TurnExecutionError(
		input.turnId,
		classified.errorClass,
		message,
		drift ? null : input.currentLeafId,
		drift?.toTurnFailureOptions(),
	);
}

export { toErrorMessage } from "@leitwerk-dev/domain";
