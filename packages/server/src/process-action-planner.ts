import {
	type Actor,
	type ProcessInstance,
	type ProcessProject,
	toErrorMessage,
} from "@leitwerk-dev/domain";
import {
	isLlmTurnDefinition,
	type ProcessActionDefinition,
	type ProcessActionExecutionSource,
} from "@leitwerk-dev/process-sdk";
import { parseProcessActionInput } from "./process-action-input-validation.js";
import type { ProcessActionRegistry, ResolvedTurnScopedAction } from "./process-action-registry.js";
import { Mutation } from "./process-engine/mutation.js";
import { createProcessPlan } from "./process-engine/transitions.js";
import type { ProcessGraphRegistry } from "./process-graph.js";
import type { TurnRecordMarkdownLookup } from "./turn-result-markdown.js";

interface PlannedProcessActionSuccess {
	ok: true;
	action: ProcessActionDefinition;
	actionLabel: string;
	resolvedTurnAction: ResolvedTurnScopedAction | null;
	mutation: Mutation;
	candidateProcess: ProcessInstance;
}

export interface PlannedProcessActionFailure {
	ok: false;
	code: "action_not_found" | "action_not_visible" | "invalid_action_input" | "action_failed";
	error: string;
}

export type PlannedProcessActionResult = PlannedProcessActionSuccess | PlannedProcessActionFailure;

interface ActionPlanInput {
	processGraphs: ProcessGraphRegistry;
	processActionRegistry: Pick<
		ProcessActionRegistry,
		"resolveAction" | "resolveContextData" | "getTurnDefinition"
	>;
	process: ProcessInstance;
	projects: readonly ProcessProject[];
	turnRecords: TurnRecordMarkdownLookup;
	actionId: string;
	actionInput: Record<string, unknown>;
	actionSource?: ProcessActionExecutionSource;
	actor?: Actor;
	purpose?: "execute" | "preview";
	nextTurnModelProfileId?: string | null;
}
export async function preflightScheduledActionRequest(
	input: Omit<ActionPlanInput, "purpose" | "actionSource">,
) {
	const resolved = input.processActionRegistry.resolveAction(
		input.process,
		input.actionId,
		"scheduled",
	);
	if (resolved && !resolved.summary.supportsScheduling) {
		return {
			ok: false,
			code: "action_not_schedulable",
			error: `Action '${input.actionId}' does not support scheduling`,
		} as const;
	}
	return planResolvedAction({ ...input, purpose: "preview" }, resolved);
}

export function planProcessAction(input: ActionPlanInput) {
	const resolved = input.processActionRegistry.resolveAction(
		input.process,
		input.actionId,
		input.actionSource,
	);
	return planResolvedAction(input, resolved);
}

async function planResolvedAction(
	input: ActionPlanInput,
	resolved: ReturnType<ProcessActionRegistry["resolveAction"]>,
): Promise<PlannedProcessActionResult> {
	const purpose = input.purpose ?? "execute";
	if (!resolved) {
		return {
			ok: false,
			code: "action_not_found",
			error: `Action '${input.actionId}' not found`,
		};
	}

	const available =
		purpose === "preview" && input.actionSource === "scheduled"
			? resolved.summary.supportsScheduling
			: resolved.visible;
	if (!available) {
		return {
			ok: false,
			code: "action_not_visible",
			error: `Action '${input.actionId}' is not available in the current state`,
		};
	}
	const { action, resolvedTurnAction } = resolved;
	const parsed = parseProcessActionInput(action, input.actionInput);
	if (!parsed.ok) return parsed;

	const failed = (error: string) => ({ ok: false, code: "action_failed", error }) as const;
	if (!action.plan && input.nextTurnModelProfileId !== undefined)
		return failed("Next-turn model override is only available for actions that declare plan(...)");
	const execute =
		action.plan ??
		(purpose === "execute" && action.executionMode === "side_effect" ? action.execute : undefined);
	if (!execute)
		return failed(
			purpose !== "execute"
				? `Action '${action.id}' does not declare a pure plan(...) hook`
				: `Action '${action.id}' does not declare plan(...) or side-effect execute(...)`,
		);
	const contextData = input.processActionRegistry.resolveContextData(
		input.process.processId,
		input.process,
	);
	const mutation = new Mutation(input.process);
	const plan = createProcessPlan(
		mutation,
		{ ...input, ...contextData },
		{ kind: "action", actor: input.actor },
	);
	try {
		await execute(parsed.input, plan.context);
	} catch (error) {
		return failed(toErrorMessage(error));
	}
	const failure = plan.finish();
	if (failure) return failed(failure.message);
	const candidateProcess = mutation.process;
	if (input.nextTurnModelProfileId !== undefined) {
		const turnId = candidateProcess.selectedTurnId;
		const target = turnId
			? input.processActionRegistry.getTurnDefinition(input.process.processId, turnId)
			: undefined;
		if (!target || !isLlmTurnDefinition(target)) {
			// A saved action can change destination. Its old override is no longer
			// executable, so the scheduler must not retry it as a transient hook failure.
			return {
				ok: false,
				code: input.actionSource === "scheduled" ? "action_not_visible" : "action_failed",
				error: "Next-turn model override is only available when the action selects an LLM turn",
			};
		}
	}
	return {
		ok: true,
		action,
		actionLabel: action.label,
		resolvedTurnAction,
		mutation,
		candidateProcess,
	};
}
