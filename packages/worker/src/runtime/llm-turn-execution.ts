import {
	createGenericFailedTurnRecoveryContext,
	DEFAULT_CONTINUE_PROMPT,
	type PreparedTurnStart,
	type ProcessTurnRecordPathType,
	type ProcessTurnType,
	type TurnStartContinuation,
	type WorkerErrorClass,
} from "@leitwerk-dev/domain";
import type { LlmTurnDefinition, WorkerProcessContext } from "@leitwerk-dev/process-sdk";
import type { WorkerTurnOutcomePayload } from "@leitwerk-dev/worker-protocol";
import type { WorkerDiagnosticPayload, WorkerOperationEmitter } from "../diagnostics.js";
import {
	ensureIdentifiedCompaction,
	findIdentifiedPrompt,
	validateIdentifiedPrompt,
} from "../identified-pi-entry.js";
import {
	type LogicalTurnPromptPlan,
	MAX_MISSING_TOOL_CALL_RECOVERY_ATTEMPTS,
	executeLogicalPromptPlan as runLogicalPromptPlan,
	runMissingToolRecovery,
} from "../logical-prompt-runner.js";
import type { PiTreeHandle } from "../pi-adapter.js";
import {
	type AppliedTargetedInputMetadata,
	applyPreTurnTargetedInputs,
	type PreTurnTargetedInput,
	validatePreTurnTargetedInputs,
} from "../pre-turn-targeted-inputs.js";
import type { WorkerQuestionRequest } from "../question-tool.js";
import {
	TurnExecutionError,
	type TurnFailureReportOptions,
	toErrorMessage,
	turnErrorFromCause,
} from "../turn-execution-error.js";
import {
	createTurnOutcomeToolSession,
	type ToolCompletionSnapshot,
} from "../turn-outcome-tool-session.js";
import {
	positionHandleForTurn,
	resolveAcceptedTurnTreePlan,
	resolveRootEntryIdFromHandle,
	restoreHandleAfterTurn,
} from "../turn-tree-planning.js";
import type { TurnTerminal } from "../worker-ipc-reporter.js";
import { readProcessProductRefs, readProcessSemanticEntryRefs } from "../worker-payloads.js";
import type { ResultImageToolFactory, WorkerRuntimeScheduler } from "./adapters.js";

export {
	shouldAutoContinueAfterCompactionError,
	shouldAutoContinueAfterPromptReturn,
} from "../logical-prompt-runner.js";

function buildPromptlessTargetedFollowUpGuidance(input: {
	turnId: string;
	activeToolNames: readonly string[];
	promptSuffix: string;
}): string {
	const activeTools = input.activeToolNames.length > 0 ? input.activeToolNames.join(", ") : "none";
	return [
		[
			"Active-turn handoff:",
			`- This queued follow-up is now running turn '${input.turnId}'. The task and tool availability may differ from the prior branch context.`,
			`- Active built-in tools for this turn: ${activeTools}. Use only these built-in tools, plus any custom/outcome tools exposed for this turn.`,
			"- Treat these active-turn instructions and tool availability as authoritative where they conflict with earlier branch instructions.",
		].join("\n"),
		input.promptSuffix.trim(),
	]
		.filter((section) => section !== "")
		.join("\n\n");
}

function appendGuidanceToLastTargetedInput(
	inputs: readonly PreTurnTargetedInput[],
	guidance: string | null,
): readonly PreTurnTargetedInput[] {
	if (!guidance || inputs.length === 0) {
		return inputs;
	}
	return inputs.map((targetedInput, index) =>
		index === inputs.length - 1
			? {
					...targetedInput,
					bodyMarkdown: `${targetedInput.bodyMarkdown.trimEnd()}\n\n${guidance}`,
				}
			: targetedInput,
	);
}

export interface LlmTurnExecutorCallbacks {
	requestQuestions?: (request: WorkerQuestionRequest) => Promise<string[]>;
	onPreTurnTargetedInputApplied?(
		inputId: string,
		sequence: number,
		meta?: AppliedTargetedInputMetadata,
	): void;
	emit?: WorkerOperationEmitter;
	integrationTools?: readonly import("@leitwerk-dev/process-sdk").PiCustomTool[];
	callIntegrationTool: (name: string, args: Record<string, unknown>) => Promise<unknown>;
	reportProgress: import("@leitwerk-dev/process-sdk").LlmTurnPreparationContext["reportProgress"];
}

export async function executeLlmTurn<TOutcome extends string>(input: {
	ctx: WorkerProcessContext;
	prepared?: unknown;
	piHandle: PiTreeHandle;
	turnDef: LlmTurnDefinition<TOutcome, unknown, unknown>;
	turnId: string;
	turnRecordId: string;
	turnStartRecordId: string;
	replacement: boolean;
	continuation: TurnStartContinuation | null;
	preparedTurnStart: PreparedTurnStart;
	preTurnTargetedInputs?: readonly PreTurnTargetedInput[];
	scheduler: WorkerRuntimeScheduler;
	resultImageTools: ResultImageToolFactory;
	turnMaxDurationMs?: number;
	turnInactivityTimeoutMs?: number;
	turnAbortGracePeriodMs?: number;
	operatorAbortSignal?: AbortSignal;
	callbacks: LlmTurnExecutorCallbacks;
}): Promise<TurnTerminal> {
	const { turnId, turnRecordId, turnStartRecordId: startRecordId } = input;
	const trace = (payload: WorkerDiagnosticPayload) =>
		input.callbacks.emit?.({ kind: "trace", payload });
	const reportError = (payload: WorkerDiagnosticPayload) =>
		input.callbacks.emit?.({ kind: "error", payload });
	const activePiHandle = input.piHandle;
	const turnType: ProcessTurnType = "llm";
	const rootEntryId = resolveRootEntryIdFromHandle(activePiHandle);
	const pathType: ProcessTurnRecordPathType = input.turnDef.branchType;
	const preTurnTargetedInputs = input.preTurnTargetedInputs ?? [];
	const { continuation } = input;
	const currentLeafIdBeforePlan = activePiHandle.getLeafId();
	const promptIdentity = {
		kind: "turn_prompt",
		startRecordId,
		purpose: continuation ? "continue" : "kickoff",
	} as const;
	const compaction = { kind: "turn_compaction", startRecordId } as const;
	const targetedFollowUp =
		!continuation &&
		preTurnTargetedInputs.length > 0 &&
		preTurnTargetedInputs.every((item) => item.source === "action_prompt");
	const retainedPrompt = findIdentifiedPrompt(
		activePiHandle,
		targetedFollowUp
			? {
					kind: "process_input",
					processInputId: preTurnTargetedInputs[preTurnTargetedInputs.length - 1].inputId,
				}
			: promptIdentity,
	);
	const hasActiveTurnResume = retainedPrompt !== null;
	const acknowledgedBatch = preTurnTargetedInputs.some((item) => item.acknowledged);
	const semanticEntryRefs = readProcessSemanticEntryRefs(input.ctx.state);
	const treePlan = resolveAcceptedTurnTreePlan({
		preparedStart: input.preparedTurnStart,
		turnDef: input.turnDef,
		piHandle: activePiHandle,
		replacement: input.replacement,
		hasActiveTurnResume,
		continuation,
		semanticEntryRefs,
		currentLeafIdBeforePlan,
	});
	const validateOutcome = input.turnDef.validateOutcome?.bind(input.turnDef);
	const toolSession = createTurnOutcomeToolSession({
		turnId,
		turnRecordId,
		turnDef: input.turnDef,
		questionsEnabled: input.turnDef.resolveAskQuestions?.({
			...input.ctx,
			prepared: input.prepared,
		}),
		validateOutcome: validateOutcome
			? async (outcome) =>
					validateOutcome(
						{
							...input.ctx,
							prepared: input.prepared,
							callIntegrationTool: input.callbacks.callIntegrationTool,
							reportProgress: input.callbacks.reportProgress,
						},
						outcome,
					)
			: undefined,
		requestQuestions: input.callbacks.requestQuestions,
		integrationTools: input.callbacks.integrationTools,
		resultImageTool: input.resultImageTools.create({
			workspaceRoot: input.ctx.workspaceRoot,
			instanceId: input.ctx.process.id,
			turnRecordId,
		}),
	});
	const promptlessTargetedFollowUpGuidance = targetedFollowUp
		? buildPromptlessTargetedFollowUpGuidance({
				turnId,
				activeToolNames: toolSession.activeTools,
				promptSuffix: toolSession.addPromptSuffix(""),
			})
		: null;
	const preTurnTargetedInputsToApply = appendGuidanceToLastTargetedInput(
		preTurnTargetedInputs,
		promptlessTargetedFollowUpGuidance,
	);
	const failWithWorkerError = (
		code: string,
		errorClass: WorkerErrorClass,
		message: string,
		resultPiEntryId: string | null,
		options: TurnFailureReportOptions = {},
	): TurnExecutionError => {
		reportError({
			level: "error",
			code,
			message,
			turnRecordId,
			turnId,
			errorClass,
		});
		return new TurnExecutionError(turnId, errorClass, message, resultPiEntryId, options);
	};

	const failFromCaughtError = (
		code: string,
		error: unknown,
		currentLeafId: string | null,
		messagePrefix: string,
	): TurnExecutionError =>
		turnErrorFromCause(error, {
			turnId,
			turnRecordId,
			currentLeafId,
			code,
			emit: input.callbacks.emit,
			messagePrefix,
		});

	const correlation = {
		turnRecordId,
		turnId,
		turnType,
		pathType,
		forkPiEntryId: treePlan.forkPiEntryId,
	};
	const runOnBranch = async (): Promise<WorkerTurnOutcomePayload> => {
		if (acknowledgedBatch && (!input.replacement || !hasActiveTurnResume))
			throw failWithWorkerError(
				"turn.targeted_input_missing",
				"infrastructure",
				`Turn '${turnId}' is missing the retained prompt for an acknowledged targeted input`,
				null,
				{ restorePrimaryLeaf: false, recoveryContext: null },
			);
		let promptText: string | null = null;
		if (!continuation && !targetedFollowUp) {
			try {
				promptText = await input.turnDef.prompt({ ...input.ctx, prepared: input.prepared });
			} catch (error: unknown) {
				throw failWithWorkerError(
					"turn.prompt_preparation_failed",
					"infrastructure",
					`Turn '${turnId}' prompt preparation failed: ${toErrorMessage(error)}`,
					null,
					{ restorePrimaryLeaf: false },
				);
			}
		}

		const prePositionLeafId = activePiHandle.getLeafId();
		try {
			await positionHandleForTurn(activePiHandle, treePlan);
		} catch (error: unknown) {
			throw failFromCaughtError(
				"turn.position_failed",
				error,
				prePositionLeafId,
				`Turn '${turnId}' failed to position the instance tree`,
			);
		}
		let promptParentId = input.preparedTurnStart.forkPiEntryId;
		let allowDescendantParent =
			!continuation &&
			(preTurnTargetedInputs.length === 0 ||
				input.preparedTurnStart.startTarget.kind === "current_leaf");
		if (!continuation && input.turnDef.context === "compacted") {
			try {
				const expectedParentId = hasActiveTurnResume
					? input.preparedTurnStart.forkPiEntryId
					: activePiHandle.getLeafId();
				promptParentId = await ensureIdentifiedCompaction({
					piHandle: activePiHandle,
					identity: compaction,
					expectedParentId,
					allowDescendantParent:
						hasActiveTurnResume && input.preparedTurnStart.startTarget.kind === "current_leaf",
					requireOnCurrentBranch: hasActiveTurnResume,
					requireExisting: hasActiveTurnResume,
					reuseWithoutBranching: hasActiveTurnResume,
				});
				allowDescendantParent = preTurnTargetedInputs.length === 0;
				trace({
					level: "info",
					code: "turn.context_compacted",
					message: `Turn '${turnId}' compacted the selected Pi context before prompting`,
					turnRecordId,
					turnId,
					details: { resultPiEntryId: activePiHandle.getLeafId() },
				});
			} catch (error: unknown) {
				throw failFromCaughtError(
					"turn.context_compaction_failed",
					error,
					activePiHandle.getLeafId(),
					`Turn '${turnId}' failed to compact the selected Pi context`,
				);
			}
		}
		if (preTurnTargetedInputs.length > 0) {
			const productRefs = readProcessProductRefs(input.ctx.state);
			// Acknowledgement can advance the semantic or product ref. The accepted
			// fork and exact retained prompts now prove the original input targets.
			const targetValidationError =
				!acknowledgedBatch &&
				validatePreTurnTargetedInputs({
					turnId,
					inputs: preTurnTargetedInputs,
					startTarget: input.preparedTurnStart.startTarget,
					semanticEntryRefs,
					productRefs,
					currentLeafId: hasActiveTurnResume
						? input.preparedTurnStart.forkPiEntryId
						: prePositionLeafId,
					rootEntryId,
					entryExists: (entryId) => activePiHandle.getEntry(entryId) !== undefined,
				});
			if (targetValidationError) {
				throw new TurnExecutionError(
					turnId,
					"infrastructure",
					targetValidationError,
					activePiHandle.getLeafId(),
				);
			}
			try {
				promptParentId = await applyPreTurnTargetedInputs({
					piHandle: activePiHandle,
					inputs: preTurnTargetedInputsToApply,
					pathType,
					recovery: hasActiveTurnResume
						? { parentId: promptParentId, allowDescendantParent }
						: undefined,
					onApplied: input.callbacks.onPreTurnTargetedInputApplied,
				});
				allowDescendantParent = false;
			} catch (error: unknown) {
				if (acknowledgedBatch)
					throw failWithWorkerError(
						"turn.targeted_input_mismatch",
						"infrastructure",
						`Turn '${turnId}' cannot verify the acknowledged input batch: ${toErrorMessage(error)}`,
						null,
						{ restorePrimaryLeaf: false, recoveryContext: null },
					);
				throw failFromCaughtError(
					"turn.targeted_input_apply_failed",
					error,
					activePiHandle.getLeafId(),
					`Turn '${turnId}' failed to apply a queued targeted input`,
				);
			}
		}
		let initialPromptPlan: LogicalTurnPromptPlan;
		const content = continuation?.continuePrompt ?? toolSession.addPromptSuffix(promptText ?? "");
		if (hasActiveTurnResume) {
			if (!targetedFollowUp)
				validateIdentifiedPrompt({
					piHandle: activePiHandle,
					identity: promptIdentity,
					content,
					expectedParentId: promptParentId,
					allowDescendantParent,
					requireOnCurrentBranch: true,
				});
			// Pi requires a user message after an assistant reply. Reuse an existing
			// prompt, tool result or user input as-is without rewinding the branch.
			const leaf = currentLeafIdBeforePlan && activePiHandle.getEntry(currentLeafIdBeforePlan);
			initialPromptPlan = {
				continueUserPrompt:
					leaf && leaf.message?.role === "assistant" ? DEFAULT_CONTINUE_PROMPT : null,
			};
		} else if (targetedFollowUp) {
			initialPromptPlan = { continueUserPrompt: null };
		} else {
			initialPromptPlan = { continueUserPrompt: content, identifiedPrompt: promptIdentity };
		}

		const executeLogicalPromptPlan = (
			plan: LogicalTurnPromptPlan,
			options: { baseState?: ToolCompletionSnapshot<TOutcome> } = {},
		) =>
			runLogicalPromptPlan({
				plan,
				baseState: options.baseState,
				turnId,
				turnRecordId,
				piHandle: activePiHandle,
				turnDef: input.turnDef,
				toolSession,
				scheduler: input.scheduler,
				turnMaxDurationMs: input.turnMaxDurationMs,
				turnInactivityTimeoutMs: input.turnInactivityTimeoutMs,
				turnAbortGracePeriodMs: input.turnAbortGracePeriodMs,
				operatorAbortSignal: input.operatorAbortSignal,
				emit: input.callbacks.emit,
			});

		const initialAttempt = await executeLogicalPromptPlan(initialPromptPlan);
		const recoveryResult = await runMissingToolRecovery({
			turnId,
			turnRecordId,
			piHandle: activePiHandle,
			initialAttempt,
			toolSession,
			emit: input.callbacks.emit,
			executeLogicalPromptPlan,
		});
		const finalCompletionState = recoveryResult.finalAttempt.completionState;
		const finalPromptResult = recoveryResult.finalAttempt.promptResult;
		const finalResolvedOutcome = recoveryResult.finalAttempt.resolvedOutcome;
		if (recoveryResult.failure) {
			const { recoveryContext, description } = recoveryResult.failure;
			throw new TurnExecutionError(
				turnId,
				"protocol_error",
				`Turn '${turnId}' did not complete within the recovery budget of ${MAX_MISSING_TOOL_CALL_RECOVERY_ATTEMPTS} attempts: ${description}`,
				finalPromptResult.resultEntryId,
				{
					recoveryContext,
					restorePrimaryLeaf: recoveryContext.failureCode !== "missing_markdown_result",
				},
			);
		}
		if (finalResolvedOutcome === null) {
			throw failWithWorkerError(
				"turn.outcome_missing",
				"protocol_error",
				toolSession.usesOutcomeTools
					? `Turn '${turnId}' completed without calling an outcome tool`
					: `Turn '${turnId}' completed without a turnEnd`,
				finalPromptResult.resultEntryId,
			);
		}

		const finalizedTurnResultMarkdown = toolSession.finalizeMarkdown(
			finalCompletionState,
			finalPromptResult.assistantMarkdown,
		);
		if (finalizedTurnResultMarkdown.errorMessage) {
			throw failWithWorkerError(
				"turn.result_markdown_missing",
				"protocol_error",
				`Turn '${turnId}' completed without publishing a valid markdown result: ${finalizedTurnResultMarkdown.errorMessage}`,
				finalPromptResult.resultEntryId,
				{ restorePrimaryLeaf: false },
			);
		}

		return {
			...correlation,
			outcome: finalResolvedOutcome.outcome,
			params: finalResolvedOutcome.params,
			resultPiEntryId: finalPromptResult.resultEntryId,
			turnResultMarkdown: finalizedTurnResultMarkdown.markdown,
			resultSummary: finalCompletionState.markdownState.resultSummary,
		};
	};

	let result: WorkerTurnOutcomePayload | TurnExecutionError;
	try {
		result = await runOnBranch();
	} catch (error) {
		if (!(error instanceof TurnExecutionError)) throw error;
		result = error;
	}

	// Restore once for either outcome. A failed restore after a failed turn
	// invalidates its recovery context, but keep the original error for diagnosis.
	if (!(result instanceof TurnExecutionError) || result.options.restorePrimaryLeaf !== false) {
		try {
			await restoreHandleAfterTurn(activePiHandle, treePlan);
		} catch (error) {
			const code = "turn.primary_leaf_restore_failed";
			if (result instanceof TurnExecutionError) {
				const cause = toErrorMessage(error);
				reportError({
					level: "error",
					code,
					message: `Failed to restore the primary path leaf after turn '${turnId}': ${cause}`,
					turnRecordId,
					turnId,
					errorClass: "infrastructure",
				});
				result = new TurnExecutionError(
					turnId,
					"infrastructure",
					`${result.message}. Failed to restore the primary path leaf: ${cause}`,
					result.resultPiEntryId,
					{ recoveryContext: null },
				);
			} else {
				result = failFromCaughtError(
					code,
					error,
					result.resultPiEntryId ?? null,
					`Turn '${turnId}' completed but failed to restore the primary path leaf`,
				);
			}
		}
	}
	if (!(result instanceof TurnExecutionError)) {
		return {
			kind: "protocol",
			type: "worker.turn_outcome",
			payload: { ...result, rootEntryId: resolveRootEntryIdFromHandle(activePiHandle) },
		};
	}
	const { resultPiEntryId, options } = result;
	const recoveryContext =
		options.recoveryContext === undefined
			? createGenericFailedTurnRecoveryContext()
			: options.recoveryContext;
	return {
		kind: "protocol",
		type: "worker.turn_failed",
		payload: {
			...correlation,
			resultPiEntryId,
			errorClass: result.errorClass,
			errorSummary: result.message,
			...(options.failureCode ? { failureCode: options.failureCode } : {}),
			...(options.failureDetails ? { failureDetails: options.failureDetails } : {}),
			...(recoveryContext ? { recoveryContext } : {}),
		},
	};
}
