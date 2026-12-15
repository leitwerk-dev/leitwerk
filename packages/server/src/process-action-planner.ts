import {
	type Actor,
	type ProcessInstance,
	type ProcessProject,
	toErrorMessage,
} from "@leitwerk-dev/domain";
import type { ProcessActionExecutionSource } from "@leitwerk-dev/process-sdk";
import { validateProcessActionInput } from "./process-action-input-validation.js";
import type { ProcessActionRegistry, ResolvedTurnScopedAction } from "./process-action-registry.js";
import { Mutation } from "./process-engine/mutation.js";
import { createProcessPlan } from "./process-engine/transitions.js";
import type { ProcessGraphRegistry } from "./process-graph.js";
import type { TurnRecordMarkdownLookup } from "./turn-result-markdown.js";

interface PlannedProcessActionSuccess {
	ok: true;
	action: NonNullable<ReturnType<ProcessActionRegistry["getAction"]>>;
	actionLabel: string;
	resolvedTurnAction: ResolvedTurnScopedAction | null;
	mutation: Mutation;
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
	actor?: Actor;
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

	const failed = (error: string) => ({ ok: false, code: "action_failed", error }) as const;
	const execute =
		action.plan ??
		(!input.requirePurePlan && action.executionMode === "side_effect" ? action.execute : undefined);
	if (!execute)
		return failed(
			input.requirePurePlan
				? `Action '${action.id}' does not declare a pure plan(...) hook`
				: `Action '${action.id}' does not declare plan(...) or side-effect execute(...)`,
		);
	const mutation = new Mutation(input.process);
	const plan = createProcessPlan(
		mutation,
		{ ...input, ...contextData },
		{ kind: "action", actor: input.actor },
	);
	try {
		await execute(input.actionInput, plan.context);
	} catch (error) {
		return failed(toErrorMessage(error));
	}
	const failure = plan.finish();
	if (failure) return failed(failure.message);
	const candidateProcess = mutation.process;
	return {
		ok: true,
		action,
		actionLabel: visibleAction?.label ?? action.label,
		resolvedTurnAction,
		mutation,
		candidateProcess,
		candidateSelectedTurnId: candidateProcess.selectedTurnId,
	};
}
