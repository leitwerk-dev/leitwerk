import { randomUUID } from "node:crypto";
import type {
	FailedTurnRecoveryContext,
	ProcessInstance,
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
	readonly errorClass: WorkerErrorClass;
	readonly turnId: string;
	readonly failureCode: TurnFailureCode | null;
	readonly failureDetails: Record<string, unknown> | null;
	readonly recoveryContext: FailedTurnRecoveryContext | null;

	constructor(
		turnId: string,
		errorClass: WorkerErrorClass,
		message: string,
		options: Omit<TurnFailureReportOptions, "restorePrimaryLeaf"> = {},
	) {
		super(message);
		this.name = "TurnExecutionError";
		this.turnId = turnId;
		this.errorClass = errorClass;
		this.failureCode = options.failureCode ?? null;
		this.failureDetails = options.failureDetails ?? null;
		this.recoveryContext = options.recoveryContext ?? null;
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

export function buildTurnFailureReport(
	error: unknown,
	input: {
		turnId: string;
		currentLeafId: string | null;
		fallbackErrorClass?: WorkerErrorClass;
		messagePrefix?: string;
	},
) {
	const classified = classifyRuntimeError(error, input.fallbackErrorClass);
	const branchDrift = isPiBranchDriftError(error) ? error : null;
	return {
		errorClass: classified.errorClass,
		message: input.messagePrefix
			? `${input.messagePrefix}: ${classified.message}`
			: classified.message,
		resultPiEntryId: branchDrift ? null : input.currentLeafId,
		...(branchDrift
			? {
					details: branchDrift.failureDetails,
					options: branchDrift.toTurnFailureOptions(),
					taintReason: `branch_drift:${input.turnId}`,
				}
			: {}),
	};
}

/** @internal */
export function resolveTurnRecordIdForExecution(
	process: Pick<ProcessInstance, "selectedTurnId">,
	turnId: string,
	acceptedTurnRecordId?: string | null,
): string {
	if (
		process.selectedTurnId === turnId &&
		typeof acceptedTurnRecordId === "string" &&
		acceptedTurnRecordId.trim() !== ""
	) {
		return acceptedTurnRecordId;
	}
	return `trn_${randomUUID().replace(/-/g, "")}`;
}

/** @internal */
export function failTurnFromError(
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
		restorePrimaryLeaf?: boolean;
		reportFailedTurn: (
			errorClass: WorkerErrorClass,
			message: string,
			resultPiEntryId: string | null,
			options?: TurnFailureReportOptions,
		) => Promise<never>;
	},
): Promise<never> {
	const failure = buildTurnFailureReport(error, {
		turnId: input.turnId,
		currentLeafId: input.currentLeafId,
		fallbackErrorClass: input.fallbackErrorClass,
		messagePrefix: input.messagePrefix,
	});
	if (failure.taintReason) {
		input.emit?.({ kind: "session_tainted", reason: failure.taintReason });
	}
	if (input.emitWorkerError ?? true) {
		input.emit?.({
			kind: "error",
			payload: {
				level: "error",
				code: input.code,
				message: failure.message,
				turnRecordId: input.turnRecordId,
				turnId: input.turnId,
				errorClass: failure.errorClass,
				...(failure.details ? { details: failure.details } : {}),
			},
		});
	}
	return input.reportFailedTurn(
		failure.errorClass,
		failure.message,
		failure.resultPiEntryId,
		input.restorePrimaryLeaf === undefined
			? failure.options
			: { ...(failure.options ?? {}), restorePrimaryLeaf: input.restorePrimaryLeaf },
	);
}

export { toErrorMessage } from "@leitwerk-dev/domain";
