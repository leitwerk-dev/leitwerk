import type {
	TurnAcceptanceState as DomainTurnAcceptanceState,
	ProcessTurnRecordPathType,
	ProcessTurnTerminalLifecycleStatus,
	TurnId,
} from "@leitwerk-dev/domain";
import type { UsageCostSnapshot, UsageTokenCounts } from "@leitwerk-dev/protocol";

/** @internal */
export interface TurnOptions {
	reset?: boolean;
}

/** @internal */
export interface TurnResult<T extends string = string> {
	outcome: T;
	params: Record<string, unknown>;
}

/** @public */
export const PI_BUILT_IN_TOOL_NAMES = [
	"read",
	"bash",
	"edit",
	"write",
	"grep",
	"find",
	"ls",
	"codemode",
] as const;
/** @public */
export type PiBuiltInToolName = (typeof PI_BUILT_IN_TOOL_NAMES)[number];

/** Tool names owned by the worker runtime rather than an integration extension. @internal */
export const FRAMEWORK_LLM_TOOL_NAMES = [
	"abort_turn",
	"ask_questions",
	"markdown_result",
	"upload_result_images",
] as const;

/** Names integration tools cannot use because Pi or the worker runtime owns them. @internal */
export const RESERVED_INTEGRATION_TOOL_NAMES = [
	...PI_BUILT_IN_TOOL_NAMES,
	...FRAMEWORK_LLM_TOOL_NAMES,
] as const;

/** @public */
export interface ProcessPiConfig {
	/**
	 * System prompt template. Rendered with Mustache against runtime context.
	 * Use {{variableName}} for escaped values and {{{variableName}}} for raw values.
	 * When omitted, Pi's default system prompt is used.
	 */
	/** @internal */
	systemPromptTemplate?: string;
	/**
	 * Additional text appended after the base system prompt/resources. Rendered
	 * with Mustache against runtime context.
	 */
	/** @public */
	appendSystemPromptTemplate?: string;
	/**
	 * Code-defined Pi session working directory template. Rendered with Mustache
	 * against runtime context. When omitted, the process workspace root is used.
	 */
	/** @public */
	sessionCwdTemplate?: string;
}

/** @internal */
export interface ResolvedProcessPiConfig {
	systemPrompt?: string;
	appendSystemPrompt?: string;
	sessionCwd?: string;
	availableToolNames: string[];
}

/** @public */
export type OutcomeToolParameterType = "string" | "number" | "array" | "boolean" | "object";

/** JSON-schema-compatible value declaration nested below an outcome parameter. @public */
export interface OutcomeToolArrayItemSpec {
	type?: OutcomeToolParameterType | "null";
	/** Alternatives; declare either type or a nonempty anyOf. @public */
	anyOf?: readonly OutcomeToolArrayItemSpec[];
	description?: string;
	minItems?: number;
	items?: OutcomeToolArrayItemSpec;
	properties?: Record<string, OutcomeToolArrayItemSpec>;
	required?: readonly string[];
	additionalProperties?: boolean;
	enum?: readonly string[];
	minLength?: number;
	minimum?: number;
}

/** @public */
export interface OutcomeToolParameterSpec {
	type?: OutcomeToolParameterType;
	/** Alternatives for this parameter. @public */
	anyOf?: readonly OutcomeToolArrayItemSpec[];
	minLength?: number;
	description: string;
	required?: boolean;
	requiredErrorCode?: string;
	invalidErrorCode?: string;
	minItems?: number;
	minItemsErrorCode?: string;
	minimum?: number;
	minimumErrorCode?: string;
	items?: OutcomeToolArrayItemSpec;
	enum?: readonly string[];
	/** Properties of an object parameter. @public */
	properties?: Record<string, OutcomeToolArrayItemSpec>;
	/** Required keys inside an object; `required` marks the parameter itself. @public */
	requiredProperties?: readonly string[];
	/** Whether an object accepts undeclared keys. @public */
	additionalProperties?: boolean;
}

/** Static schema and Markdown contract for one outcome. @public */
export interface OutcomeToolSpec {
	/** Opt in to provider enforcement of the complete schema. */
	strictSchema?: boolean;
	description: string;
	parameters: Record<string, OutcomeToolParameterSpec>;
	/** Product published from this outcome's turn-result markdown, when selected. */
	publishedProduct?: string;
	/** Outcome parameter whose markdown value is captured as the turn result. */
	turnResultMarkdownParameter?: string;
	/** Outcome parameter containing a concise operator-facing summary. */
	resultSummaryParameter?: string;
}

/** @public */
export interface PiTreeEntry {
	/** @internal */
	readonly id: string;
	/** @internal */
	readonly parentId: string | null;
	readonly type: string;
	/** @internal */
	readonly timestamp: string;
	readonly message?: {
		/** @internal */
		readonly role?: string;
		/** @public */
		readonly content?: unknown;
	};
	/** Pi custom-message fields. Details are intentionally excluded from model context. @internal */
	readonly customType?: string;
	readonly content?: unknown;
	/** @internal */
	readonly details?: unknown;
	/** @internal */
	readonly targetId?: string;
	/** @internal */
	readonly label?: string;
}

/** @internal */
export interface PiTreeNode {
	readonly entry: PiTreeEntry;
	readonly children: readonly PiTreeNode[];
	readonly label?: string;
	readonly labelTimestamp?: string;
}

/** @public */
export interface PiTurnExecutionResult {
	/** @internal */
	startLeafId: string | null;
	/** @internal */
	endLeafId: string | null;
	/** @internal */
	createdEntryIds: string[];
	/** @internal */
	resultEntryId: string;
	/** Final assistant markdown captured from the Pi assistant message for this turn, when available. @internal */
	assistantMarkdown?: string | null;
}

/** @internal */
export type PiEventType =
	| "inspection"
	| "turn.start"
	| "turn.end"
	| "stream.delta"
	| "tool.call"
	| "tool.update"
	| "tool.result"
	| "toolcall.start"
	| "toolcall.delta"
	| "toolcall.end"
	| "compaction.start"
	| "compaction.end"
	| "label.changed"
	| "error"
	| "retry.start"
	| "retry.end"
	| "usage";

/** @internal */
export interface PiEvent {
	type: PiEventType;
	turnId: string;
	data: Record<string, unknown>;
	timestamp: string;
}

/** @internal */
export type PiEventHandler = (event: PiEvent) => void;

/** @internal */
export type PiSessionDiagnosticLevel = "debug" | "info" | "warn" | "error";

/** @internal */
export interface PiSessionDiagnostic {
	level: PiSessionDiagnosticLevel;
	code: string;
	message: string;
	timestamp: string;
	turnId?: string;
	details?: Record<string, unknown>;
}

/** @internal */
export type PiSessionDiagnosticHandler = (diagnostic: PiSessionDiagnostic) => void;

/** @public */
export interface PiCustomToolExecutionContext {
	/** Pi's identity for this exact invocation; stable across the paused call. @public */
	toolCallId: string;
	/** Aborted when the active turn is stopped or torn down. @public */
	signal: AbortSignal;
	/** Pause model-execution budgets while this custom tool awaits durable operator input. @internal */
	suspendPromptGuards?: () => () => void;
}

/** @public */
export interface PiCustomTool {
	/** Opt in to provider schema enforcement. @internal */
	strictSchema?: boolean;
	/** Hidden tools remain callable by runtime callbacks. @internal */
	modelVisible?: boolean;
	/** @public */
	name: string;
	/** @internal */
	description: string;
	/** @internal */
	parameters: Record<string, unknown>;
	/** Tool reachability for Pi Code Mode; defaults to `"direct"`. @internal */
	exposure?: "direct" | "model-only";
	/** Output JSON schema for programmatic callers such as Pi Code Mode. @internal */
	outputSchema?: Record<string, unknown>;
	/** Concurrency mode for Pi tool batches; defaults to `"sequential"`. @internal */
	executionMode?: "sequential" | "parallel";
	/** @public */
	execute(args: Record<string, unknown>, context?: PiCustomToolExecutionContext): Promise<unknown>;
}

/** @internal */
export interface PiUsageData extends UsageTokenCounts {
	cost: UsageCostSnapshot;
	cacheHitRate: number;
}

/** @internal */
export interface PiRunDetails {
	loadedAgentsFiles: Array<{
		/** @internal */
		path: string;
		/** @internal */
		sizeBytes: number;
	}>;
	loadedSkills: Array<{
		/** @internal */
		name: string;
		/** @internal */
		path: string;
	}>;
	availableToolNames: string[];
}

/** @internal */
export type ProcessCustomTool = PiCustomTool;

/** @public */
export interface PiCustomMessageInput {
	/** @internal */
	content: string;
	/** @internal */
	details: unknown;
	/** @internal */
	display?: boolean;
}

/** @internal */
export type PiTerminalAcknowledgementState =
	| "open"
	| "outcome_accepted"
	| "acknowledgement_succeeded"
	| "acknowledgement_failed_ignored";

/** @internal */
export interface PiTerminalAcknowledgementControl {
	readonly timeoutMs: number;
	state(): PiTerminalAcknowledgementState;
	isOperatorAbortRequested(): boolean;
	markSucceeded(): void;
	markFailed(reason: string): void;
}

/** @public */
export interface PiPromptOptions {
	tools?: readonly PiCustomTool[];
	/** @internal */
	activeTools?: readonly string[];
	/** @internal Runtime-only hook used by the worker Pi adapter before a tool executes. */
	shouldBlockToolCall?: (toolName: string) => string | null;
	/** @internal Return control to the worker after a model response and its tool results. */
	shouldStopAfterTurn?: (toolResults: readonly unknown[]) => boolean;
	/** @internal Guard suspension used by durable interactive tools. */
	suspendPromptGuards?: () => () => void;
	/** @internal Runtime-only terminal outcome acknowledgement state. */
	terminalAcknowledgement?: PiTerminalAcknowledgementControl;
}

/** @public */
export interface PiTreeHandle {
	/** @internal */
	readonly sessionId: string;
	/** @internal */
	readonly treeFile: string;
	/** @internal */
	readonly isResumed: boolean;

	/** @internal */
	getRunDetails(): PiRunDetails;
	/** @internal */
	getLeafId(): string | null;
	/** @internal */
	getEntry(id: string): PiTreeEntry | undefined;
	/** @internal */
	getBranch(fromId?: string): PiTreeEntry[];
	/** @internal */
	getChildren(parentId: string): PiTreeEntry[];
	/** @internal */
	getTree(): PiTreeNode[];
	/** @internal */
	branch(entryId: string): void | Promise<void>;
	/** @internal */
	branchFromRoot(): void | Promise<void>;
	/** @internal */
	resetLeaf(): void | Promise<void>;
	/**
	 * Compact the current Pi context. `details` is persisted with the resulting
	 * compaction entry, but deliberately remains outside model context.
	 */
	/** @internal */
	compact?(customInstructions?: string, details?: unknown): Promise<unknown>;
	prompt(text: string, options?: PiPromptOptions): Promise<PiTurnExecutionResult>;
	promptLiteral(text: string, options?: PiPromptOptions): Promise<PiTurnExecutionResult>;
	promptCustom(
		input: PiCustomMessageInput,
		options?: PiPromptOptions,
	): Promise<PiTurnExecutionResult>;
	continueTurn(options?: PiPromptOptions): Promise<PiTurnExecutionResult>;
	/** @internal */
	appendCustomMessage?(input: PiCustomMessageInput): Promise<string>;
	/** @internal */
	steer(text: string): Promise<void>;
	/** @internal */
	abortTurn(): Promise<void>;
	/** @internal */
	subscribe(handler: PiEventHandler): () => void;
	/** @internal */
	subscribeDiagnostics?(handler: PiSessionDiagnosticHandler): () => void;
	/** @internal */
	close(): Promise<void>;
}

/** @public */
export const TURN_CONTEXT_MODES = ["full", "compacted", "fresh", "fresh_seeded"] as const;
/** @public */
export type TurnContextMode = (typeof TURN_CONTEXT_MODES)[number];

/** @public */
export const TURN_COMPLETION_MODES = ["turn_end"] as const;
/** @public */
export type TurnCompletionMode = (typeof TURN_COMPLETION_MODES)[number];

/** @public */
export type TurnBranchType = ProcessTurnRecordPathType;

/** @public */
export interface TurnResultMarkdownNoneBehavior {
	mode: "none";
}

/** @public */
export interface TurnResultMarkdownAssistantOutputBehavior {
	mode: "assistant_output";
	required?: boolean;
}

/** @public */
export interface TurnResultMarkdownToolCallBehavior {
	mode: "tool_call";
	toolName: string;
	source?: "arguments" | "result";
	path: string;
	required?: boolean;
}

/** @public */
export interface TurnResultMarkdownOutcomeToolArgumentBehavior {
	mode: "outcome_tool_argument";
	parameterName: string;
	required?: boolean;
}

/** @public */
export type TurnResultMarkdownBehavior =
	| TurnResultMarkdownNoneBehavior
	| TurnResultMarkdownAssistantOutputBehavior
	| TurnResultMarkdownToolCallBehavior
	| TurnResultMarkdownOutcomeToolArgumentBehavior;

/** @public */
export type TurnAcceptanceState = DomainTurnAcceptanceState;

/** @public */
export interface ProcessActionSchedulingFixedTurnPreview {
	kind: "fixed_turn";
	turnId: TurnId | null;
}

/** @public */
export interface ProcessActionSchedulingTriggerPreview {
	kind: "trigger";
	/** @internal */
	trigger: string;
}

/** @public */
export interface ProcessActionSchedulingTerminalPreview {
	kind: "terminal";
	/** @internal */
	lifecycleStatus: ProcessTurnTerminalLifecycleStatus;
}

/** @public */
export type ProcessActionSchedulingPreview =
	| ProcessActionSchedulingFixedTurnPreview
	| ProcessActionSchedulingTriggerPreview
	| ProcessActionSchedulingTerminalPreview;

/** @public */
export type ProcessActionPreviewDefinition = ProcessActionSchedulingPreview;

/** @internal */
export interface ProcessActionSchedulingDefinition {
	preview: ProcessActionSchedulingPreview;
}

/** @internal */
export interface HumanTurnActionView {
	actionId: string;
	acceptanceState: TurnAcceptanceState;
	label?: string;
	description?: string;
	/** @internal Action can abort the process. */
	destructive?: boolean;
	preview?: ProcessActionPreviewDefinition;
	scheduling?: ProcessActionSchedulingDefinition;
}

/** @internal */
export interface HumanTurnNotesField {
	id: string;
	label: string;
	description?: string;
	placeholder?: string;
	required?: boolean;
}

/** @internal */
export interface HumanTurnExternalTrigger {
	id: string;
	actionId: string;
	label: string;
	description: string;
}

/** @internal */
export interface EventBus<TEventMap extends object = Record<string, unknown>> {
	emit<K extends keyof TEventMap & string>(event: K, data: TEventMap[K]): void;
	on<K extends keyof TEventMap & string>(
		event: K,
		handler: (data: TEventMap[K]) => void | Promise<void>,
	): void;
	off<K extends keyof TEventMap & string>(
		event: K,
		handler: (data: TEventMap[K]) => void | Promise<void>,
	): void;
}
