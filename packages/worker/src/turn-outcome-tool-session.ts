import {
	asUnknownRecord,
	type FailedTurnRecoveryContext,
	isUnknownRecord,
} from "@leitwerk-dev/domain";
import type {
	LlmTurnDefinition,
	OutcomeToolSpec,
	PiCustomTool,
	PiTerminalAcknowledgementControl,
} from "@leitwerk-dev/process-sdk";
import {
	compileOutcomeParameters,
	outcomeCallParameters,
	stripNullOptionalOutcomeParameters,
	validateOutcomeParameters,
} from "@leitwerk-dev/process-sdk";
import { resolveTurnActiveToolNames } from "@leitwerk-dev/process-sdk/pi-config";
import {
	ASK_QUESTIONS_PROMPT_GUIDANCE,
	createAskQuestionsTool,
	type WorkerQuestionRequest,
} from "./question-tool.js";
import {
	buildMissingTurnToolCallRecoveryPrompt,
	buildTurnResultMarkdownPromptSuffix,
	buildTurnToolCallPromptSuffix,
	createMarkdownResultTool,
	createTurnResultMarkdownState,
	describeMissingTurnToolCallRecovery,
	finalizeTurnResultMarkdown,
	type MissingTurnToolCallRecovery,
	maybeCaptureTurnResultMarkdownFromToolCall,
	publishTurnResultMarkdownValue,
	resolveMissingTurnToolCallRecovery,
	type TurnResultMarkdownState,
} from "./turn-result-markdown.js";

// Keep recovery metadata out of the model-facing tool response.
const validated = new WeakMap<object, unknown>();
/** @internal */
export function persistentToolDetails(result: unknown) {
	return result && typeof result === "object" && validated.has(result)
		? { ...result, leitwerkOutcome: validated.get(result) }
		: result;
}

export type TurnOutcomeSelection<TOutcome extends string> = {
	outcome: TOutcome;
	params: Record<string, unknown>;
};

export const TERMINAL_ACKNOWLEDGEMENT_TIMEOUT_MS = 30_000;

export type TerminalAcknowledgementState =
	| { kind: "open" }
	| { kind: "outcome_accepted" }
	| { kind: "acknowledgement_succeeded" }
	| { kind: "acknowledgement_failed_ignored"; reason: string };

export type ToolCompletionSnapshot<TOutcome extends string> = {
	selectedOutcome: TurnOutcomeSelection<TOutcome> | null;
	markdownState: TurnResultMarkdownState;
	abortReason?: string;
	rejectedOutcome?: MissingTurnToolCallRecovery["rejectedOutcome"];
};

export interface TurnOutcomeToolSession<TOutcome extends string> {
	readonly usesOutcomeTools: boolean;
	readonly tools: PiCustomTool[];
	readonly activeTools: readonly string[];
	addPromptSuffix(promptText: string): string;
	reset(baseState?: ToolCompletionSnapshot<TOutcome>): void;
	getCompletionState(): ToolCompletionSnapshot<TOutcome>;
	recordToolResult(message: unknown): boolean;
	readonly terminalAcknowledgement: Pick<
		PiTerminalAcknowledgementControl,
		"state" | "markSucceeded" | "markFailed"
	> & { failureReason(): string | null };
	shouldBlockToolCall(toolName: string): string | null;
	resolveOutcome(
		turnDef: LlmTurnDefinition<TOutcome, unknown, unknown>,
	): TurnOutcomeSelection<TOutcome> | null;
	resolveMissingToolRecovery(
		completionState: ToolCompletionSnapshot<TOutcome>,
	): MissingTurnToolCallRecovery | null;
	buildRecoveryContext(
		recovery: MissingTurnToolCallRecovery,
		options?: { repeatedRejection?: boolean },
	): FailedTurnRecoveryContext;
	describeRecovery(recovery: MissingTurnToolCallRecovery): string;
	finalizeMarkdown(
		completionState: ToolCompletionSnapshot<TOutcome>,
		assistantMarkdown?: string | null,
	): ReturnType<typeof finalizeTurnResultMarkdown>;
}

function cloneSelectedOutcome<TOutcome extends string>(
	value: TurnOutcomeSelection<TOutcome> | null,
): TurnOutcomeSelection<TOutcome> | null {
	return value ? { outcome: value.outcome, params: { ...value.params } } : null;
}

function cloneTurnResultMarkdownState(state: TurnResultMarkdownState): TurnResultMarkdownState {
	return {
		markdown: state.markdown,
		...(state.resultSummary ? { resultSummary: state.resultSummary } : {}),
		publicationCount: state.publicationCount,
	};
}

export function createTurnOutcomeToolSession<TOutcome extends string>(input: {
	turnId: string;
	turnRecordId?: string;
	turnDef: LlmTurnDefinition<TOutcome, unknown, unknown>;
	questionsEnabled?: boolean;
	recoveryEvidence?: (
		selection: TurnOutcomeSelection<TOutcome>,
		state: TurnResultMarkdownState,
		toolCallId: string | undefined,
	) => unknown;
	validateOutcome?: (outcome: TurnOutcomeSelection<TOutcome>) => Promise<readonly string[]>;
	resultImageTool?: PiCustomTool | null;
	requestQuestions?: (request: WorkerQuestionRequest) => Promise<string[]>;
	integrationTools?: readonly PiCustomTool[];
}): TurnOutcomeToolSession<TOutcome> {
	let selectedOutcome: TurnOutcomeSelection<TOutcome> | null = null;
	let abortReason: string | undefined;
	let rejectedOutcome: MissingTurnToolCallRecovery["rejectedOutcome"];
	let terminalAcknowledgement: TerminalAcknowledgementState = { kind: "open" };
	const turnResultMarkdownStateRef = { current: createTurnResultMarkdownState() };
	const outcomeToolEntries = Object.entries(input.turnDef.outcomes ?? {}) as [
		string,
		OutcomeToolSpec,
	][];
	const outcomeToolNames = outcomeToolEntries.map(([outcome]) => outcome);
	if (
		outcomeToolNames.includes("abort_turn") ||
		input.integrationTools?.some((tool) => tool.name === "abort_turn")
	)
		throw new Error("Tool name 'abort_turn' is reserved for turn failure");
	const usesOutcomeTools = outcomeToolEntries.length > 0;
	const requiresMarkdownResultToolCall =
		input.turnDef.turnResultMarkdown?.mode === "tool_call" &&
		input.turnDef.turnResultMarkdown.toolName === "markdown_result" &&
		input.turnDef.turnResultMarkdown.required === true;
	const hasResultImageTool = Boolean(
		input.turnDef.turnResultMarkdown &&
			input.turnDef.turnResultMarkdown.mode !== "none" &&
			input.resultImageTool,
	);
	const outcomeToolMarkdownParameterName =
		input.turnDef.turnResultMarkdown?.mode === "outcome_tool_argument"
			? input.turnDef.turnResultMarkdown.parameterName
			: undefined;
	const outcomeActions = outcomeToolEntries.map(([outcome, spec]) => {
		const markdownParameterName =
			spec.turnResultMarkdownParameter ?? outcomeToolMarkdownParameterName;
		const injectsGlobalMarkdownParameter =
			Boolean(outcomeToolMarkdownParameterName) && !spec.turnResultMarkdownParameter;
		const parameters = outcomeCallParameters(spec, outcomeToolMarkdownParameterName);
		return {
			name: outcome,
			description: spec.description,
			strictSchema: spec.strictSchema,
			parameters: compileOutcomeParameters(parameters, spec.strictSchema) as Record<
				string,
				unknown
			>,
			executionMode: "sequential" as const,
			execute: async (
				args: Record<string, unknown>,
				context?: Parameters<PiCustomTool["execute"]>[1],
			) => {
				if (abortReason) return { ok: false, status: "aborted", reason: abortReason };
				const result = { status: "ok", outcome };
				const acceptsOutcome = selectedOutcome === null;
				if (acceptsOutcome) {
					const structuralErrors = validateOutcomeParameters(parameters, args).map(
						(issue) => issue.message,
					);
					if (structuralErrors.length) {
						rejectedOutcome = { outcome, errors: structuralErrors };
						return { ok: false, status: "invalid", errors: structuralErrors };
					}
					const normalizedArgs = stripNullOptionalOutcomeParameters(parameters, args);
					if (input.validateOutcome) {
						let errors: readonly string[];
						try {
							errors = await input.validateOutcome({
								outcome: outcome as TOutcome,
								params: normalizedArgs,
							});
						} catch (error) {
							errors = [
								error instanceof Error
									? error.message
									: "Outcome validation failed. Correct the submission and try again.",
							];
						}
						if (errors.length) {
							rejectedOutcome = { outcome, errors: [...errors] };
							return { ok: false, status: "invalid", errors };
						}
					}
					let outcomeParams = normalizedArgs;
					if (
						spec.resultSummaryParameter &&
						typeof normalizedArgs[spec.resultSummaryParameter] === "string"
					)
						turnResultMarkdownStateRef.current.resultSummary = String(
							normalizedArgs[spec.resultSummaryParameter],
						).trim();
					if (markdownParameterName) {
						const published = publishTurnResultMarkdownValue(
							turnResultMarkdownStateRef.current,
							normalizedArgs[markdownParameterName],
							spec.resultSummaryParameter
								? normalizedArgs[spec.resultSummaryParameter]
								: injectsGlobalMarkdownParameter
									? normalizedArgs.resultSummary
									: undefined,
						);
						if (!published.response.ok) {
							rejectedOutcome = { outcome, errors: [published.response.message] };
							return published.response;
						}
						turnResultMarkdownStateRef.current = published.state;
						if (injectsGlobalMarkdownParameter) {
							outcomeParams = { ...normalizedArgs };
							delete outcomeParams[markdownParameterName];
							delete outcomeParams.resultSummary;
						}
					}
					selectedOutcome = { outcome: outcome as TOutcome, params: outcomeParams };
					rejectedOutcome = undefined;
				}
				maybeCaptureTurnResultMarkdownFromToolCall({
					behavior: input.turnDef.turnResultMarkdown,
					stateRef: turnResultMarkdownStateRef,
					toolName: outcome,
					args,
					result,
				});
				if (acceptsOutcome) {
					if (selectedOutcome && input.recoveryEvidence)
						validated.set(
							result,
							input.recoveryEvidence(
								selectedOutcome,
								turnResultMarkdownStateRef.current,
								context?.toolCallId,
							),
						);
					terminalAcknowledgement = { kind: "outcome_accepted" };
				}
				return result;
			},
		};
	});
	const questionTool =
		input.turnDef.askQuestions &&
		input.questionsEnabled !== false &&
		input.turnRecordId &&
		input.requestQuestions
			? createAskQuestionsTool({
					turnRecordId: input.turnRecordId,
					request: input.requestQuestions,
				})
			: null;
	const tools = [
		...(hasResultImageTool && input.resultImageTool ? [input.resultImageTool] : []),
		...(input.turnDef.turnResultMarkdown?.mode === "tool_call" &&
		input.turnDef.turnResultMarkdown.toolName === "markdown_result"
			? [createMarkdownResultTool(turnResultMarkdownStateRef)]
			: []),
		...outcomeActions,
		{
			name: "abort_turn",
			description:
				"Stop this turn as an error when the requested work cannot be completed. Explain the blocker in reason. Preserves the workspace for recovery and does not advance the process.",
			parameters: {
				type: "object",
				properties: { reason: { type: "string", minLength: 1 } },
				required: ["reason"],
				additionalProperties: false,
			},
			executionMode: "sequential" as const,
			execute: async (args: Record<string, unknown>) => {
				if (selectedOutcome)
					return { ok: false, message: "An outcome has already been accepted for this turn." };
				const reason = typeof args.reason === "string" ? args.reason.trim() : "";
				if (!reason) return { ok: false, message: "A non-empty abort reason is required." };
				abortReason ??= reason;
				rejectedOutcome = undefined;
				return { status: "aborted", reason: abortReason };
			},
		},
		...(questionTool ? [questionTool] : []),
		...(input.integrationTools ?? []).filter((tool) => tool.modelVisible !== false),
	];
	const activeTools = resolveTurnActiveToolNames({
		turnId: input.turnId,
		turnDef: input.turnDef as LlmTurnDefinition<string, unknown, unknown>,
	});

	const terminalAcknowledgementControl = {
		state: () => terminalAcknowledgement.kind,
		markSucceeded() {
			if (terminalAcknowledgement.kind === "outcome_accepted") {
				terminalAcknowledgement = { kind: "acknowledgement_succeeded" };
			}
		},
		markFailed(reason: string) {
			if (terminalAcknowledgement.kind === "outcome_accepted") {
				terminalAcknowledgement = { kind: "acknowledgement_failed_ignored", reason };
			}
		},
		failureReason: () =>
			terminalAcknowledgement.kind === "acknowledgement_failed_ignored"
				? terminalAcknowledgement.reason
				: null,
	} satisfies TurnOutcomeToolSession<TOutcome>["terminalAcknowledgement"];

	return {
		usesOutcomeTools,
		tools,
		activeTools,
		terminalAcknowledgement: terminalAcknowledgementControl,
		addPromptSuffix(promptText) {
			let next = promptText;
			if (questionTool) next += ASK_QUESTIONS_PROMPT_GUIDANCE;
			next += buildTurnToolCallPromptSuffix({
				outcomeToolNames,
				requiresMarkdownResultToolCall,
				outcomeToolMarkdownParameterName,
			});
			next += buildTurnResultMarkdownPromptSuffix(input.turnDef.turnResultMarkdown, {
				usesOutcomeTools,
				hasResultImageTool,
			});
			next +=
				"\n\nIf the requested work cannot be completed, call abort_turn with a concrete reason instead of a success outcome. This stops the current turn in error without advancing the process. Aborting requires no result Markdown or completion tool call.";
			return next;
		},
		reset(baseState) {
			selectedOutcome = cloneSelectedOutcome(baseState?.selectedOutcome ?? null);
			abortReason = baseState?.abortReason;
			rejectedOutcome = baseState?.rejectedOutcome
				? structuredClone(baseState.rejectedOutcome)
				: undefined;
			terminalAcknowledgement =
				selectedOutcome === null ? { kind: "open" } : { kind: "acknowledgement_succeeded" };
			turnResultMarkdownStateRef.current = cloneTurnResultMarkdownState(
				baseState?.markdownState ?? createTurnResultMarkdownState(),
			);
		},
		getCompletionState() {
			return {
				selectedOutcome: cloneSelectedOutcome(selectedOutcome),
				markdownState: cloneTurnResultMarkdownState(turnResultMarkdownStateRef.current),
				...(abortReason ? { abortReason } : {}),
				...(rejectedOutcome ? { rejectedOutcome: structuredClone(rejectedOutcome) } : {}),
			};
		},
		recordToolResult(value) {
			if (abortReason) return true;
			// Pi can reject JSON-schema arguments before the tool's execute callback runs.
			const message = asUnknownRecord(value);
			if (selectedOutcome || !message) return false;
			if (
				message.role !== "toolResult" ||
				typeof message.toolName !== "string" ||
				!outcomeToolNames.includes(message.toolName)
			)
				return false;
			const details = isUnknownRecord(message.details) ? message.details : {};
			if (message.isError !== true && details.ok !== false) return false;
			const errors = Array.isArray(details.errors)
				? details.errors.filter((error): error is string => typeof error === "string")
				: Array.isArray(message.content)
					? message.content.flatMap((block) =>
							isUnknownRecord(block) && block.type === "text" && typeof block.text === "string"
								? [block.text]
								: [],
						)
					: [];
			rejectedOutcome = {
				outcome: message.toolName,
				errors: errors.length
					? errors
					: ["Tool rejected the submission; correct its arguments using the tool schema."],
			};
			return true;
		},
		shouldBlockToolCall(toolName) {
			if (abortReason) return `Tool '${toolName}' was skipped because this turn was aborted.`;
			if (selectedOutcome === null) {
				return null;
			}
			if (
				requiresMarkdownResultToolCall &&
				turnResultMarkdownStateRef.current.publicationCount === 0 &&
				toolName === "markdown_result"
			) {
				return null;
			}
			return `Tool '${toolName}' was skipped because an outcome has already been accepted for this turn.`;
		},
		resolveOutcome(turnDef) {
			if (abortReason) return null;
			if (usesOutcomeTools) {
				return selectedOutcome;
			}
			return turnDef.turnEnd
				? {
						outcome: turnDef.turnEnd.outcome,
						params: turnDef.turnEnd.params ?? {},
					}
				: null;
		},
		resolveMissingToolRecovery(completionState) {
			if (completionState.abortReason) return null;
			return resolveMissingTurnToolCallRecovery({
				selectedOutcome: completionState.selectedOutcome,
				outcomeToolNames,
				turnResultMarkdownBehavior: input.turnDef.turnResultMarkdown,
				turnResultMarkdownState: completionState.markdownState,
				rejectedOutcome: completionState.rejectedOutcome,
			});
		},
		buildRecoveryContext(recovery, options) {
			return {
				strategy: "continue",
				suggestedContinuePrompt: buildMissingTurnToolCallRecoveryPrompt(recovery, options),
				failureCode: recovery.failureCode,
				...(!recovery.rejectedOutcome && recovery.missingToolNames.length > 0
					? { missingToolNames: recovery.missingToolNames }
					: {}),
			};
		},
		describeRecovery: describeMissingTurnToolCallRecovery,
		finalizeMarkdown(completionState, assistantMarkdown) {
			return finalizeTurnResultMarkdown({
				behavior: input.turnDef.turnResultMarkdown,
				state: completionState.markdownState,
				assistantMarkdown,
			});
		},
	};
}
