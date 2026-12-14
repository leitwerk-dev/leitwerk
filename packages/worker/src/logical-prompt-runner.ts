import {
	DEFAULT_CONTINUE_PROMPT,
	type FailedTurnRecoveryContext,
	type WorkerErrorClass,
} from "@leitwerk-dev/domain";
import type { LlmTurnDefinition } from "@leitwerk-dev/process-sdk";
import type { WorkerDiagnosticPayload, WorkerOperationEmitter } from "./diagnostics.js";
import {
	ensureIdentifiedPrompt,
	findIdentifiedPrompt,
	type LeitwerkPromptIdentity,
} from "./identified-pi-entry.js";
import type { PiTreeHandle, PiTurnExecutionResult } from "./pi-adapter.js";
import {
	OperatorAbortError,
	type PromptGuardScheduler,
	PromptGuardSuspension,
	PromptTimeoutError,
	promptWithGuards,
} from "./prompt-guards.js";
import { failTurnFromError, type TurnFailureReportOptions } from "./turn-execution-error.js";
import {
	TERMINAL_ACKNOWLEDGEMENT_TIMEOUT_MS,
	type ToolCompletionSnapshot,
	type TurnOutcomeSelection,
	type TurnOutcomeToolSession,
} from "./turn-outcome-tool-session.js";
import { prepareContinuationUserPrompt } from "./turn-tree-planning.js";

const MAX_COMPACTION_CONTINUE_ATTEMPTS = 3;

export function shouldAutoContinueAfterPromptReturn(input: {
	resolvedOutcome: boolean;
	sawCompaction: boolean;
	compactionContinueAttempts: number;
}): boolean {
	return (
		!input.resolvedOutcome &&
		input.sawCompaction &&
		input.compactionContinueAttempts < MAX_COMPACTION_CONTINUE_ATTEMPTS
	);
}

function isContextWindowError(error: unknown): boolean {
	const message = error instanceof Error ? error.message : String(error);
	const normalized = message.toLowerCase();
	return [
		"context_length_exceeded",
		"context length exceeded",
		"context window",
		"maximum context length",
		"max context length",
		"input is too long",
		"too many input tokens",
		"prompt is too long",
		"token limit exceeded",
	].some((marker) => normalized.includes(marker));
}

function currentLeafIsCompaction(piHandle: Pick<PiTreeHandle, "getLeafId" | "getEntry">): boolean {
	const leafId = piHandle.getLeafId();
	return leafId ? piHandle.getEntry(leafId)?.type === "compaction" : false;
}

export function shouldAutoContinueAfterCompactionError(input: {
	error: unknown;
	piHandle: Pick<PiTreeHandle, "getLeafId" | "getEntry">;
	compactionContinueAttempts: number;
}): boolean {
	return (
		input.compactionContinueAttempts < MAX_COMPACTION_CONTINUE_ATTEMPTS &&
		isContextWindowError(input.error) &&
		currentLeafIsCompaction(input.piHandle)
	);
}

export type LogicalTurnPromptPlan =
	| { kind: "prompt"; promptText: string }
	| {
			kind: "continue";
			continueUserPrompt: string | null;
			identifiedPrompt?: LeitwerkPromptIdentity;
			prepareForContinuation?: () => Promise<void>;
	  };

const DEFAULT_CONTINUATION_PLAN: LogicalTurnPromptPlan = {
	kind: "continue",
	continueUserPrompt: DEFAULT_CONTINUE_PROMPT,
};

export interface LogicalPromptAttempt<TOutcome extends string> {
	completionState: ToolCompletionSnapshot<TOutcome>;
	promptResult: PiTurnExecutionResult;
	resolvedOutcome: TurnOutcomeSelection<TOutcome> | null;
}

export async function executeLogicalPromptPlan<TOutcome extends string>(input: {
	plan: LogicalTurnPromptPlan;
	baseState?: ToolCompletionSnapshot<TOutcome>;
	turnId: string;
	turnRecordId: string;
	piHandle: PiTreeHandle;
	turnDef: LlmTurnDefinition<TOutcome, unknown, unknown>;
	toolSession: TurnOutcomeToolSession<TOutcome>;
	scheduler: PromptGuardScheduler;
	turnMaxDurationMs?: number;
	turnInactivityTimeoutMs?: number;
	turnAbortGracePeriodMs?: number;
	operatorAbortSignal?: AbortSignal;
	emit?: WorkerOperationEmitter;
	reportFailedTurn(
		errorClass: WorkerErrorClass,
		message: string,
		resultPiEntryId: string | null,
		options?: TurnFailureReportOptions,
	): Promise<never>;
}): Promise<LogicalPromptAttempt<TOutcome>> {
	input.toolSession.reset(input.baseState);
	const trace = (payload: WorkerDiagnosticPayload) => input.emit?.({ kind: "trace", payload });
	const { turnId, turnRecordId, emit, reportFailedTurn } = input;
	const failureContext = () => ({
		turnId,
		turnRecordId,
		emit,
		reportFailedTurn,
		currentLeafId: input.piHandle.getLeafId(),
	});
	let currentPlan = input.plan;
	let compactionContinueAttempts = 0;
	const requestCompactionContinuation = (resultPiEntryId: string | null, afterError = false) => {
		compactionContinueAttempts += 1;
		trace({
			level: "info",
			code: afterError
				? "turn.compaction_error_continue_requested"
				: "turn.compaction_continue_requested",
			message: `Turn '${input.turnId}' requested an explicit continue after ${afterError ? "context-window compaction" : "compaction"}`,
			turnRecordId: input.turnRecordId,
			turnId: input.turnId,
			details: { attempt: compactionContinueAttempts, resultPiEntryId },
		});
		currentPlan = DEFAULT_CONTINUATION_PLAN;
	};

	for (;;) {
		const plan = currentPlan;
		const guardSuspension = new PromptGuardSuspension();
		const promptOptions = {
			tools: input.toolSession.tools,
			activeTools: input.toolSession.activeTools,
			shouldBlockToolCall: (toolName: string) => input.toolSession.shouldBlockToolCall(toolName),
			shouldStopAfterTurn: (toolResults: readonly unknown[]) => {
				let rejected = false;
				for (const message of toolResults) {
					rejected = input.toolSession.recordToolResult(message) || rejected;
				}
				return rejected || Boolean(input.toolSession.getCompletionState().abortReason);
			},
			suspendPromptGuards: () => guardSuspension.suspend(),
			terminalAcknowledgement: {
				...input.toolSession.terminalAcknowledgement,
				timeoutMs: TERMINAL_ACKNOWLEDGEMENT_TIMEOUT_MS,
				isOperatorAbortRequested: () => input.operatorAbortSignal?.aborted === true,
			},
		};

		let runPrompt = () =>
			plan.kind === "continue"
				? input.piHandle.continueTurn(promptOptions)
				: input.piHandle.prompt(plan.promptText ?? "", promptOptions);
		if (plan.kind === "continue") {
			try {
				await plan.prepareForContinuation?.();
				if (plan.continueUserPrompt !== null) {
					const content = plan.continueUserPrompt;
					const identity = plan.identifiedPrompt;
					if (identity) {
						const expectedParentId = input.piHandle.getLeafId();
						if (findIdentifiedPrompt(input.piHandle, identity)) {
							await ensureIdentifiedPrompt({
								piHandle: input.piHandle,
								identity,
								content,
								expectedParentId,
							});
						} else {
							runPrompt = () =>
								input.piHandle.promptCustom({ content, details: identity }, promptOptions);
						}
					} else {
						const promptText = await prepareContinuationUserPrompt({
							piHandle: input.piHandle,
							turnId: input.turnId,
							promptText: content,
						});
						if (promptText) {
							runPrompt = () => input.piHandle.promptLiteral(promptText, promptOptions);
						}
					}
				}
			} catch (error: unknown) {
				return failTurnFromError(error, {
					...failureContext(),
					code: "turn.continue_prepare_failed",
				});
			}
		}

		try {
			const attempt = await promptWithGuards(
				{
					scheduler: input.scheduler,
					turnMaxDurationMs: input.turnMaxDurationMs,
					turnInactivityTimeoutMs: input.turnInactivityTimeoutMs,
					turnAbortGracePeriodMs: input.turnAbortGracePeriodMs,
					operatorAbortSignal: input.operatorAbortSignal,
					guardSuspension,
					emit: input.emit,
				},
				{
					piHandle: input.piHandle,
					turnRecordId: input.turnRecordId,
					turnId: input.turnId,
					runPrompt,
				},
			);
			if (input.toolSession.terminalAcknowledgement.state() === "outcome_accepted") {
				input.toolSession.terminalAcknowledgement.markFailed(
					"Terminal acknowledgement did not complete and was ignored",
				);
			}
			for (const entryId of attempt.result.createdEntryIds) {
				input.toolSession.recordToolResult(input.piHandle.getEntry(entryId)?.message);
			}
			const completionState = input.toolSession.getCompletionState();
			if (completionState.abortReason) throw new Error(completionState.abortReason);
			const acknowledgementFailure = input.toolSession.terminalAcknowledgement.failureReason();
			if (acknowledgementFailure) {
				trace({
					level: "warn",
					code: "turn.terminal_acknowledgement_failed_ignored",
					message: acknowledgementFailure,
					turnRecordId: input.turnRecordId,
					turnId: input.turnId,
				});
			}
			const resolvedOutcome = input.toolSession.resolveOutcome(input.turnDef);
			if (
				shouldAutoContinueAfterPromptReturn({
					resolvedOutcome: resolvedOutcome !== null,
					sawCompaction: attempt.sawCompaction,
					compactionContinueAttempts,
				})
			) {
				requestCompactionContinuation(attempt.result.resultEntryId);
				continue;
			}
			return {
				completionState,
				promptResult: attempt.result,
				resolvedOutcome,
			};
		} catch (error: unknown) {
			const { abortReason } = input.toolSession.getCompletionState();
			if (abortReason)
				return input.reportFailedTurn(
					"llm_error",
					`Turn aborted by LLM: ${abortReason}`,
					input.piHandle.getLeafId(),
				);
			if (
				shouldAutoContinueAfterCompactionError({
					error,
					piHandle: input.piHandle,
					compactionContinueAttempts,
				})
			) {
				requestCompactionContinuation(input.piHandle.getLeafId(), true);
				continue;
			}
			return failTurnFromError(error, {
				...failureContext(),
				code: plan.kind === "continue" ? "turn.continue_failed" : "turn.prompt_failed",
				emitWorkerError: !(
					error instanceof PromptTimeoutError || error instanceof OperatorAbortError
				),
				fallbackErrorClass: "llm_error",
				messagePrefix:
					plan.kind === "continue"
						? `Turn '${input.turnId}' continuation failed`
						: `Turn '${input.turnId}' prompt failed`,
			});
		}
	}
}

/** @internal */
export const MAX_MISSING_TOOL_CALL_RECOVERY_ATTEMPTS = 3;

/** @internal */
export async function runMissingToolRecovery<TOutcome extends string>(input: {
	turnId: string;
	turnRecordId: string;
	piHandle: PiTreeHandle;
	initialAttempt: LogicalPromptAttempt<TOutcome>;
	toolSession: TurnOutcomeToolSession<TOutcome>;
	emit?: WorkerOperationEmitter;
	executeLogicalPromptPlan(
		plan: LogicalTurnPromptPlan,
		options?: { baseState?: ToolCompletionSnapshot<TOutcome> },
	): Promise<LogicalPromptAttempt<TOutcome>>;
}): Promise<{
	finalAttempt: LogicalPromptAttempt<TOutcome>;
	failure?: { recoveryContext: FailedTurnRecoveryContext; description: string };
}> {
	const trace = (payload: WorkerDiagnosticPayload) => input.emit?.({ kind: "trace", payload });
	const reportError = (payload: WorkerDiagnosticPayload) =>
		input.emit?.({ kind: "error", payload });
	let recovery = input.toolSession.resolveMissingToolRecovery(input.initialAttempt.completionState);
	if (!recovery) {
		return { finalAttempt: input.initialAttempt };
	}

	let recoveryContext = input.toolSession.buildRecoveryContext(recovery);
	let description = input.toolSession.describeRecovery(recovery);
	reportError({
		level: "warn",
		code: recovery.rejectedOutcome ? "turn.outcome_rejected" : "turn.required_tool_call_missing",
		message: `Turn '${input.turnId}' did not complete: ${description}`,
		turnRecordId: input.turnRecordId,
		turnId: input.turnId,
		errorClass: "protocol_error",
		details: {
			attemptBudget: MAX_MISSING_TOOL_CALL_RECOVERY_ATTEMPTS,
			missingToolNames: recovery.missingToolNames,
		},
	});

	let finalAttempt = input.initialAttempt;
	let unchangedRejections = 0;
	for (
		let recoveryAttempt = 1;
		recoveryAttempt <= MAX_MISSING_TOOL_CALL_RECOVERY_ATTEMPTS;
		recoveryAttempt += 1
	) {
		trace({
			level: "info",
			code: "turn.required_tool_call_retry_requested",
			message: `Turn '${input.turnId}' is retrying: ${description}`,
			turnRecordId: input.turnRecordId,
			turnId: input.turnId,
			details: {
				recoveryAttempt,
				missingToolNames: recovery.missingToolNames,
			},
		});
		const previousAttempt = finalAttempt;
		finalAttempt = await input.executeLogicalPromptPlan(
			{
				kind: "continue",
				continueUserPrompt: recoveryContext.suggestedContinuePrompt,
				prepareForContinuation: async () =>
					await input.piHandle.branch(previousAttempt.promptResult.resultEntryId),
			},
			{ baseState: previousAttempt.completionState },
		);
		const nextRecovery = input.toolSession.resolveMissingToolRecovery(finalAttempt.completionState);
		if (!nextRecovery) return { finalAttempt };
		unchangedRejections =
			recovery.rejectedOutcome &&
			JSON.stringify(recovery.rejectedOutcome) === JSON.stringify(nextRecovery.rejectedOutcome)
				? unchangedRejections + 1
				: 0;
		recovery = nextRecovery;
		recoveryContext = input.toolSession.buildRecoveryContext(recovery);
		description = input.toolSession.describeRecovery(recovery);
		if (unchangedRejections >= 2) break;
	}

	reportError({
		level: "error",
		code: "turn.required_tool_call_retry_exhausted",
		message: `Turn '${input.turnId}' stopped automatic recovery: ${description}`,
		turnRecordId: input.turnRecordId,
		turnId: input.turnId,
		errorClass: "protocol_error",
		details: {
			missingToolNames: recovery.missingToolNames,
		},
	});
	return {
		finalAttempt,
		failure: { recoveryContext, description },
	};
}
