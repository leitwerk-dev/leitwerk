import { isDeepStrictEqual } from "node:util";
import { createGenericFailedTurnRecoveryContext, isTurnFailureCode } from "@leitwerk-dev/domain";
import type {
	WorkerTurnFailedPayload,
	WorkerTurnOutcomePayload,
} from "@leitwerk-dev/worker-protocol";
import type { RepositoryBundle } from "../db/repositories.js";
import type { ProcessEngine } from "../process-engine/types.js";
import type { createWorkerEventIngestor } from "./worker-event-ingestor.js";

export interface WorkerTurnIpcRecorderDeps
	extends Pick<RepositoryBundle, "processes" | "turnRecords" | "events"> {
	commands: ProcessEngine;
	eventIngestor: ReturnType<typeof createWorkerEventIngestor>;
}

/** @internal */
export interface WorkerTurnIpcRecorderCallbacks {
	onTurnTerminalRejected?: (instanceId: string, workerId: string, turnRecordId: string) => void;
	onTurnTerminalRecorded?: (instanceId: string, workerId: string, turnRecordId: string) => void;
	onTurnFailedRecorded?: (input: {
		/** @internal */
		instanceId: string;
		/** @internal */
		workerId: string;
		/** @internal */
		turnRecordId: string;
		/** @internal */
		turnId: string;
		/** @internal */
		turnType: WorkerTurnFailedPayload["turnType"];
		/** @internal */
		errorSummary: string;
		/** @internal */
		errorClass?: WorkerTurnFailedPayload["errorClass"];
		/** @internal */
		failureCode?: WorkerTurnFailedPayload["failureCode"];
	}) => void;
	onTurnTerminalRecordingFailed?: (input: {
		/** @internal */
		instanceId: string;
		/** @internal */
		workerId: string;
		/** @internal */
		turnRecordId: string;
		/** @internal */
		terminalType: "outcome" | "failure";
		/** @internal */
		code: string;
		/** @internal */
		message: string;
	}) => void;
}

type TerminalReport = {
	instanceId: string;
	workerId: string;
	workerLeaseId: string;
	turnRecordId: string;
	resultPiEntryId?: string | null;
	recoveryContext?: import("@leitwerk-dev/domain").FailedTurnRecoveryContext | null;
} & (
	| { terminalType: "outcome"; outcome: WorkerTurnOutcomePayload }
	| { terminalType: "failure"; outcome?: never }
);

function failureDetails(result: unknown): {
	code: string;
	message: string;
} {
	if (result instanceof Error) {
		return { code: "turn_terminal_recording_threw", message: result.message };
	}
	if (typeof result === "object" && result !== null && "ok" in result && result.ok === false) {
		const rejected = result as { code?: unknown; message?: unknown };
		return {
			code: typeof rejected.code === "string" ? rejected.code : "turn_terminal_recording_rejected",
			message:
				typeof rejected.message === "string"
					? rejected.message
					: "Turn terminal recording was rejected",
		};
	}
	return {
		code: "turn_terminal_recording_failed",
		message: "Turn terminal recording failed",
	};
}

export function createWorkerTurnIpcRecorder(
	deps: WorkerTurnIpcRecorderDeps,
	callbacks: WorkerTurnIpcRecorderCallbacks,
) {
	const acknowledge = (instanceId: string, workerId: string, turnRecordId: string): void => {
		if (deps.eventIngestor.getLiveTurnRecordId(instanceId) === turnRecordId)
			deps.eventIngestor.clearLiveTurnState(instanceId);
		callbacks.onTurnTerminalRecorded?.(instanceId, workerId, turnRecordId);
	};
	const reportRecordingFailure = (
		input: Parameters<NonNullable<typeof callbacks.onTurnTerminalRecordingFailed>>[0],
	): void => {
		try {
			callbacks.onTurnTerminalRecordingFailed?.(input);
		} catch {
			// Observability must not prevent durable failure recovery or terminal replay.
		}
	};
	const reportRecordedTurnFailure = (
		input: Parameters<NonNullable<typeof callbacks.onTurnFailedRecorded>>[0],
	): void => {
		try {
			callbacks.onTurnFailedRecorded?.(input);
		} catch {
			// Observability must not turn a durably recorded business failure into an IPC failure.
		}
	};

	// Recheck after a rejected write too. A concurrent report can commit while
	// this one waits for the process lock.
	const handleReplay = (input: TerminalReport): boolean => {
		const { instanceId, workerId, turnRecordId, outcome } = input;
		const existing = deps.turnRecords.getById(turnRecordId);
		if (existing?.status !== (outcome ? "succeeded" : "failed")) return false;
		let matches = existing.instanceId === instanceId;
		if (outcome) {
			const accepted = deps.events.latestByTurnRecordEventType(
				instanceId,
				turnRecordId,
				"turn_outcome_recorded",
			)?.data;
			matches =
				matches &&
				existing.turnId === outcome.turnId &&
				(outcome.turnType === undefined || existing.turnType === outcome.turnType) &&
				(existing.turnType !== "llm" ||
					(existing.resultPiEntryId === (outcome.resultPiEntryId ?? null) &&
						existing.turnResultMarkdown === (outcome.turnResultMarkdown ?? null))) &&
				accepted?.outcome === outcome.outcome &&
				(isDeepStrictEqual(accepted.params ?? {}, outcome.params ?? {}) ||
					deps.commands.matchesOutcomeParams(
						existing.turnStartRecordId ?? null,
						{ ...outcome, instanceId },
						accepted.params ?? {},
					));
		}
		if (matches) acknowledge(instanceId, workerId, turnRecordId);
		else callbacks.onTurnTerminalRejected?.(instanceId, workerId, turnRecordId);
		return true;
	};
	const recoverRecordingFailure = async (
		input: TerminalReport & { failure: unknown },
	): Promise<void> => {
		const details = failureDetails(input.failure);
		reportRecordingFailure({
			instanceId: input.instanceId,
			workerId: input.workerId,
			turnRecordId: input.turnRecordId,
			terminalType: input.terminalType,
			...details,
		});
		try {
			if (handleReplay(input)) return;
			// A rejected correlation cannot authorize failure recovery for the running attempt.
			if (["stale_turn", "stale_turn_record", "missing_turn_record_id"].includes(details.code)) {
				callbacks.onTurnTerminalRejected?.(input.instanceId, input.workerId, input.turnRecordId);
				return;
			}
			const fallback = await deps.commands.recordWorkerFailure(input.instanceId, {
				workerLeaseId: input.workerLeaseId,
				errorCode: details.code,
				message: `Server could not durably record worker turn ${input.terminalType}: ${details.message}`,
				errorClass: "infrastructure",
				resultPiEntryId: input.resultPiEntryId,
				recoveryContext: input.recoveryContext,
			});
			if (fallback.ok || deps.turnRecords.getById(input.turnRecordId)?.status === "failed") {
				acknowledge(input.instanceId, input.workerId, input.turnRecordId);
			} else {
				reportRecordingFailure({
					instanceId: input.instanceId,
					workerId: input.workerId,
					turnRecordId: input.turnRecordId,
					terminalType: input.terminalType,
					code: "worker_failure_fallback_rejected",
					message: fallback.message,
				});
			}
		} catch (fallbackError: unknown) {
			const fallbackDetails = failureDetails(fallbackError);
			reportRecordingFailure({
				instanceId: input.instanceId,
				workerId: input.workerId,
				turnRecordId: input.turnRecordId,
				terminalType: input.terminalType,
				code: "worker_failure_fallback_failed",
				message: fallbackDetails.message,
			});
		}
	};
	const recordTerminal = async (
		input: TerminalReport & {
			record: (options: { onRecorded: () => void }) => Promise<{ ok: boolean }>;
			onSuccess?: () => void;
		},
	): Promise<void> => {
		try {
			if (handleReplay(input)) return;
			const onRecorded = () => acknowledge(input.instanceId, input.workerId, input.turnRecordId);
			const result = await input.record({ onRecorded });
			if (!result.ok) {
				await recoverRecordingFailure({ ...input, failure: result });
				return;
			}
			input.onSuccess?.();
		} catch (error: unknown) {
			await recoverRecordingFailure({ ...input, failure: error });
		}
	};

	return {
		recordTurnOutcome(
			instanceId: string,
			workerId: string,
			workerLeaseId: string,
			payload: WorkerTurnOutcomePayload,
		): void {
			void recordTerminal({
				instanceId,
				workerId,
				workerLeaseId,
				turnRecordId: payload.turnRecordId,
				terminalType: "outcome",
				outcome: payload,
				record: (options) =>
					deps.commands.recordTurnOutcome(instanceId, { ...payload, instanceId }, options),
				resultPiEntryId: payload.resultPiEntryId,
				recoveryContext: createGenericFailedTurnRecoveryContext(),
			});
		},
		recordTurnFailed(
			instanceId: string,
			workerId: string,
			workerLeaseId: string,
			payload: WorkerTurnFailedPayload,
		): void {
			const { errorClass, failureCode, failureDetails: details, ...rest } = payload;
			const normalizedFailureCode =
				failureCode && isTurnFailureCode(failureCode) ? failureCode : undefined;
			void recordTerminal({
				instanceId,
				workerId,
				workerLeaseId,
				turnRecordId: rest.turnRecordId,
				terminalType: "failure",
				record: (options) =>
					deps.commands.recordTurnFailed(
						instanceId,
						{
							instanceId,
							errorClass,
							...(normalizedFailureCode
								? { failureCode: normalizedFailureCode, failureDetails: details }
								: {}),
							...rest,
						},
						options,
					),
				onSuccess: () =>
					reportRecordedTurnFailure({
						instanceId,
						workerId,
						turnRecordId: rest.turnRecordId,
						turnId: rest.turnId,
						turnType: deps.turnRecords.getById(rest.turnRecordId)?.turnType ?? rest.turnType,
						errorSummary: rest.errorSummary,
						...(errorClass !== undefined ? { errorClass } : {}),
						...(normalizedFailureCode !== undefined ? { failureCode: normalizedFailureCode } : {}),
					}),
				resultPiEntryId: rest.resultPiEntryId,
				recoveryContext: rest.recoveryContext,
			});
		},
	};
}
