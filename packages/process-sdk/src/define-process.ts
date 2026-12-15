import type {
	InputKind,
	InputSource,
	ProcessInputTarget,
	ProcessInstance,
	ProcessSemanticEntryRefKey,
	ProcessTurnStartSelection,
	ProcessTurnTerminalLifecycleStatus,
	ProcessTurnTransition,
	TurnId,
	TurnProgressReport,
} from "@leitwerk-dev/domain";
import { isUnknownRecord } from "@leitwerk-dev/domain";
import { assertValidModelRequirements } from "@leitwerk-dev/protocol";
import type {
	CompiledProcess,
	ExtensionProcessDefinition,
	ExternalActionSource,
	ExternalSourceEffect,
	ExternalSourceResolveContext,
	FormDefinition,
	ProcessActionDefinition,
	ProcessLauncherDefinition,
	ProcessTurnBinding,
	ProcessTurnOutcomeEvent,
	ProcessWatcherDefinition,
	ServerProcessContext,
	ServerTurnOutcomeHandler,
	WorkerCompleteInput,
	WorkerProcessContext,
	WorkerTurnHandler,
} from "./extension-api.js";
import { validateProcessLeafOutcomeDefinition } from "./leaf-outcomes.js";
import { type MappedLlmTurnSpec, mappedCollectTrigger } from "./mapped-turn.js";
import {
	type ProcessGraphView,
	toProcessGraphView,
	validateProcessGraphProducts,
} from "./process-graph.js";
import type { ServerExtensionEventMap } from "./server-events.js";
import {
	validateExternalActions,
	validateProcessActionPreviewDefinition,
	validateProcessActionSchedulingDefinition,
	validateTurnDefinition,
} from "./turn-semantics.js";
import type { TurnWaitPredicate } from "./turn-wait.js";
import type {
	HumanTurnActionView,
	HumanTurnExternalTrigger,
	HumanTurnNotesField,
	OutcomeToolParameterSpec,
	PiBuiltInToolName,
	ProcessActionPreviewDefinition,
	ProcessActionSchedulingDefinition,
	TurnAcceptanceState,
	TurnBranchType,
	TurnCompletionMode,
	TurnContextMode,
	TurnResultMarkdownBehavior,
} from "./types.js";

/** @internal */
type ProcessEventName = keyof ServerExtensionEventMap & string;

/** @internal */
type ProcessEmittedEvent = {
	/** @internal */
	type: ProcessEventName;
	/** @internal */
	data: unknown;
};

/** @public */
type ProcessQueuedInput = Parameters<ServerProcessContext["queueInput"]>[0];

/** @public */
type MaybePromise<T> = T | Promise<T>;

/** @public */
type StaticRouteTarget = {
	/** @public */
	to?: TurnId;
	/** @internal */
	complete?: boolean;
	/** @public */
	lifecycleStatus?: ProcessTurnTerminalLifecycleStatus;
};

type NormalizedRouteTarget = {
	nextTurnId?: TurnId;
	lifecycleStatus?: ProcessTurnTerminalLifecycleStatus;
};

type NormalizedActionRoute = NormalizedRouteTarget & {
	trigger: string;
};

/** @public */
export interface ProcessRuntimeTurnContext<TParams = unknown, TState = unknown>
	extends WorkerProcessContext<TParams, TState> {}

/** An outcome-tool submission awaiting acceptance. @public */
export interface LlmOutcomeSubmission {
	/** @public */
	outcome: string;
	/** @public */
	params: Record<string, unknown>;
}

/** @internal */
export interface LlmTurnPreparationContext<TParams = unknown, TState = unknown>
	extends ProcessRuntimeTurnContext<TParams, TState> {
	/** @internal */
	callIntegrationTool(name: string, args: Record<string, unknown>): Promise<unknown>;
	/** @internal */
	reportProgress(report: TurnProgressReport): void;
}

/** @public */
export interface ProcessServerRuntimeContext<TParams = unknown, TState = unknown> {
	/** @internal */
	readonly process: ServerProcessContext<TParams, TState>["process"];
	/** @internal */
	readonly projects: ServerProcessContext<TParams, TState>["projects"];
	/** @internal */
	readonly params: TParams;
	/** @public */
	readonly state: TState;
	/** @internal */
	readSemanticTurnResultMarkdown(ref: ProcessSemanticEntryRefKey): string | null;
	/** @internal */
	readProductTurnResultMarkdown(productName: string): string | null;
	/** @internal */
	reportProgress?(report: TurnProgressReport): void;
}

/** @internal */
export interface ProcessBroadcastEffect {
	/** @internal */
	type: string;
	/** @internal */
	payload: Record<string, unknown>;
}

/** @public */
export type ProcessPatchEffect = Partial<
	Pick<
		ProcessInstance,
		| "lifecycleStatus"
		| "planRevision"
		| "title"
		| "externalId"
		| "externalUrl"
		| "metadata"
		| "defaultModelProfileId"
		| "turnConfigsJson"
	>
>;

/** @public */
export interface ProcessLifecycleEffects {
	/** @public */
	processPatch?: ProcessPatchEffect;
	/** @internal */
	broadcasts?: readonly ProcessBroadcastEffect[];
}

/** @public */
export interface ProcessEffectPlan<TState = unknown> extends ProcessLifecycleEffects {
	/** @public */
	state?: TState;
	/** @internal */
	emit?: readonly ProcessEmittedEvent[];
	/** @public */
	queueInput?: readonly ProcessQueuedInput[];
}

/** @public */
export interface ProcessActionExecution<TParams = unknown, TState = unknown> {
	/** @public */
	readonly ctx: ProcessServerRuntimeContext<TParams, TState>;
	/** @public */
	readonly input: Record<string, unknown>;
	/** @internal */
	readonly turnId: TurnId;
	/** @internal */
	readonly actionId: string;
	/** @internal */
	readonly selectedBranchId?: string;
}

/** @public */
export interface ProcessOutcomeExecution<TParams = unknown, TState = unknown> {
	/** @internal */
	readonly ctx: ProcessServerRuntimeContext<TParams, TState>;
	/** @internal */
	readonly event: ProcessTurnOutcomeEvent;
	/** @internal */
	readonly turnId: TurnId;
	/** @internal */
	readonly outcome: string;
}

/** @public */
export type ProcessActionEffect<TParams = unknown, TState = unknown> = (
	input: ProcessActionExecution<TParams, TState>,
) => MaybePromise<ProcessEffectPlan<TState> | undefined>;

/** @public */
export type ProcessActionBranchSelector<TParams = unknown, TState = unknown> = (
	input: Omit<ProcessActionExecution<TParams, TState>, "selectedBranchId">,
) => MaybePromise<string>;

/** @public */
export type ProcessOutcomeEffect<TParams = unknown, TState = unknown> = (
	input: ProcessOutcomeExecution<TParams, TState>,
) => MaybePromise<ProcessEffectPlan<TState> | undefined>;

/** @internal */
export type ProcessOutcomeBranchSelector<TParams = unknown, TState = unknown> = (
	input: ProcessOutcomeExecution<TParams, TState>,
) => MaybePromise<string>;

/** Branch route and display metadata for state-routed outcomes. @public */
export interface ProcessOutcomeBranchSpec extends StaticRouteTarget {
	/** @internal */
	trigger?: string;
	/** Display name for the branch condition in the workflow graph. @public */
	label?: string;
	/** Explains the condition without evaluating runtime state. @public */
	description?: string;
}

/** @internal */
export interface ProcessActionExternalTrigger {
	/** @internal */
	id: string;
	/** @internal */
	label: string;
	/** @internal */
	description: string;
}

/** @internal */
export interface ExternalActionInputPublication {
	/** @internal */
	productName: string;
	/** @internal */
	inputField: string;
}

/** @public */
export interface ProcessHumanTurnExternalActionSpec<
	TParams = unknown,
	TState = unknown,
	TEvent = unknown,
	TInput extends Record<string, unknown> = Record<string, unknown>,
> extends StaticRouteTarget {
	/** @internal */
	id: string;
	/** @internal */
	source: ExternalActionSource<TParams, TState, TEvent, TInput>;
	/** Arms and exposes this action only when the current process snapshot matches. @public */
	when?: (ctx: ExternalSourceResolveContext<TParams, TState>) => boolean;
	/** @internal */
	label?: string;
	/** @internal */
	description?: string;
	/** @internal */
	publishInput?: ExternalActionInputPublication;
	/** @public */
	effect?: ExternalSourceEffect<TParams, TState, TEvent, TInput>;
}

/** @public */
export interface ProcessActionBranchSpec extends StaticRouteTarget {
	/** @internal */
	trigger?: string;
}

/** @public */
type StaticActionRouting = StaticRouteTarget & {
	/** @internal */
	trigger?: string;
};

/** @public */
type BranchingActionRouting<TParams, TState> = {
	/** @public */
	branches: Record<string, ProcessActionBranchSpec>;
	/** @public */
	choose: ProcessActionBranchSelector<TParams, TState>;
};

/** @public */
interface BaseActionSpec<TParams, TState> {
	/** @public */
	label: string;
	/** @public */
	description?: string;
	/** @internal */
	form?: FormDefinition;
	/** @public */
	preview?: ProcessActionPreviewDefinition;
	/** @public */
	schedulable?: boolean;
	/** @public */
	effect?: ProcessActionEffect<TParams, TState>;
}

/** @public */
export type ProcessHumanTurnActionSpec<TParams = unknown, TState = unknown> = BaseActionSpec<
	TParams,
	TState
> & {
	/** @public */
	acceptanceState: TurnAcceptanceState;
	/** @internal */
	externalTriggers?: readonly ProcessActionExternalTrigger[];
} & (StaticActionRouting | BranchingActionRouting<TParams, TState>);

/** Pure inputs for resolving a tool contract before worker preparation. @public */
export interface OutcomeParameterContext<TParams = unknown, TState = unknown> {
	/** @public */
	readonly params: TParams;
	/** @public */
	readonly state: TState;
}

/** @public */
interface ProcessToolOutcomeBaseSpec<TParams = unknown, TState = unknown> {
	/** Resolve parameters synchronously from captured process data. @public */
	resolveParameters?: (
		ctx: OutcomeParameterContext<TParams, TState>,
	) => Record<string, OutcomeToolParameterSpec>;
	/** Opt in to provider schema enforcement. @public */
	strictSchema?: boolean;
	/** @internal */
	description: string;
	/** @internal */
	parameters: Record<string, OutcomeToolParameterSpec>;
	/** Product published from this outcome's turn-result markdown, when this outcome is selected. @internal */
	publishedProduct?: string;
	/** Outcome parameter whose markdown value is captured as the turn result. @internal */
	turnResultMarkdownParameter?: string;
	/** Outcome parameter containing a concise operator-facing summary. @internal */
	resultSummaryParameter?: string;
	/** @internal */
	effect?: ProcessOutcomeEffect<TParams, TState>;
}

/** @public */
export type ProcessToolOutcomeSpec<
	TParams = unknown,
	TState = unknown,
> = ProcessToolOutcomeBaseSpec<TParams, TState> &
	(
		| StaticRouteTarget
		| {
				/** @internal */
				branches: Record<string, ProcessOutcomeBranchSpec>;
				/** @internal */
				choose: ProcessOutcomeBranchSelector<TParams, TState>;
		  }
	);
/** @public */
export type HumanTurnOperatorAttention = "required" | "passive";

/** @public */
export interface HumanTurnDefinition<TParams = unknown, TState = unknown> {
	/** @public */
	kind: "human";
	/** @public */
	description: string;
	/** Named product rendered as the subject of this human review turn. @internal */
	reviewProduct?: string;
	/** @internal */
	reviewSemanticRef?: ProcessSemanticEntryRefKey;
	/** Controls whether entering this turn should raise an action-required toast. @public */
	operatorAttention?: HumanTurnOperatorAttention;
	/** @internal */
	notesFields?: readonly HumanTurnNotesField[];
	/** @internal */
	commentary?: string;
	/** @public */
	actions: Record<string, ProcessHumanTurnActionSpec<TParams, TState>>;
	/** @internal */
	externalActions?: Record<string, ProcessHumanTurnExternalActionSpec<TParams, TState>>;
}

/** @public */
export interface ProcessTurnEndSpec<
	TParams = unknown,
	TState = unknown,
	TOutcome extends string = string,
> extends StaticRouteTarget {
	/** @public */
	outcome: TOutcome;
	/** @public */
	params?: Record<string, unknown>;
	/** @public */
	effect?: ProcessOutcomeEffect<TParams, TState>;
}

/** @internal */
export type LlmModelPurpose = "process_title_generation";

/** @public */
export interface LlmTurnDefinition<
	TOutcome extends string = string,
	TParams = unknown,
	TState = unknown,
> {
	/** @public */
	kind: "llm";
	/** @public */
	description: string;
	/** Server-side entry condition, evaluated before worker allocation. @public */
	waitFor?: TurnWaitPredicate<TParams, TState>;
	/** External events armed while this LLM turn is selected and waiting. @public */
	externalActions?: Record<string, ProcessHumanTurnExternalActionSpec<TParams, TState>>;
	/** Code-defined model policy purpose. Purpose selections cannot be overridden per launch/action. @internal */
	modelPurpose?: LlmModelPurpose;
	/** Static restrictions applied in addition to process and operator policy. @public */
	modelRequirements?: import("@leitwerk-dev/protocol").ModelRequirements;
	/** Extension-defined scoped settings consumed by this turn. @public */
	executionPurpose?: string;
	/** Built-in Pi tools active while this turn runs. @public */
	availableTools: readonly PiBuiltInToolName[];
	/** Server-owned integration tools proxied over authenticated worker IPC. @internal */
	integrationTools?: readonly string[];
	/** Resolve a constrained tool set from validated durable process data at turn start. @public */
	resolveIntegrationTools?: (params: TParams, state: TState) => readonly string[];
	/** Opt in to the durable, operator-facing ask_questions custom tool. @internal */
	askQuestions?: boolean;
	/** Constrain questions using captured process data and completed preparation before prompting. @public */
	resolveAskQuestions?: (ctx: ProcessRuntimeTurnContext<TParams, TState>) => boolean;
	/** Deterministic worker preparation that must complete before Pi is prompted. @internal */
	prepare?(ctx: LlmTurnPreparationContext<TParams, TState>): MaybePromise<unknown>;
	/** Return actionable errors before an outcome is accepted; no durable effects. @internal */
	validateOutcome?(
		ctx: LlmTurnPreparationContext<TParams, TState>,
		outcome: LlmOutcomeSubmission,
	): MaybePromise<readonly string[]>;
	/** @public */
	completionMode?: TurnCompletionMode;
	/** @public */
	branchType: TurnBranchType;
	/** @public */
	context: TurnContextMode;
	/** @internal */
	startFrom?: ProcessTurnStartSelection;
	/** @internal */
	restorePrimaryLeafAfterTurn?: boolean;
	/** @public */
	prompt(ctx: ProcessRuntimeTurnContext<TParams, TState>): string | Promise<string>;
	/** @public */
	outcomes?: Partial<Record<TOutcome, ProcessToolOutcomeSpec<TParams, TState>>>;
	/** @public */
	turnEnd?: ProcessTurnEndSpec<TParams, TState, TOutcome>;
	/** @public */
	turnResultMarkdown?: TurnResultMarkdownBehavior;
	/** @internal */
	reviewSemanticRef?: ProcessSemanticEntryRefKey;
	/** @internal */
	resultSemanticRef?: ProcessSemanticEntryRefKey;
	/** @internal */
	publishedProduct?: string;
	/** @internal */
	consumedProducts?: readonly string[];
	/** @internal */
	optionalConsumedProducts?: readonly string[];
	/** @internal */
	requiredSemanticMarkdownRefs?: readonly ProcessSemanticEntryRefKey[];
	/** @internal */
	optionalSemanticMarkdownRefs?: readonly ProcessSemanticEntryRefKey[];
	/** Runs this turn once per frozen item, then collects and routes once. @public */
	forEach?: MappedLlmTurnSpec<TParams, TState>;
}

/** @public */
export interface AutomaticTurnDefinition<
	TOutcome extends string = string,
	TParams = unknown,
	TState = unknown,
> {
	/** @public */
	kind: "automatic";
	/** @public */
	description: string;
	/** Server-side entry condition, evaluated before worker allocation. @public */
	waitFor?: TurnWaitPredicate<TParams, TState>;
	/** Server-owned integration tools callable by this deterministic worker turn. @internal */
	integrationTools?: readonly string[];
	/** External events armed while this automatic turn is selected and waiting. @public */
	externalActions?: Record<string, ProcessHumanTurnExternalActionSpec<TParams, TState>>;
	/** @internal */
	outcomes?: Partial<Record<TOutcome, ProcessToolOutcomeSpec<TParams, TState>>>;
	/** @internal */
	turnEnd?: ProcessTurnEndSpec<TParams, TState, TOutcome>;
	/** @internal */
	reviewSemanticRef?: ProcessSemanticEntryRefKey;
	/** @public */
	run(
		ctx: ProcessRuntimeTurnContext<TParams, TState>,
	): Promise<WorkerCompleteInput<TOutcome>> | WorkerCompleteInput<TOutcome>;
}

/** @internal */
export interface ExternalSourceTransition<
	TParams = unknown,
	TState = unknown,
	TEvent = unknown,
	TInput extends Record<string, unknown> = Record<string, unknown>,
> extends StaticRouteTarget {
	/** @internal */
	source: ExternalActionSource<TParams, TState, TEvent, TInput>;
	/** @internal */
	effect?: ExternalSourceEffect<TParams, TState, TEvent, TInput>;
}

/** @public */
export interface ExternalTurnDefinition<TParams = unknown, TState = unknown> {
	/** @public */
	kind: "external";
	/** @public */
	description: string;
	/** @internal */
	transitions: readonly ExternalSourceTransition<TParams, TState>[];
	/** @internal */
	reviewSemanticRef?: ProcessSemanticEntryRefKey;
}

/** @public */
export type TurnDefinition<TParams = unknown, TState = unknown> =
	| LlmTurnDefinition<string, TParams, TState>
	| AutomaticTurnDefinition<string, TParams, TState>
	| HumanTurnDefinition<TParams, TState>
	| ExternalTurnDefinition<TParams, TState>;

/** @public */
export type TurnDefinitionRecord<TParams = unknown, TState = unknown> = Record<
	TurnId,
	TurnDefinition<TParams, TState>
>;

/** @public */
export type DefinedProcessInput<TParams = unknown, TState = unknown> = ExtensionProcessDefinition<
	TParams,
	TState
>;

/** Type a composable declaration. The catalog compiles the final set of turns. @public */
export function defineProcess<TParams = unknown, TState = unknown>(
	input: ExtensionProcessDefinition<TParams, TState>,
): ExtensionProcessDefinition<TParams, TState> {
	return input;
}

type CompiledActionRouting<TParams, TState> =
	| {
			kind: "static";
			route: NormalizedActionRoute;
	  }
	| {
			kind: "branches";
			routes: Record<string, NormalizedActionRoute>;
			choose: ProcessActionBranchSelector<TParams, TState>;
	  };

type CompiledActionUse<TParams, TState> = {
	turnId: TurnId;
	label?: string;
	form?: FormDefinition;
	effect?: ProcessActionEffect<TParams, TState>;
	routing: CompiledActionRouting<TParams, TState>;
};

interface CompiledOutcomeHandlers<TParams, TState> {
	effects: ReadonlyMap<string, ProcessOutcomeEffect<TParams, TState>>;
	routings: ReadonlyMap<string, CompiledOutcomeRouting<TParams, TState>>;
}

function normalizeStaticRouteTarget(
	context: string,
	target: StaticRouteTarget,
	knownTurnIds: ReadonlySet<TurnId>,
): NormalizedRouteTarget {
	const declaredTargetCount =
		(target.to !== undefined ? 1 : 0) +
		(target.complete === true ? 1 : 0) +
		(target.lifecycleStatus !== undefined ? 1 : 0);
	if (declaredTargetCount !== 1) {
		throw new Error(
			`${context} must declare exactly one target via 'to', 'complete', or 'lifecycleStatus'`,
		);
	}
	if (target.to !== undefined) {
		if (!knownTurnIds.has(target.to)) {
			throw new Error(`${context} references unknown turn '${target.to}'`);
		}
		return { nextTurnId: target.to };
	}
	if (target.complete === true) {
		return { lifecycleStatus: "completed" };
	}
	if (target.lifecycleStatus !== "completed" && target.lifecycleStatus !== "aborted") {
		throw new Error(`${context} references invalid lifecycleStatus '${target.lifecycleStatus}'`);
	}
	return { lifecycleStatus: target.lifecycleStatus };
}

function buildOutcomeTransition<TParams, TState>(
	turnId: TurnId,
	outcome: string,
	target: ProcessToolOutcomeSpec<TParams, TState> | ProcessTurnEndSpec<TParams, TState>,
	knownTurnIds: ReadonlySet<TurnId>,
): NormalizedRouteTarget {
	if ("branches" in target) {
		throw new Error(
			`Turn '${turnId}' outcome '${outcome}' must compile state routing before a static transition`,
		);
	}
	if (!hasDeclaredStaticRouteTarget(target)) {
		return { nextTurnId: turnId };
	}
	return normalizeStaticRouteTarget(`Turn '${turnId}' outcome '${outcome}'`, target, knownTurnIds);
}

type CompiledOutcomeRouting<TParams, TState> = {
	routes: Readonly<Record<string, NormalizedActionRoute>>;
	choose: ProcessOutcomeBranchSelector<TParams, TState>;
};

type BranchRouteSpec = StaticRouteTarget & { trigger?: string };

function compileBranchRoutes(input: {
	branches: Record<string, BranchRouteSpec>;
	knownTurnIds: ReadonlySet<TurnId>;
	context: string;
}): Record<string, NormalizedActionRoute> {
	const entries = Object.entries(input.branches);
	if (entries.length === 0) throw new Error(`${input.context} must declare at least one branch`);
	const usedTriggers = new Set<string>();
	return Object.fromEntries(
		compileDeclarations(entries, ([branchId, branchSpec]) => {
			if (branchId.trim() === "") throw new Error(`${input.context} contains an empty branch id`);
			const target = normalizeStaticRouteTarget(
				`${input.context} branch '${branchId}'`,
				branchSpec,
				input.knownTurnIds,
			);
			const trigger = branchSpec.trigger ?? branchId;
			if (usedTriggers.has(trigger))
				throw new Error(`${input.context} contains duplicate branch trigger '${trigger}'`);
			usedTriggers.add(trigger);
			return [branchId, { ...target, trigger }] as const;
		}),
	);
}

function resolveActionRouting<TParams, TState>(input: {
	turnId: TurnId;
	actionId: string;
	spec: ProcessHumanTurnActionSpec<TParams, TState>;
	knownTurnIds: ReadonlySet<TurnId>;
}): {
	routing: CompiledActionRouting<TParams, TState>;
	transitions: readonly NormalizedActionRoute[];
} {
	if ("branches" in input.spec) {
		const routes = compileBranchRoutes({
			branches: input.spec.branches,
			knownTurnIds: input.knownTurnIds,
			context: `Action '${input.actionId}' on turn '${input.turnId}'`,
		});
		return {
			routing: {
				kind: "branches",
				routes,
				choose: input.spec.choose,
			},
			transitions: Object.values(routes),
		};
	}
	const target = normalizeStaticRouteTarget(
		`Action '${input.actionId}' on turn '${input.turnId}'`,
		input.spec,
		input.knownTurnIds,
	);
	const route = { ...target, trigger: input.spec.trigger ?? input.actionId };
	return {
		routing: {
			kind: "static",
			route,
		},
		transitions: [route],
	};
}

/** @internal */
export function getExternalSourceTransitionId(input: {
	/** @internal */
	turnId: TurnId;
	/** @internal */
	source: ExternalActionSource;
	/** @internal */
	index: number;
}): string {
	return `${input.turnId}:${input.source.kind}:${input.index}`;
}

/** @internal */
export function getExternalActionArmingId(input: {
	/** @internal */
	turnId: TurnId;
	/** @internal */
	externalActionId: string;
}): string {
	return `${input.turnId}:${input.externalActionId}`;
}

/** @internal */
export function getExternalActionTransitionTrigger(input: {
	/** @internal */
	externalActionId: string;
}): string {
	return `external:${input.externalActionId}`;
}

function compileExternalSourceTransitions<TParams, TState>(input: {
	turnId: TurnId;
	spec: ExternalTurnDefinition<TParams, TState>;
	knownTurnIds: ReadonlySet<TurnId>;
}): readonly ProcessTurnTransition[] {
	return compileDeclarations(input.spec.transitions, (transition, index) => {
		const target = normalizeStaticRouteTarget(
			`External turn '${input.turnId}' source '${transition.source.kind}'`,
			transition,
			input.knownTurnIds,
		);
		return {
			...target,
			trigger: getExternalSourceTransitionId({
				turnId: input.turnId,
				source: transition.source,
				index,
			}),
		};
	});
}

function previewMatchesTransition(
	preview: ProcessActionPreviewDefinition,
	transition: NormalizedActionRoute,
): boolean {
	if (preview.kind === "trigger") {
		return transition.trigger === preview.trigger;
	}
	if (preview.kind === "terminal") {
		return transition.lifecycleStatus === preview.lifecycleStatus;
	}
	return transition.nextTurnId === preview.turnId;
}

function validateActionPreviewMatchesTransitions(input: {
	turnId: TurnId;
	actionId: string;
	preview: ProcessActionPreviewDefinition;
	transitions: readonly NormalizedActionRoute[];
	context: "preview" | "scheduling";
}): void {
	const matches = input.transitions.filter((transition) =>
		previewMatchesTransition(input.preview, transition),
	);
	if (matches.length === 1) {
		return;
	}
	const previewLabel =
		input.preview.kind === "trigger"
			? `trigger '${input.preview.trigger}'`
			: input.preview.kind === "terminal"
				? `terminal '${input.preview.lifecycleStatus}'`
				: `fixed turn '${String(input.preview.turnId)}'`;
	throw new Error(
		`Action '${input.actionId}' on turn '${input.turnId}' ${input.context} does not match a compiled transition for ${previewLabel}`,
	);
}

function buildActionPreviewAndScheduling(
	turnId: TurnId,
	actionId: string,
	spec: Pick<BaseActionSpec<unknown, unknown>, "preview" | "schedulable">,
	transitions: readonly NormalizedActionRoute[],
): {
	preview?: ProcessActionPreviewDefinition;
	scheduling?: ProcessActionSchedulingDefinition;
} {
	let preview = spec.preview;
	const [transition] = transitions;
	if (!preview && transitions.length === 1 && transition) {
		preview =
			transition.lifecycleStatus !== undefined
				? { kind: "terminal", lifecycleStatus: transition.lifecycleStatus }
				: { kind: "trigger", trigger: transition.trigger };
	}
	if (preview && (spec.preview || spec.schedulable)) {
		validateActionPreviewMatchesTransitions({
			turnId,
			actionId,
			preview,
			transitions,
			context: spec.preview ? "preview" : "scheduling",
		});
	}
	if (spec.schedulable && !preview) {
		throw new Error(
			`Action '${actionId}' is schedulable but does not resolve to a unique preview transition`,
		);
	}
	return {
		...(preview ? { preview } : {}),
		...(spec.schedulable && preview ? { scheduling: { preview } } : {}),
	};
}

function areFormsEquivalent(
	left: FormDefinition | undefined,
	right: FormDefinition | undefined,
): boolean {
	if (left === right) {
		return true;
	}
	return JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
}

function cloneStateForFormPatch<TState>(state: TState): TState {
	if (typeof state !== "object" || state === null) {
		throw new Error("Declarative form state fields require object process state");
	}
	return structuredClone(state);
}

function normalizeFormStateValue(field: FormDefinition["fields"][number], value: unknown): unknown {
	if (field.kind === "number") {
		const parsed = typeof value === "number" ? value : Number(String(value).trim());
		if (!Number.isFinite(parsed)) {
			throw new Error(`Field '${field.id}' must be a number`);
		}
		return parsed;
	}
	return value;
}

function applyFormStateFields<TState>(input: {
	form?: FormDefinition;
	inputValue: Record<string, unknown>;
	state: TState;
}): TState | undefined {
	const stateFields = (input.form?.fields ?? []).filter((field) => field.state);
	if (stateFields.length === 0) {
		return undefined;
	}
	const nextState = cloneStateForFormPatch(input.state) as Record<string, unknown>;
	for (const field of stateFields) {
		const rawValue = input.inputValue[field.id];
		if (rawValue === undefined) {
			continue;
		}
		const path = field.state?.path.trim();
		if (!path) {
			throw new Error(`Form field '${field.id}' declares an empty state path`);
		}
		const segments = path.split(".").map((segment) => segment.trim());
		if (segments.some((segment) => segment === "")) {
			throw new Error(`Form field '${field.id}' declares invalid state path '${path}'`);
		}
		let target: Record<string, unknown> = nextState;
		for (const segment of segments.slice(0, -1)) {
			const existing = target[segment];
			if (typeof existing !== "object" || existing === null || Array.isArray(existing)) {
				target[segment] = {};
			}
			target = target[segment] as Record<string, unknown>;
		}
		target[segments[segments.length - 1] as string] = normalizeFormStateValue(field, rawValue);
	}
	return nextState as TState;
}

function makeProcessServerRuntimeContext<TParams, TState>(
	ctx: ServerProcessContext<TParams, TState>,
): ProcessServerRuntimeContext<TParams, TState> {
	return {
		process: ctx.process,
		projects: ctx.projects,
		params: ctx.params,
		state: ctx.state,
		readSemanticTurnResultMarkdown: (ref) => ctx.readSemanticTurnResultMarkdown(ref),
		readProductTurnResultMarkdown: (productName) => ctx.readProductTurnResultMarkdown(productName),
	};
}

async function applyProcessEffectPlan<TParams, TState>(
	ctx: ServerProcessContext<TParams, TState>,
	result: ProcessEffectPlan<TState> | undefined,
	route?: NormalizedActionRoute,
): Promise<void> {
	if (route || result?.state !== undefined) {
		await ctx.transition({
			...(route && { turnId: route.nextTurnId ?? null, trigger: route.trigger }),
			...(route?.lifecycleStatus && { lifecycleStatus: route.lifecycleStatus }),
			...(result?.state !== undefined && { state: result.state }),
		});
	}
	if (result?.processPatch !== undefined || result?.broadcasts?.length) {
		if (!ctx.applyLifecycleEffects)
			throw new Error("Process lifecycle effects are not supported by this server context");
		const { processPatch, broadcasts } = result;
		ctx.applyLifecycleEffects({
			...(processPatch && { processPatch }),
			...(broadcasts && { broadcasts }),
		});
	}
	for (const { type, data } of result?.emit ?? []) ctx.emitEvent(type, data as never);
	for (const input of result?.queueInput ?? []) ctx.queueInput(input);
}

function compileTurnOutcomeDefinitions<TParams, TState>(input: {
	turnId: TurnId;
	outcomes?: Partial<Record<string, ProcessToolOutcomeSpec<TParams, TState>>>;
	turnEnd?: ProcessTurnEndSpec<TParams, TState, string>;
	knownTurnIds: ReadonlySet<TurnId>;
}): CompiledOutcomeHandlers<TParams, TState> & {
	transitions: readonly ProcessTurnTransition[];
} {
	const outcomeEntries = Object.entries(input.outcomes ?? {}) as Array<
		[string, ProcessToolOutcomeSpec<TParams, TState>]
	>;

	const transitions: ProcessTurnTransition[] = [];
	const effects = new Map<string, ProcessOutcomeEffect<TParams, TState>>();
	const routings = new Map<string, CompiledOutcomeRouting<TParams, TState>>();
	compileDeclarations(outcomeEntries, ([outcome, spec]) => {
		if (outcome.trim() === "") {
			throw new Error(`Turn '${input.turnId}' declares an empty outcome id`);
		}
		if ("branches" in spec) {
			const routes = compileBranchRoutes({
				branches: spec.branches,
				knownTurnIds: input.knownTurnIds,
				context: `Turn '${input.turnId}' outcome '${outcome}'`,
			});
			routings.set(outcome, { routes, choose: spec.choose });
			for (const route of Object.values(routes)) {
				transitions.push({ ...route, outcome });
			}
		} else {
			const target = buildOutcomeTransition(input.turnId, outcome, spec, input.knownTurnIds);
			transitions.push({ ...target, outcome });
		}
		if (spec.effect) effects.set(outcome, spec.effect);
	});

	if (input.turnEnd) {
		if (input.turnEnd.outcome.trim() === "") {
			throw new Error(`Turn '${input.turnId}' declares an empty turnEnd outcome id`);
		}
		const target = buildOutcomeTransition(
			input.turnId,
			input.turnEnd.outcome,
			input.turnEnd,
			input.knownTurnIds,
		);
		transitions.push({ ...target, outcome: input.turnEnd.outcome });
		if (input.turnEnd.effect) effects.set(input.turnEnd.outcome, input.turnEnd.effect);
	}

	return {
		transitions,
		effects,
		routings,
	};
}

function compileMappedTurnTransitions<TParams, TState>(input: {
	turnId: TurnId;
	spec: LlmTurnDefinition<string, TParams, TState>;
	knownTurnIds: ReadonlySet<TurnId>;
}): readonly ProcessTurnTransition[] {
	const mapped = input.spec.forEach;
	if (!mapped) return [];
	const routing = mapped.routing;
	if (routing.kind === "static") {
		const target = normalizeStaticRouteTarget(
			`Mapped turn '${input.turnId}' collection`,
			routing,
			input.knownTurnIds,
		);
		return [{ ...target, trigger: mappedCollectTrigger() }];
	}
	return compileDeclarations(Object.entries(routing.branches), ([branchId, to]) => {
		if (branchId.trim() === "") {
			throw new Error(`Mapped turn '${input.turnId}' collection contains an empty branch id`);
		}
		const target = normalizeStaticRouteTarget(
			`Mapped turn '${input.turnId}' collection branch '${branchId}'`,
			{ to },
			input.knownTurnIds,
		);
		return { ...target, trigger: mappedCollectTrigger(branchId) };
	});
}

function hasDeclaredStaticRouteTarget(target: StaticRouteTarget): boolean {
	return (
		target.to !== undefined || target.complete === true || target.lifecycleStatus !== undefined
	);
}

function resolveExternalActionRoute<TParams, TState>(input: {
	turnId: TurnId;
	externalActionId: string;
	spec: ProcessHumanTurnExternalActionSpec<TParams, TState>;
	knownTurnIds: ReadonlySet<TurnId>;
}): NormalizedActionRoute {
	const target = normalizeStaticRouteTarget(
		`Human turn '${input.turnId}' external action '${input.externalActionId}'`,
		input.spec,
		input.knownTurnIds,
	);
	return {
		...target,
		trigger: getExternalActionTransitionTrigger({ externalActionId: input.externalActionId }),
	};
}

function validateExternalActionPublishedInputTarget<TParams, TState>(input: {
	turnId: TurnId;
	externalActionId: string;
	spec: ProcessHumanTurnExternalActionSpec<TParams, TState>;
	turnDefinitionsById: TurnDefinitionRecord<TParams, TState>;
}): void {
	const publication = input.spec.publishInput;
	if (!publication) {
		return;
	}
	if (input.spec.to === undefined) {
		throw new Error(
			`Human turn '${input.turnId}' external action '${input.externalActionId}' publishes input '${publication.productName}' but does not route to a consuming turn`,
		);
	}
	const targetTurn = input.turnDefinitionsById[input.spec.to];
	if (!targetTurn || targetTurn.kind !== "llm") {
		throw new Error(
			`Human turn '${input.turnId}' external action '${input.externalActionId}' publishes input '${publication.productName}' but target turn '${input.spec.to}' is not an LLM turn`,
		);
	}
	const consumed = new Set([
		...(targetTurn.consumedProducts ?? []),
		...(targetTurn.optionalConsumedProducts ?? []),
	]);
	if (!consumed.has(publication.productName)) {
		throw new Error(
			`Human turn '${input.turnId}' external action '${input.externalActionId}' publishes input '${publication.productName}' but target turn '${input.spec.to}' does not consume it`,
		);
	}
}

function validateActionPrimaryPrompt(
	turnId: TurnId,
	actionId: string,
	action: { form?: FormDefinition },
): void {
	const fields = action.form?.fields ?? [];
	const textualFields = fields.filter(
		(field) => field.kind === "text" || field.kind === "textarea",
	);
	const primaryPrompts = fields.filter((field) => field.primaryPrompt);
	if (primaryPrompts.some((field) => field.kind !== "text" && field.kind !== "textarea")) {
		throw new Error(
			`Human turn '${turnId}' action '${actionId}' primary prompt must be a text or textarea field`,
		);
	}
	if (primaryPrompts.length > 1) {
		throw new Error(
			`Human turn '${turnId}' action '${actionId}' must declare at most one primary prompt`,
		);
	}
	if (textualFields.length > 0 && primaryPrompts.length === 0) {
		throw new Error(
			`Human turn '${turnId}' action '${actionId}' with textual fields must declare a primary prompt`,
		);
	}
}

function compileHumanTurn<TParams, TState>(input: {
	turnId: TurnId;
	spec: HumanTurnDefinition<TParams, TState>;
	knownTurnIds: ReadonlySet<TurnId>;
	turnDefinitionsById: TurnDefinitionRecord<TParams, TState>;
	actionUses: Map<string, CompiledActionUse<TParams, TState>[]>;
}): ProcessTurnBinding<HumanTurnDefinition<TParams, TState>> {
	const actions: HumanTurnActionView[] = [];
	const externalTriggers: HumanTurnExternalTrigger[] = [];
	const transitions: ProcessTurnTransition[] = [];
	const actionIdByTrigger = new Map<string, string>();
	compileDeclarations(Object.entries(input.spec.actions), ([actionId, actionSpec]) => {
		if (actionId.trim() === "") {
			throw new Error(`Human turn '${input.turnId}' declares an empty action id`);
		}
		validateActionPrimaryPrompt(input.turnId, actionId, actionSpec);
		const resolved = resolveActionRouting({
			turnId: input.turnId,
			actionId,
			spec: actionSpec,
			knownTurnIds: input.knownTurnIds,
		});
		for (const transition of resolved.transitions) {
			const existingActionId = actionIdByTrigger.get(transition.trigger);
			if (existingActionId && existingActionId !== actionId) {
				throw new Error(
					`Human turn '${input.turnId}' contains duplicate action trigger '${transition.trigger}' across actions '${existingActionId}' and '${actionId}'`,
				);
			}
			actionIdByTrigger.set(transition.trigger, actionId);
			transitions.push({ ...transition });
		}
		const previewAndScheduling = buildActionPreviewAndScheduling(
			input.turnId,
			actionId,
			actionSpec,
			resolved.transitions,
		);
		actions.push({
			actionId,
			label: actionSpec.label,
			description: actionSpec.description,
			acceptanceState: actionSpec.acceptanceState,
			...(resolved.transitions.some((transition) => transition.lifecycleStatus === "aborted")
				? { destructive: true }
				: {}),
			...previewAndScheduling,
		});
		for (const trigger of actionSpec.externalTriggers ?? []) {
			externalTriggers.push({ ...trigger, actionId });
		}
		const uses = input.actionUses.get(actionId) ?? [];
		uses.push({
			turnId: input.turnId,
			label: actionSpec.label,
			form: actionSpec.form,
			effect: actionSpec.effect,
			routing: resolved.routing,
		});
		input.actionUses.set(actionId, uses);
	});
	transitions.push(...compileExternalActionTransitions(input, actionIdByTrigger));
	return { definition: input.spec, transitions, humanView: { actions, externalTriggers } };
}

function compileExternalActionTransitions<TParams, TState>(
	input: {
		turnId: TurnId;
		spec: Pick<HumanTurnDefinition<TParams, TState>, "externalActions">;
		knownTurnIds: ReadonlySet<TurnId>;
		turnDefinitionsById: TurnDefinitionRecord<TParams, TState>;
	},
	actionIdByTrigger = new Map<string, string>(),
): readonly ProcessTurnTransition[] {
	const entries = Object.entries(input.spec.externalActions ?? {});
	return compileDeclarations(entries, ([externalActionId, actionSpec]) => {
		const [error] = validateExternalActions("Human", input.turnId, {
			[externalActionId]: actionSpec,
		});
		if (error) throw new Error(error);
		const route = { ...input, externalActionId, spec: actionSpec };
		validateExternalActionPublishedInputTarget(route);
		const transition = resolveExternalActionRoute(route);
		const existingActionId = actionIdByTrigger.get(transition.trigger);
		if (existingActionId) {
			throw new Error(
				`Human turn '${input.turnId}' contains duplicate trigger '${transition.trigger}' across action '${existingActionId}' and external action '${externalActionId}'`,
			);
		}
		actionIdByTrigger.set(transition.trigger, externalActionId);
		return transition;
	});
}

function validateHappyPathConnectivity(input: ProcessGraphView): string[] {
	const errors: string[] = [];
	const happyPath = input.happyPath;
	if (!happyPath || happyPath.length < 2) {
		return errors;
	}
	const happyPathTurns = new Set<TurnId>(happyPath);
	for (let index = 0; index < happyPath.length - 1; index += 1) {
		const source = happyPath[index];
		const target = happyPath[index + 1];
		let connected = false;
		const visited = new Set<TurnId>([source]);
		const queue: TurnId[] = [source];
		while (queue.length > 0 && !connected) {
			const current = queue.shift() as TurnId;
			for (const transition of input.turns.get(current)?.transitions ?? []) {
				const next = transition.nextTurnId;
				if (next === undefined || !input.turns.has(next)) {
					continue;
				}
				if (next === target) {
					connected = true;
					break;
				}
				if (visited.has(next) || happyPathTurns.has(next)) {
					continue;
				}
				if (input.turns.get(next)?.turnType !== "human") {
					continue;
				}
				visited.add(next);
				queue.push(next);
			}
		}
		if (!connected) {
			errors.push(
				`happy path segment '${source}' -> '${target}' is not connected by declared transitions`,
			);
		}
	}
	return errors;
}

class DefinitionDiagnostics {
	readonly errors: string[] = [];

	constructor(private readonly processId: string) {}

	add(message: string, turnId?: TurnId): void {
		const context = `Process '${this.processId}'${turnId === undefined ? "" : `, turn '${turnId}'`}`;
		this.errors.push(`${context}: ${message}`);
	}

	record(error: unknown, turnId?: TurnId): void {
		if (error instanceof AggregateError) {
			for (const cause of error.errors) this.record(cause, turnId);
		} else {
			this.add(error instanceof Error ? error.message : String(error), turnId);
		}
	}

	capture<T>(inspect: () => T, turnId?: TurnId): T | undefined {
		try {
			return inspect();
		} catch (error) {
			this.record(error, turnId);
			return undefined;
		}
	}
}

// Siblings can be inspected independently; their dependent compilation cannot
// proceed until all of them are valid.
function compileDeclarations<TEntry, TResult>(
	entries: readonly TEntry[],
	compile: (entry: TEntry, index: number) => TResult,
): TResult[] {
	const results: TResult[] = [];
	const errors: unknown[] = [];
	for (const [index, entry] of entries.entries()) {
		try {
			results.push(compile(entry, index));
		} catch (error) {
			errors.push(error);
		}
	}
	if (errors.length > 0) {
		throw new AggregateError(
			errors,
			errors.map((error) => (error instanceof Error ? error.message : String(error))).join("; "),
		);
	}
	return results;
}

function indexDefinitions<T extends { id: string }>(
	kind: string,
	definitions: readonly T[],
	validate: (definition: T) => void,
): Map<string, T> {
	const byId = new Map<string, T>();
	for (const definition of definitions) {
		if (byId.has(definition.id))
			throw new Error(`${kind} '${definition.id}' is already registered`);
		validate(definition);
		byId.set(definition.id, definition);
	}
	return byId;
}

/** Compile the complete declaration once, without executing author callbacks. @internal */
export function compileProcess<TParams = unknown, TState = unknown>(
	input: ExtensionProcessDefinition<TParams, TState>,
): CompiledProcess<TParams, TState> {
	const { entry, alternateEntries = [], turns: turnDefinitionsById, server, worker } = input;
	const diagnostics = new DefinitionDiagnostics(input.id);
	if (!input.id?.trim()) diagnostics.add("must declare a non-empty id");
	if (!input.displayName?.trim()) diagnostics.add("must declare a display name");
	if (!input.paramsCodec || !input.stateCodec || typeof input.initialState !== "function")
		diagnostics.add("must declare paramsCodec, stateCodec, and initialState");
	for (const key of ["server", "worker", "ui", "launchers", "watchers"] as const) {
		const value = input[key];
		if (value === undefined) continue;
		const list = key === "launchers" || key === "watchers";
		if (list ? !Array.isArray(value) : !isUnknownRecord(value))
			diagnostics.add(`${key} must be declarative data (${list ? "array" : "object"})`);
	}
	diagnostics.capture(() => {
		if (input.modelRequirements !== undefined)
			assertValidModelRequirements(input.modelRequirements);
	});
	const turnEntries = Object.entries(turnDefinitionsById ?? {});
	const knownTurnIds = new Set(turnEntries.map(([turnId]) => turnId));
	if (turnEntries.length === 0) {
		diagnostics.add("must declare at least one turn");
	}
	const seenEntries = new Set<TurnId>();
	for (const turnId of [entry, ...alternateEntries]) {
		if (seenEntries.has(turnId)) {
			diagnostics.add(`declares duplicate entry turn '${turnId}'`);
		}
		if (!knownTurnIds.has(turnId)) {
			diagnostics.add(`entry turn '${turnId}' is not declared in turns`);
		}
		seenEntries.add(turnId);
	}

	let validHappyPath = true;
	if (input.happyPath) {
		const before = diagnostics.errors.length;
		if (input.happyPath.length === 0) {
			diagnostics.add("declares an empty happy path");
		}
		const seen = new Set<TurnId>();
		for (const turnId of input.happyPath) {
			if (!knownTurnIds.has(turnId)) {
				diagnostics.add(`happy path references undeclared turn '${turnId}'`);
			}
			if (seen.has(turnId)) {
				diagnostics.add(`happy path repeats turn '${turnId}'`);
			}
			seen.add(turnId);
		}
		if (input.happyPath.length > 0 && input.happyPath[0] !== input.entry) {
			diagnostics.add(`happy path must start at the entry turn '${input.entry}'`);
		}
		validHappyPath = before === diagnostics.errors.length;
	}

	const turns = new Map<TurnId, ProcessTurnBinding<TurnDefinition<TParams, TState>>>(
		turnEntries.map(([turnId, definition]) => [turnId, { definition, transitions: [] }]),
	);
	const actionUses = new Map<string, CompiledActionUse<TParams, TState>[]>();
	const workerTurns = new Map<TurnId, WorkerTurnHandler<TParams, TState>>(
		Object.entries(worker?.turns ?? {}),
	);
	const turnOutcomeHandlers = new Map<string, ServerTurnOutcomeHandler<TParams, TState>[]>();
	let validTurns = true;

	for (const [turnId, turnSpec] of turnEntries) {
		const errors = diagnostics.capture(() => {
			if ("modelRequirements" in turnSpec && turnSpec.modelRequirements !== undefined) {
				if (turnSpec.kind !== "llm")
					throw new Error(`Model requirements require an LLM turn: ${turnId}`);
				assertValidModelRequirements(turnSpec.modelRequirements);
			}
			return validateTurnDefinition(turnId, turnSpec);
		}, turnId);
		if (!errors || errors.length) {
			for (const error of errors ?? []) diagnostics.add(error, turnId);
			validTurns = false;
			continue;
		}
		try {
			const external =
				turnSpec.kind === "external"
					? turnSpec.transitions
					: Object.values(turnSpec.externalActions ?? {});
			for (const route of external) {
				const target = route.to ? input.turns[route.to] : undefined;
				if ((target?.kind === "llm" || target?.kind === "automatic") && !target.waitFor) {
					validTurns = false;
					diagnostics.add(
						`External transition from '${turnId}' to worker turn '${route.to}' requires .waitFor(...) on the target`,
						turnId,
					);
				}
			}
			if (turnSpec.kind === "human") {
				turns.set(
					turnId,
					compileHumanTurn({
						turnId,
						spec: turnSpec,
						knownTurnIds,
						turnDefinitionsById,
						actionUses,
					}),
				);
				continue;
			}
			if (turnSpec.kind === "external") {
				turns.set(turnId, {
					definition: turnSpec,
					transitions: compileExternalSourceTransitions({ turnId, spec: turnSpec, knownTurnIds }),
				});
				continue;
			}
			const externalTransitions = compileExternalActionTransitions({
				turnId,
				spec: turnSpec,
				knownTurnIds,
				turnDefinitionsById,
			});
			let transitions: readonly ProcessTurnTransition[];
			if (turnSpec.kind === "llm" && turnSpec.forEach) {
				transitions = compileMappedTurnTransitions({ turnId, spec: turnSpec, knownTurnIds });
			} else {
				const compiled = compileTurnOutcomeDefinitions({
					turnId,
					outcomes: turnSpec.outcomes,
					turnEnd: turnSpec.turnEnd,
					knownTurnIds,
				});
				transitions = compiled.transitions;
				if (compiled.effects.size || compiled.routings.size)
					turnOutcomeHandlers.set(turnId, [outcomeHandler(turnId, compiled)]);
			}
			turns.set(turnId, {
				definition: turnSpec,
				transitions: [...transitions, ...externalTransitions],
			});
			if (!workerTurns.has(turnId)) {
				workerTurns.set(turnId, async (run) => {
					if (turnSpec.kind === "llm") await run.turn(turnSpec);
					else await run.complete(await turnSpec.run(run.ctx));
				});
			}
		} catch (error) {
			validTurns = false;
			diagnostics.record(error, turnId);
		}
	}

	for (const [actionId, uses] of actionUses) {
		const [firstUse] = uses;
		for (const use of uses.slice(1)) {
			if (!areFormsEquivalent(firstUse.form, use.form)) {
				diagnostics.add(
					`Action '${actionId}' must use the same form on every turn that references it (first declared on '${firstUse.turnId}')`,
					use.turnId,
				);
			}
		}
	}

	const graphSource = {
		id: input.id,
		entryTurnId: entry,
		alternateEntryTurnIds: [...alternateEntries],
		happyPath: input.happyPath,
		turns,
	};
	const graph = diagnostics.capture(() => toProcessGraphView(graphSource));
	if (graph) {
		for (const error of validateProcessGraphProducts(graph)) diagnostics.add(error);
		if (validTurns && validHappyPath) {
			for (const error of validateHappyPathConnectivity(graph)) diagnostics.add(error);
		}
	}
	if (input.ui?.leafOutcome) {
		for (const error of validateProcessLeafOutcomeDefinition(input.ui.leafOutcome))
			diagnostics.add(error);
	}
	if (!graph || diagnostics.errors.length)
		throw new Error([...new Set(diagnostics.errors)].join("; "));

	for (const [turnId, handlers] of Object.entries(server?.turnOutcomeHandlers ?? {})) {
		const list = turnOutcomeHandlers.get(turnId) ?? [];
		turnOutcomeHandlers.set(turnId, list.concat(handlers));
	}
	const actions = indexDefinitions(
		"Process action",
		[...Array.from(actionUses, ([id, uses]) => humanAction(id, uses)), ...(server?.actions ?? [])],
		validateProcessActionDefinition,
	);
	return {
		...graphSource,
		displayName: input.displayName,
		paramsCodec: input.paramsCodec,
		stateCodec: input.stateCodec,
		initialState: input.initialState.bind(input),
		resolveStorageSize: input.resolveStorageSize?.bind(input),
		repositoryCredentials: input.repositoryCredentials?.bind(input),
		pinnedRepositoryCheckout: input.pinnedRepositoryCheckout?.bind(input),
		runtime: input.runtime,
		modelRequirements: input.modelRequirements,
		piConfig: input.piConfig,
		ui: input.ui,
		graph,
		workerTurns,
		server: { actions, turnOutcomeHandlers, cleanupHandlers: [...(server?.cleanupHandlers ?? [])] },
		launchers: indexDefinitions("Launcher", input.launchers ?? [], validateLauncherDefinition),
		watchers: indexDefinitions("Process watcher", input.watchers ?? [], validateWatcherDefinition),
	};
}

function validateProcessActionDefinition<TParams, TState>(
	value: ProcessActionDefinition<TParams, TState>,
): void {
	if (!value.plan && !value.execute) {
		throw new Error(
			`Process action '${value.id}' must declare plan(...) or side-effect execute(...)`,
		);
	}
	if (value.execute && !value.plan && value.executionMode !== "side_effect") {
		throw new Error(
			`Process action '${value.id}' with execute(...) must set executionMode: "side_effect"`,
		);
	}
	if (value.executionMode === "side_effect" && !value.execute) {
		throw new Error(
			`Process action '${value.id}' with executionMode: "side_effect" must declare execute(...)`,
		);
	}
	if (value.executionMode === "side_effect" && value.scheduling) {
		throw new Error(
			`Process action '${value.id}' with executionMode: "side_effect" cannot declare scheduling metadata`,
		);
	}
	const previewErrors = validateProcessActionPreviewDefinition(
		value.preview,
		`Process action '${value.id}' preview`,
	);
	if (previewErrors.length > 0) {
		throw new Error(previewErrors.join("; "));
	}
	const schedulingErrors = validateProcessActionSchedulingDefinition(
		value.scheduling,
		`Process action '${value.id}' scheduling`,
	);
	if (schedulingErrors.length > 0) {
		throw new Error(schedulingErrors.join("; "));
	}
}

function validateLauncherDefinition<TParams>(def: ProcessLauncherDefinition<TParams>): void {
	if (!def.id.trim()) {
		throw new Error("Launcher id is required");
	}
	if (!def.label.trim()) {
		throw new Error(`Launcher '${def.id}' must define a non-empty label`);
	}
	if (!def.description.trim()) {
		throw new Error(`Launcher '${def.id}' must define a non-empty description`);
	}
	if (def.visibility !== "ui") {
		throw new Error(`Launcher '${def.id}' has unsupported visibility`);
	}
	if (!def.ui) throw new Error(`UI launcher '${def.id}' must define a ui block`);
	if (
		!def.ui.card ||
		!def.ui.launchConfigSchema ||
		typeof def.ui.resolveLaunchConfig !== "function"
	)
		throw new Error(
			`UI launcher '${def.id}' requires card, launchConfigSchema, and resolveLaunchConfig`,
		);
}

function validateWatcherDefinition<TParams>(
	def: ProcessWatcherDefinition<TParams, unknown, unknown>,
): void {
	if (!def.id.trim()) {
		throw new Error("Process watcher id is required");
	}
	if (!def.label.trim()) {
		throw new Error(`Process watcher '${def.id}' must define a non-empty label`);
	}
	if (!def.description.trim()) {
		throw new Error(`Process watcher '${def.id}' must define a non-empty description`);
	}
	if (!def.source || def.source.id.trim() === "") {
		throw new Error(`Process watcher '${def.id}' must define a watcher source`);
	}
}

function humanAction<TParams, TState>(
	actionId: string,
	uses: readonly CompiledActionUse<TParams, TState>[],
): ProcessActionDefinition<TParams, TState> {
	const [firstUse] = uses;
	const form = firstUse.form;
	return {
		id: actionId,
		label: firstUse?.label ?? actionId,
		...(form ? { form } : {}),
		async plan(inputValue, ctx) {
			const turnId = ctx.process.selectedTurnId;
			const use = uses.find((candidate) => candidate.turnId === turnId);
			if (!use || !turnId) {
				throw new Error(
					`Action '${actionId}' is not available for selected turn '${String(turnId)}'`,
				);
			}
			const execution = {
				ctx: makeProcessServerRuntimeContext(ctx),
				input: inputValue,
				turnId,
				actionId,
			};
			const { routing } = use;
			let selectedBranchId: string | undefined;
			let route: NormalizedActionRoute;
			if (routing.kind === "branches") {
				selectedBranchId = await routing.choose(execution);
				if (!Object.hasOwn(routing.routes, selectedBranchId))
					throw new Error(
						`Action '${actionId}' on turn '${turnId}' selected unknown branch '${selectedBranchId}'`,
					);
				route = routing.routes[selectedBranchId];
			} else {
				route = routing.route;
			}
			const result = await use.effect?.(
				selectedBranchId === undefined ? execution : { ...execution, selectedBranchId },
			);
			const state = applyFormStateFields({
				form: use.form,
				inputValue,
				state: result?.state ?? ctx.state,
			});
			await applyProcessEffectPlan(ctx, state === undefined ? result : { ...result, state }, route);
		},
	};
}

function outcomeHandler<TParams, TState>(
	turnId: TurnId,
	{ effects, routings }: CompiledOutcomeHandlers<TParams, TState>,
): ServerTurnOutcomeHandler<TParams, TState> {
	return async (event, ctx) => {
		const effect = effects.get(event.outcome);
		const routing = routings.get(event.outcome);
		if (!effect && !routing) {
			return;
		}
		const execution = {
			ctx: makeProcessServerRuntimeContext(ctx),
			event,
			turnId,
			outcome: event.outcome,
		};
		const result = effect ? await effect(execution) : undefined;
		let route: NormalizedActionRoute | undefined;
		if (routing) {
			const branchId = await routing.choose({
				...execution,
				ctx: {
					...execution.ctx,
					state: result?.state !== undefined ? result.state : execution.ctx.state,
				},
			});
			route = Object.hasOwn(routing.routes, branchId) ? routing.routes[branchId] : undefined;
			if (!route) {
				throw new Error(
					`Turn '${turnId}' outcome '${event.outcome}' selected unknown branch '${branchId}'`,
				);
			}
		}
		await applyProcessEffectPlan(ctx, result, route);
	};
}

/** @public */
export function llmTurn<TParams = unknown, TState = unknown, TOutcome extends string = string>(
	input: Omit<LlmTurnDefinition<TOutcome, TParams, TState>, "kind">,
): LlmTurnDefinition<TOutcome, TParams, TState> {
	return {
		...input,
		kind: "llm",
	};
}

/** @internal */
export function automaticTurn<
	TParams = unknown,
	TState = unknown,
	TOutcome extends string = string,
>(
	input: Omit<AutomaticTurnDefinition<TOutcome, TParams, TState>, "kind">,
): AutomaticTurnDefinition<TOutcome, TParams, TState> {
	return {
		...input,
		kind: "automatic",
	};
}

/** @public */
export function humanTurn<TParams = unknown, TState = unknown>(
	input: Omit<HumanTurnDefinition<TParams, TState>, "kind">,
): HumanTurnDefinition<TParams, TState> {
	return {
		...input,
		kind: "human",
	};
}

/** @internal */
export function externalTurn<TParams = unknown, TState = unknown>(
	input: Omit<ExternalTurnDefinition<TParams, TState>, "kind">,
): ExternalTurnDefinition<TParams, TState> {
	return {
		...input,
		kind: "external",
	};
}

/** Queue a revision instruction after validating its form field. @internal */
export function revisionAction<TParams = unknown, TState = unknown>(
	spec: ProcessHumanTurnActionSpec<TParams, TState> & {
		queueTarget?: ProcessInputTarget;
		queueSource?: InputSource;
		queueKind?: InputKind;
		messageFieldId?: string;
		missingMessageError?: string;
	},
): ProcessHumanTurnActionSpec<TParams, TState> {
	const {
		messageFieldId = "message",
		missingMessageError,
		queueTarget,
		queueSource = "action_prompt",
		queueKind = "instruction",
		effect,
		...action
	} = spec;
	return {
		...action,
		async effect(execution) {
			const value = execution.input[messageFieldId];
			const bodyMarkdown = typeof value === "string" ? value.trim() : "";
			if (!bodyMarkdown) throw new Error(missingMessageError ?? `${messageFieldId} is required`);
			const plan = await effect?.(execution);
			return {
				...plan,
				queueInput: [
					...(plan?.queueInput ?? []),
					{
						source: queueSource,
						kind: queueKind,
						...(queueTarget && { target: queueTarget }),
						bodyMarkdown,
					},
				],
			};
		},
	};
}
