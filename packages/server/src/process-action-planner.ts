import type { ProcessInstance, ProcessProject } from "@leitwerk-dev/domain";
import type {
	ProcessActionDefinition,
	ProcessActionExecutionSource,
	ServerProcessContext,
} from "@leitwerk-dev/process-sdk";
import { validateProcessActionInput } from "./process-action-input-validation.js";
import type {
	ProcessActionRegistry,
	ResolvedTurnScopedAction,
	VisibleProcessActionSummary,
} from "./process-action-registry.js";
import {
	buildServerTransitionWrites,
	createProcessPlanCollector,
} from "./process-engine/transitions.js";
import {
	appendProcessEffects,
	createWrites,
	isWriteBuildFailure,
	mergeWrites,
	type Writes,
} from "./process-engine/writes.js";
import type { ProcessGraphRegistry } from "./process-graph.js";
import { validateQueuedProcessInput } from "./process-input-dispatch.js";
import type { TurnRecordMarkdownLookup } from "./turn-result-markdown.js";

export interface ProcessActionPlanningFailure {
	ok: false;
	code: "action_not_visible" | "action_failed";
	error: string;
}

export type ProcessActionPlanningResult = Writes | ProcessActionPlanningFailure;

export interface ProcessActionPlanningInput<TParams = unknown, TState = unknown> {
	process: ProcessInstance;
	projects: ServerProcessContext<TParams, TState>["projects"];
	params: TParams;
	state: TState;
	turnRecords: TurnRecordMarkdownLookup;
	processGraphs: ProcessGraphRegistry;
	action: ProcessActionDefinition<TParams, TState>;
	input: Record<string, unknown>;
	isVisible: boolean;
}

async function collectActionPlan<TParams, TState>(
	input: ProcessActionPlanningInput<TParams, TState>,
	requirePurePlan: boolean,
): Promise<ProcessActionPlanningResult> {
	const action = input.action;
	const execute =
		action.plan ??
		(!requirePurePlan && action.executionMode === "side_effect" ? action.execute : undefined);
	if (!execute) {
		return {
			ok: false,
			code: "action_failed",
			error: requirePurePlan
				? `Action '${action.id}' does not declare a pure plan(...) hook`
				: `Action '${action.id}' does not declare plan(...) or side-effect execute(...)`,
		};
	}
	if (!input.isVisible) {
		return {
			ok: false,
			code: "action_not_visible",
			error: `Action '${input.action.id}' is not available in the current state`,
		};
	}

	const plan = createProcessPlanCollector(input);
	try {
		await execute(input.input, plan.context);
	} catch (error) {
		return {
			ok: false,
			code: "action_failed",
			error: error instanceof Error ? error.message : String(error),
		};
	}

	for (const queuedInput of plan.queuedInputs) {
		const validationError = validateQueuedProcessInput(queuedInput);
		if (validationError) {
			return {
				ok: false,
				code: "action_failed",
				error: validationError,
			};
		}
	}

	const baseWrites = createWrites({
		queuedInputs: plan.queuedInputs,
		extensionEvents: plan.emittedEvents,
	});
	for (const effects of plan.lifecycleEffects) {
		appendProcessEffects(baseWrites, { ...input.process, ...baseWrites.processPatch }, effects);
	}

	const transitionRequest = plan.transitionRequest;
	const transitionWrites = transitionRequest
		? buildServerTransitionWrites(input.processGraphs, input.process, transitionRequest)
		: createWrites();
	if (isWriteBuildFailure(transitionWrites)) {
		return {
			ok: false,
			code: "action_failed",
			error: transitionWrites.message,
		};
	}

	return mergeWrites(baseWrites, transitionWrites);
}

export function collectProcessActionPlan<TParams = unknown, TState = unknown>(
	input: ProcessActionPlanningInput<TParams, TState>,
): Promise<ProcessActionPlanningResult> {
	return collectActionPlan(input, false);
}

export function collectPureProcessActionPlan<TParams = unknown, TState = unknown>(
	input: ProcessActionPlanningInput<TParams, TState>,
): Promise<ProcessActionPlanningResult> {
	return collectActionPlan(input, true);
}

export interface PlannedProcessActionSuccess {
	ok: true;
	action: NonNullable<ReturnType<ProcessActionRegistry["getAction"]>>;
	actionLabel: string;
	visibleAction: VisibleProcessActionSummary | null;
	resolvedTurnAction: ResolvedTurnScopedAction | null;
	writes: Writes;
	candidateProcess: ProcessInstance;
	candidateSelectedTurnId: string | null;
}

export interface PlannedProcessActionFailure {
	ok: false;
	code: "action_not_found" | "action_not_visible" | "invalid_action_input" | "action_failed";
	error: string;
}

export type PlannedProcessActionResult = PlannedProcessActionSuccess | PlannedProcessActionFailure;

export async function planProcessAction(input: {
	processGraphs: ProcessGraphRegistry;
	processActionRegistry: Pick<
		ProcessActionRegistry,
		| "getAction"
		| "isTurnScopedAction"
		| "listVisibleActions"
		| "resolveContextData"
		| "resolveTurnScopedAction"
	>;
	process: ProcessInstance;
	projects: readonly ProcessProject[];
	turnRecords: TurnRecordMarkdownLookup;
	actionId: string;
	actionInput: Record<string, unknown>;
	actionSource?: ProcessActionExecutionSource;
	allowHiddenTurnScopedAction?: boolean;
	requirePurePlan?: boolean;
}): Promise<PlannedProcessActionResult> {
	const action = input.processActionRegistry.getAction(input.process.processId, input.actionId);
	if (!action) {
		return {
			ok: false,
			code: "action_not_found",
			error: `Action '${input.actionId}' not found`,
		};
	}

	const inputValidation = validateProcessActionInput(action, input.actionInput);
	if (inputValidation) {
		return inputValidation;
	}

	const contextData = input.processActionRegistry.resolveContextData(
		input.process.processId,
		input.process,
	);
	const visibleAction = input.processActionRegistry
		.listVisibleActions(input.process.processId, input.process)
		.find((candidate) => candidate.id === input.actionId);
	const actionSource = input.actionSource ?? "ui";
	const resolvedTurnAction = input.processActionRegistry.resolveTurnScopedAction(
		input.process.processId,
		input.process,
		input.actionId,
		actionSource,
	);
	const isTurnScopedAction = input.processActionRegistry.isTurnScopedAction(
		input.process.processId,
		input.actionId,
	);
	const isVisible =
		actionSource === "external"
			? resolvedTurnAction !== null || !isTurnScopedAction
			: visibleAction !== undefined ||
				!isTurnScopedAction ||
				input.allowHiddenTurnScopedAction === true;
	if (!isVisible) {
		return {
			ok: false,
			code: "action_not_visible",
			error: `Action '${input.actionId}' is not available in the current state`,
		};
	}

	const planned = input.requirePurePlan
		? await collectPureProcessActionPlan({
				process: input.process,
				projects: input.projects,
				params: contextData.params,
				state: contextData.state,
				turnRecords: input.turnRecords,
				processGraphs: input.processGraphs,
				action,
				input: input.actionInput,
				isVisible: true,
			})
		: await collectProcessActionPlan({
				process: input.process,
				projects: input.projects,
				params: contextData.params,
				state: contextData.state,
				turnRecords: input.turnRecords,
				processGraphs: input.processGraphs,
				action,
				input: input.actionInput,
				isVisible: true,
			});
	if ("ok" in planned) {
		return planned;
	}

	const candidateProcess: ProcessInstance = {
		...input.process,
		...planned.processPatch,
	};
	const candidateSelectedTurnId =
		planned.processPatch.selectedTurnId !== undefined
			? planned.processPatch.selectedTurnId
			: input.process.selectedTurnId;
	return {
		ok: true,
		action,
		actionLabel: visibleAction?.label ?? action.label,
		visibleAction: visibleAction ?? null,
		resolvedTurnAction,
		writes: planned,
		candidateProcess,
		candidateSelectedTurnId,
	};
}
