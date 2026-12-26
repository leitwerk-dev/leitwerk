import type {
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
	ProcessSnapshotContext,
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
	routeTargetCount,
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
	OutcomeToolSpec,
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
	type: ProcessEventName;
	data: unknown;
};

/** @public */
type ProcessQueuedInput = Parameters<ServerProcessContext["queueInput"]>[0];

/** @public */
type MaybePromise<T> = T | Promise<T>;

/** @public */
export type StaticRouteTarget = {
	choose?: never;
	branches?: never;
	to?: TurnId;
	complete?: boolean;
	lifecycleStatus?: ProcessTurnTerminalLifecycleStatus;
};

type NormalizedRouteTarget = {
	nextTurnId?: TurnId;
	lifecycleStatus?: ProcessTurnTerminalLifecycleStatus;
};

type NormalizedActionRoute = NormalizedRouteTarget & {
	trigger: string;
};

/** An outcome-tool submission awaiting acceptance. @public */
export interface LlmOutcomeSubmission {
	outcome: string;
	params: Record<string, unknown>;
}

/** @public */
export interface LlmTurnPreparationContext<TParams = unknown, TState = unknown>
	extends WorkerProcessContext<TParams, TState> {
	callIntegrationTool(name: string, args: Record<string, unknown>): Promise<unknown>;
	reportProgress(report: TurnProgressReport): void;
}

/** @public */
export interface ProcessServerRuntimeContext<TParams = unknown, TState = unknown>
	extends ProcessSnapshotContext<TParams, TState> {
	/** @internal */
	readSemanticTurnResultMarkdown(ref: ProcessSemanticEntryRefKey): string | null;
	/** @internal */
	readProductTurnResultMarkdown(productName: string): string | null;
	/** @internal */
	reportProgress?(report: TurnProgressReport): void;
}

/** @internal */
export interface ProcessBroadcastEffect {
	type: string;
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
	state?: TState;
	/** @internal */
	emit?: readonly ProcessEmittedEvent[];
	queueInput?: readonly ProcessQueuedInput[];
}

/** @public */
export interface ProcessActionExecution<TParams = unknown, TState = unknown> {
	readonly ctx: ProcessServerRuntimeContext<TParams, TState>;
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
	readonly ctx: ProcessServerRuntimeContext<TParams, TState>;
	readonly event: ProcessTurnOutcomeEvent;
	readonly turnId: TurnId;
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

/** @public */
export type ProcessOutcomeBranchSelector<TParams = unknown, TState = unknown> = (
	input: ProcessOutcomeExecution<TParams, TState>,
) => MaybePromise<string>;

/** Branch route and display metadata for state-routed outcomes. @public */
export interface ProcessOutcomeBranchSpec extends StaticRouteTarget {
	trigger?: string;
	/** Display name for the branch condition in the workflow graph. @public */
	label?: string;
	/** Explains the condition without evaluating runtime state. @public */
	description?: string;
}

/** @internal */
export interface ProcessActionExternalTrigger {
	id: string;
	label: string;
	description: string;
}

/** @public */
export interface ExternalActionInputPublication {
	productName: string;
	inputField: string;
}

/** @public */
export interface ProcessHumanTurnExternalActionSpec<
	TParams = unknown,
	TState = unknown,
	TEvent = unknown,
	TInput extends Record<string, unknown> = Record<string, unknown>,
> extends StaticRouteTarget {
	id: string;
	source: ExternalActionSource<TParams, TState, TEvent, TInput>;
	/** Arms and exposes this action only when the current process snapshot matches. @public */
	when?: (ctx: ExternalSourceResolveContext<TParams, TState>) => boolean;
	label?: string;
	description?: string;
	publishInput?: ExternalActionInputPublication;
	effect?: ExternalSourceEffect<TParams, TState, TEvent, TInput>;
}

/** @public */
export interface ProcessActionBranchSpec extends StaticRouteTarget {
	trigger?: string;
}

/** @public */
type BranchingActionRouting<TParams, TState> = {
	branches: Record<string, ProcessActionBranchSpec>;
	choose: ProcessActionBranchSelector<TParams, TState>;
};

/** @public */
interface BaseActionSpec<TParams, TState> {
	label: string;
	description?: string;
	form?: FormDefinition;
	preview?: ProcessActionPreviewDefinition;
	schedulable?: boolean;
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
} & (ProcessActionBranchSpec | BranchingActionRouting<TParams, TState>);

/** Pure inputs for resolving a tool contract before worker preparation. @public */
export interface OutcomeParameterContext<TParams = unknown, TState = unknown> {
	readonly params: TParams;
	readonly state: TState;
}

/** @public */
interface ProcessToolOutcomeBaseSpec<TParams = unknown, TState = unknown> extends OutcomeToolSpec {
	/** Resolve parameters synchronously from captured process data. @public */
	resolveParameters?: (
		ctx: OutcomeParameterContext<TParams, TState>,
	) => Record<string, OutcomeToolParameterSpec>;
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
				branches: Record<string, ProcessOutcomeBranchSpec>;
				choose: ProcessOutcomeBranchSelector<TParams, TState>;
		  }
	);
/** @public */
export type HumanTurnOperatorAttention = "required" | "passive";

/** @public */
export interface HumanTurnDefinition<TParams = unknown, TState = unknown> {
	kind: "human";
	description: string;
	/** Named product rendered as the subject of this human review turn. @public */
	reviewProduct?: string;
	/** @internal */
	reviewSemanticRef?: ProcessSemanticEntryRefKey;
	/** Controls whether entering this turn should raise an action-required toast. @public */
	operatorAttention?: HumanTurnOperatorAttention;
	/** @internal */
	notesFields?: readonly HumanTurnNotesField[];
	/** @internal */
	commentary?: string;
	actions: Record<string, ProcessHumanTurnActionSpec<TParams, TState>>;
	externalActions?: Record<string, ProcessHumanTurnExternalActionSpec<TParams, TState>>;
}

/** @public */
export interface ProcessTurnEndSpec<
	TParams = unknown,
	TState = unknown,
	TOutcome extends string = string,
> extends StaticRouteTarget {
	outcome: TOutcome;
	params?: Record<string, unknown>;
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
	kind: "llm";
	description: string;
	/** Server-side entry condition, evaluated before worker allocation. @public */
	waitFor?: TurnWaitPredicate<TParams, TState>;
	/** External events armed while this LLM turn is selected and waiting. @public */
	externalActions?: Record<string, ProcessHumanTurnExternalActionSpec<TParams, TState>>;
	/** Operator recovery actions exposed when this turn is parked in `error`. @public */
	errorActions?: Record<
		string,
		ProcessHumanTurnActionSpec<TParams, TState> extends infer Spec
			? Spec extends unknown
				? Omit<Spec, "form" | "externalTriggers" | "schedulable">
				: never
			: never
	>;
	/** Code-defined model policy purpose. Purpose selections cannot be overridden per launch/action. @internal */
	modelPurpose?: LlmModelPurpose;
	/** Static restrictions applied in addition to process and operator policy. @public */
	modelRequirements?: import("@leitwerk-dev/protocol").ModelRequirements;
	/** Extension-defined scoped settings consumed by this turn. @public */
	executionPurpose?: string;
	/** Built-in Pi tools active while this turn runs. @public */
	availableTools: readonly PiBuiltInToolName[];
	/** Server-owned integration tools proxied over authenticated worker IPC. @public */
	integrationTools?: readonly string[];
	/** Resolve a constrained tool set from validated durable process data at turn start. @public */
	resolveIntegrationTools?: (params: TParams, state: TState) => readonly string[];
	/** Opt in to the durable, operator-facing ask_questions custom tool. @public */
	askQuestions?: boolean;
	/** Constrain questions using captured process data and completed preparation before prompting. @public */
	resolveAskQuestions?: (ctx: WorkerProcessContext<TParams, TState>) => boolean;
	/** Deterministic worker preparation that must complete before Pi is prompted. @public */
	prepare?(ctx: LlmTurnPreparationContext<TParams, TState>): MaybePromise<unknown>;
	/** Return actionable errors before an outcome is accepted; no durable effects. @public */
	validateOutcome?(
		ctx: LlmTurnPreparationContext<TParams, TState>,
		outcome: LlmOutcomeSubmission,
	): MaybePromise<readonly string[]>;
	completionMode?: TurnCompletionMode;
	branchType: TurnBranchType;
	context: TurnContextMode;
	startFrom?: ProcessTurnStartSelection;
	restorePrimaryLeafAfterTurn?: boolean;
	prompt(ctx: WorkerProcessContext<TParams, TState>): string | Promise<string>;
	outcomes?: Partial<Record<TOutcome, ProcessToolOutcomeSpec<TParams, TState>>>;
	turnEnd?: ProcessTurnEndSpec<TParams, TState, TOutcome>;
	turnResultMarkdown?: TurnResultMarkdownBehavior;
	/** @internal */
	reviewSemanticRef?: ProcessSemanticEntryRefKey;
	/** @internal */
	resultSemanticRef?: ProcessSemanticEntryRefKey;
	publishedProduct?: string;
	consumedProducts?: readonly string[];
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
	kind: "automatic";
	description: string;
	/** Server-side entry condition, evaluated before worker allocation. @public */
	waitFor?: TurnWaitPredicate<TParams, TState>;
	/** Server-owned integration tools callable by this deterministic worker turn. @public */
	integrationTools?: readonly string[];
	/** External events armed while this automatic turn is selected and waiting. @public */
	externalActions?: Record<string, ProcessHumanTurnExternalActionSpec<TParams, TState>>;
	outcomes?: Partial<
		Record<TOutcome, ProcessToolOutcomeSpec<TParams, TState> & { resolveParameters?: never }>
	>;
	turnEnd?: ProcessTurnEndSpec<TParams, TState, TOutcome>;
	/** @internal */
	reviewSemanticRef?: ProcessSemanticEntryRefKey;
	run(
		ctx: WorkerProcessContext<TParams, TState>,
	): Promise<WorkerCompleteInput<TOutcome>> | WorkerCompleteInput<TOutcome>;
}

/** @public */
export interface ExternalSourceTransition<
	TParams = unknown,
	TState = unknown,
	TEvent = unknown,
	TInput extends Record<string, unknown> = Record<string, unknown>,
> extends StaticRouteTarget {
	source: ExternalActionSource<TParams, TState, TEvent, TInput>;
	effect?: ExternalSourceEffect<TParams, TState, TEvent, TInput>;
}

/** @public */
export interface ExternalTurnDefinition<TParams = unknown, TState = unknown> {
	kind: "external";
	description: string;
	routes: readonly ExternalSourceTransition<TParams, TState>[];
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
	if (routeTargetCount(target) !== 1) {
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
	if ("branches" in target || "choose" in target) {
		throw new Error(
			`Turn '${turnId}' outcome '${outcome}' must compile state routing before a static transition`,
		);
	}
	if (!routeTargetCount(target)) {
		return { nextTurnId: turnId };
	}
	return normalizeStaticRouteTarget(`Turn '${turnId}' outcome '${outcome}'`, target, knownTurnIds);
}

type CompiledOutcomeRouting<TParams, TState> = {
	routes: Readonly<Record<string, NormalizedActionRoute>>;
	choose: ProcessOutcomeBranchSelector<TParams, TState>;
};

function hasBranches<T extends object>(
	spec: T,
	context: string,
): spec is Extract<T, { branches: unknown }> {
	if ("branches" in spec) return true;
	if ("choose" in spec) throw new Error(`${context} must declare branches with choose`);
	return false;
}

function compileBranchRoutes(
	context: string,
	spec: { branches: Record<string, ProcessActionBranchSpec>; choose: unknown },
	knownTurnIds: ReadonlySet<TurnId>,
): Record<string, NormalizedActionRoute> {
	if ("to" in spec || "complete" in spec || "lifecycleStatus" in spec)
		throw new Error(`${context} cannot combine branches with a static target`);
	if (typeof spec.choose !== "function") throw new Error(`${context} must declare choose`);
	const entries = Object.entries(spec.branches);
	if (entries.length === 0) throw new Error(`${context} must declare at least one branch`);
	const usedTriggers = new Set<string>();
	return Object.fromEntries(
		compileDeclarations(entries, ([branchId, branchSpec]) => {
			if (branchId.trim() === "") throw new Error(`${context} contains an empty branch id`);
			const target = normalizeStaticRouteTarget(
				`${context} branch '${branchId}'`,
				branchSpec,
				knownTurnIds,
			);
			const trigger = branchSpec.trigger ?? branchId;
			if (usedTriggers.has(trigger))
				throw new Error(`${context} contains duplicate branch trigger '${trigger}'`);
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
	const context = `Action '${input.actionId}' on turn '${input.turnId}'`;
	if (hasBranches(input.spec, context)) {
		const routes = compileBranchRoutes(context, input.spec, input.knownTurnIds);
		return {
			routing: {
				kind: "branches",
				routes,
				choose: input.spec.choose,
			},
			transitions: Object.values(routes),
		};
	}
	const target = normalizeStaticRouteTarget(context, input.spec, input.knownTurnIds);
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
	return compileDeclarations(input.spec.routes, (transition, index) => {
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
		const context = `Turn '${input.turnId}' outcome '${outcome}'`;
		if (hasBranches(spec, context)) {
			const routes = compileBranchRoutes(context, spec, input.knownTurnIds);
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

function validateActionPrimaryPrompt(
	turnId: TurnId,
	actionId: string,
	action: { form?: FormDefinition },
	turnKindLabel = "Human",
): void {
	const fields = action.form?.fields ?? [];
	const textualFields = fields.filter(
		(field) => field.kind === "text" || field.kind === "textarea",
	);
	const primaryPrompts = fields.filter((field) => field.primaryPrompt);
	if (primaryPrompts.some((field) => field.kind !== "text" && field.kind !== "textarea")) {
		throw new Error(
			`${turnKindLabel} turn '${turnId}' action '${actionId}' primary prompt must be a text or textarea field`,
		);
	}
	if (primaryPrompts.length > 1) {
		throw new Error(
			`${turnKindLabel} turn '${turnId}' action '${actionId}' must declare at most one primary prompt`,
		);
	}
	if (textualFields.length > 0 && primaryPrompts.length === 0) {
		throw new Error(
			`${turnKindLabel} turn '${turnId}' action '${actionId}' with textual fields must declare a primary prompt`,
		);
	}
}

function compileDeclaredTurnActions<TParams, TState>(input: {
	turnId: TurnId;
	actions: Record<string, ProcessHumanTurnActionSpec<TParams, TState>>;
	knownTurnIds: ReadonlySet<TurnId>;
	actionUses: Map<string, CompiledActionUse<TParams, TState>[]>;
	actionIdByTrigger?: Map<string, string>;
	turnKindLabel?: string;
}): {
	actions: HumanTurnActionView[];
	externalTriggers: HumanTurnExternalTrigger[];
	transitions: ProcessTurnTransition[];
} {
	const actions: HumanTurnActionView[] = [];
	const externalTriggers: HumanTurnExternalTrigger[] = [];
	const transitions: ProcessTurnTransition[] = [];
	const actionIdByTrigger = input.actionIdByTrigger ?? new Map<string, string>();
	compileDeclarations(Object.entries(input.actions), ([actionId, actionSpec]) => {
		validateActionPrimaryPrompt(input.turnId, actionId, actionSpec, input.turnKindLabel);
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
					`Turn '${input.turnId}' contains duplicate action trigger '${transition.trigger}' across actions '${existingActionId}' and '${actionId}'`,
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
	return { actions, externalTriggers, transitions };
}

function compileHumanTurn<TParams, TState>(input: {
	turnId: TurnId;
	spec: HumanTurnDefinition<TParams, TState>;
	knownTurnIds: ReadonlySet<TurnId>;
	turnDefinitionsById: TurnDefinitionRecord<TParams, TState>;
	actionUses: Map<string, CompiledActionUse<TParams, TState>[]>;
}): ProcessTurnBinding<HumanTurnDefinition<TParams, TState>> {
	const actionIdByTrigger = new Map<string, string>();
	const { actions, externalTriggers, transitions } = compileDeclaredTurnActions({
		turnId: input.turnId,
		actions: input.spec.actions,
		knownTurnIds: input.knownTurnIds,
		actionUses: input.actionUses,
		actionIdByTrigger,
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
	return compileDeclarations(
		Object.entries(input.spec.externalActions ?? {}),
		([externalActionId, action]) => {
			const context = `Turn '${input.turnId}' external action '${externalActionId}'`;
			const target = normalizeStaticRouteTarget(context, action, input.knownTurnIds);
			const trigger = getExternalActionTransitionTrigger({ externalActionId });
			const existing = actionIdByTrigger.get(trigger);
			if (existing)
				throw new Error(`${context} duplicates trigger '${trigger}' of action '${existing}'`);
			if (action.publishInput) {
				const { productName } = action.publishInput;
				const consumer = target.nextTurnId && input.turnDefinitionsById[target.nextTurnId];
				const publication = `${context} publishes input '${productName}' but target turn '${target.nextTurnId}'`;
				if (!consumer || consumer.kind !== "llm")
					throw new Error(`${publication} is not an LLM turn`);
				if (
					!consumer.consumedProducts?.includes(productName) &&
					!consumer.optionalConsumedProducts?.includes(productName)
				)
					throw new Error(`${publication} does not consume it`);
			}
			return { ...target, trigger };
		},
	);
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
					? turnSpec.routes
					: Object.values(turnSpec.externalActions ?? {});
			for (const route of external) {
				const target = route.to ? input.turns[route.to] : undefined;
				if ((target?.kind === "llm" || target?.kind === "automatic") && !target.waitFor) {
					validTurns = false;
					diagnostics.add(
						`External transition from '${turnId}' to worker turn '${route.to}' requires waitFor on the target`,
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
			const actionIdByTrigger = new Map<string, string>();
			for (const transition of [...transitions, ...externalTransitions]) {
				if (transition.trigger)
					actionIdByTrigger.set(
						transition.trigger,
						transition.outcome
							? `outcome '${transition.outcome}'`
							: `transition '${transition.trigger}'`,
					);
			}
			const compiledErrorActions =
				turnSpec.kind === "llm" && turnSpec.errorActions
					? compileDeclaredTurnActions({
							turnId,
							actions: turnSpec.errorActions,
							knownTurnIds,
							actionUses,
							actionIdByTrigger,
							turnKindLabel: "LLM",
						})
					: null;
			turns.set(turnId, {
				definition: turnSpec,
				transitions: [
					...transitions,
					...externalTransitions,
					...(compiledErrorActions?.transitions ?? []),
				],
				...(compiledErrorActions?.actions.length
					? { errorActions: compiledErrorActions.actions }
					: {}),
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
