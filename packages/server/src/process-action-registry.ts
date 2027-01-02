import type {
	ProcessInstance,
	ProcessProject,
	ProcessSemanticEntryRefKey,
	ProcessTurnTerminalLifecycleStatus,
} from "@leitwerk-dev/domain";
import type { ExtensionCatalog } from "@leitwerk-dev/extension-runtime";
import type {
	CompiledProcess,
	CompiledTurnAction,
	ProcessActionDefinition,
	ProcessActionExecutionSource,
	ProcessActionPreviewDefinition,
	ProcessTurnBinding,
	TurnAcceptanceState,
	TurnDefinition,
} from "@leitwerk-dev/process-sdk";
import {
	getExternalActionArmingId,
	getExternalSourceTransitionId,
} from "@leitwerk-dev/process-sdk";
import type {
	ProcessExternalSourceSummary,
	ProcessSelectedTurnSummary,
} from "@leitwerk-dev/protocol/http-contracts";
import { pendingTurnWait } from "./process-engine/turn-wait-state.js";

/** @internal */
export interface ProcessContextData {
	params: unknown;
	state: unknown;
}

/** @internal */
export interface ResolvedTurnScopedAction {
	turnId: string;
	semanticEntryRefKey: ProcessSemanticEntryRefKey | null;
	acceptanceState: TurnAcceptanceState;
	externalTrigger?: CompiledTurnAction["externalTrigger"];
}

/** @internal */
interface ResolvedActionPreview {
	definition: ProcessActionPreviewDefinition;
	candidateSelectedTurnId: string | null;
	lifecycleStatus: ProcessTurnTerminalLifecycleStatus | null;
}

/** @internal */
export interface VisibleProcessActionSummary {
	id: string;
	label: string;
	description: string | null;
	form?: ProcessActionDefinition["form"];
	destructive?: boolean;
	preview: ResolvedActionPreview | null;
	hasPurePlan: boolean;
	supportsScheduling: boolean;
}

/** @internal */
interface ResolvedAction {
	action: ProcessActionDefinition;
	visible: boolean;
	summary: VisibleProcessActionSummary;
	resolvedTurnAction: ResolvedTurnScopedAction | null;
}

/** A turn with a visible, non-passive operator choice. @internal */
export type DecisionTurn = readonly [processId: string, turnId: string];

/** @internal */
export interface ProcessActionRegistry {
	/** @internal */
	readonly decisionTurns: readonly DecisionTurn[];
	resolveAction(
		process: ProcessInstance,
		actionId: string,
		source?: ProcessActionExecutionSource,
	): ResolvedAction | undefined;
	listVisibleActions(processId: string, process: ProcessInstance): VisibleProcessActionSummary[];
	getSelectedTurnSummary(
		processId: string,
		process: ProcessInstance,
		projects?: readonly ProcessProject[],
	): ProcessSelectedTurnSummary | null;
	getTurnDefinition(
		processId: string,
		turnId: string,
	): TurnDefinition<unknown, unknown> | undefined;
	getProcessGraph(processId: string): CompiledProcess | undefined;
	resolveContextData(
		processId: string,
		process: Pick<ProcessInstance, "paramsJson" | "stateJson">,
	): ProcessContextData;
}

export function resolveTurnIntegrationToolNames(
	registry: Pick<ProcessActionRegistry, "getTurnDefinition" | "resolveContextData">,
	process: Pick<ProcessInstance, "processId" | "paramsJson" | "stateJson">,
	turnId: string,
): readonly string[] {
	const turn = registry.getTurnDefinition(process.processId, turnId);
	if (turn?.kind !== "llm" && turn?.kind !== "automatic") return [];
	if (turn.kind !== "llm" || !turn.resolveIntegrationTools) {
		return [...new Set(turn.integrationTools ?? [])];
	}
	const { params, state } = registry.resolveContextData(process.processId, process);
	return [
		...new Set([
			...(turn.integrationTools ?? []),
			...(turn.resolveIntegrationTools(params, state) ?? []),
		]),
	];
}

function resolveProcessContextData(
	processDef: CompiledProcess | undefined,
	process: Pick<ProcessInstance, "paramsJson" | "stateJson">,
): ProcessContextData {
	if (!processDef) {
		return { params: {}, state: {} };
	}

	const params = process.paramsJson
		? processDef.paramsCodec.parse(JSON.parse(process.paramsJson))
		: processDef.paramsCodec.parse(undefined);
	const state = process.stateJson
		? processDef.stateCodec.parse(JSON.parse(process.stateJson))
		: processDef.initialState(params);
	return { params, state };
}

function selectedTurn(processDef: CompiledProcess | undefined, turnId: string | null) {
	return turnId ? processDef?.turns.get(turnId) : undefined;
}

function activeTurnActions(
	turn: ProcessTurnBinding | undefined,
	status: ProcessInstance["lifecycleStatus"],
) {
	if (turn?.definition.kind === "human" || (turn?.definition.kind === "llm" && status === "error"))
		return turn.actions;
}

function listExternalTriggers(
	turnId: string,
	{ definition: turnDef, actions }: ProcessTurnBinding,
	ctx: {
		process: ProcessInstance;
		projects: readonly ProcessProject[];
		params: unknown;
		state: unknown;
	},
): ProcessExternalSourceSummary[] {
	if (turnDef.kind === "external") {
		return turnDef.routes.map((transition, index) => ({
			id: getExternalSourceTransitionId({ turnId, source: transition.source, index }),
			kind: transition.source.kind,
			label: transition.source.label ?? null,
			description: transition.source.description ?? null,
		}));
	}
	if (turnDef.kind !== "human" && ctx.process.lifecycleStatus !== "waiting") return [];
	const triggers: ProcessExternalSourceSummary[] = [];
	for (const { externalTrigger } of actions?.values() ?? []) {
		if (externalTrigger) {
			const { id, label, description } = externalTrigger;
			triggers.push({ id, kind: "human_action_external_trigger", label, description });
		}
	}
	return [
		...triggers,
		...Object.entries(turnDef.externalActions ?? {})
			.filter(([, action]) => !action.when || action.when(ctx))
			.map(([externalActionId, action]) => ({
				id: getExternalActionArmingId({ turnId, externalActionId }),
				externalActionId,
				kind: action.source.kind,
				sourceKind: action.source.kind,
				label: action.label ?? action.source.label ?? null,
				description: action.description ?? action.source.description ?? null,
			})),
	];
}

function buildSelectedTurnSummaryForProcess(
	processDef: CompiledProcess | undefined,
	process: ProcessInstance,
	projects: readonly ProcessProject[] = [],
): ProcessSelectedTurnSummary | null {
	const turnId = process.selectedTurnId;
	const turn = selectedTurn(processDef, turnId);
	if (!turnId || !turn) return null;
	const { params, state } = resolveProcessContextData(processDef, process);
	const wait = pendingTurnWait(process);
	return {
		turnId,
		kind: turn.definition.kind,
		description: turn.definition.description,
		commentary: turn.definition.kind === "human" ? (turn.definition.commentary ?? null) : null,
		externalTriggers: listExternalTriggers(turnId, turn, {
			process,
			projects,
			params,
			state,
		}),
		...(wait?.status === "waiting" && process.lifecycleStatus === "waiting"
			? {
					readiness: {
						message: wait.message,
						nextCheckAt: wait.nextCheckAt > 0 ? new Date(wait.nextCheckAt).toISOString() : null,
					},
				}
			: {}),
	};
}

function previewTarget(
	definition: ProcessActionPreviewDefinition | undefined,
	turn: ProcessTurnBinding | undefined,
	target?: CompiledTurnAction["previewTarget"],
): ResolvedActionPreview | null {
	if (!definition) return null;
	if (definition.kind === "fixed_turn")
		return { definition, candidateSelectedTurnId: definition.turnId, lifecycleStatus: null };
	if (definition.kind === "terminal")
		return {
			definition,
			candidateSelectedTurnId: null,
			lifecycleStatus: definition.lifecycleStatus,
		};
	// Standalone server actions can refer to a trigger on any selected turn.
	if (!target) {
		const matches = turn?.transitions.filter(
			(transition) => transition.trigger === definition.trigger,
		);
		if (matches?.length !== 1) return null;
		target = matches[0];
	}
	return {
		definition,
		candidateSelectedTurnId: target.nextTurnId ?? null,
		lifecycleStatus: target.lifecycleStatus ?? null,
	};
}

function describeAction(
	action: ProcessActionDefinition | CompiledTurnAction,
	turn: ProcessTurnBinding | undefined,
	status: ProcessInstance["lifecycleStatus"],
): VisibleProcessActionSummary {
	const { id, label, form, scheduling } = action;
	const binding = "turnId" in action ? action : undefined;
	const hasPurePlan = !!action.plan;
	const preview = previewTarget(
		action.preview ?? scheduling?.preview,
		turn,
		binding?.previewTarget,
	);
	return {
		id,
		label,
		form,
		description: binding?.description ?? null,
		destructive: binding?.destructive,
		hasPurePlan,
		preview,
		supportsScheduling:
			hasPurePlan &&
			action.executionMode !== "side_effect" &&
			!(turn?.definition.kind === "llm" && status === "error") &&
			!!scheduling &&
			(scheduling.preview === preview?.definition || !!previewTarget(scheduling.preview, turn)),
	};
}

/** @internal */
export function buildProcessActionRegistry({
	processes,
}: Pick<ExtensionCatalog, "processes">): ProcessActionRegistry {
	// Definitions are fixed for the lifetime of the catalog. Toasts and overview
	// queries must agree about which turns need a human decision.
	const decisionTurns: DecisionTurn[] = [];
	for (const process of processes.values()) {
		for (const [id, turn] of process.turns) {
			if (turn.definition.kind !== "human" || turn.definition.operatorAttention === "passive")
				continue;
			if (turn.actions?.size) {
				decisionTurns.push([process.id, id]);
			}
		}
	}
	return {
		decisionTurns,
		resolveAction(process, actionId, source = "ui") {
			const definition = processes.get(process.processId);
			const turn = selectedTurn(definition, process.selectedTurnId);
			const binding = activeTurnActions(turn, process.lifecycleStatus)?.get(actionId);
			const action = binding ?? definition?.server.actions.get(actionId);
			if (!action) return;
			const summary = describeAction(action, turn, process.lifecycleStatus);
			// A persisted ID may now refer to an operator-only action on another turn.
			if (source === "scheduled" && !summary.supportsScheduling)
				return { action, summary, visible: false, resolvedTurnAction: null };
			const trigger =
				source === "external" && turn?.definition.kind === "human"
					? binding?.externalTrigger
					: undefined;
			const resolvedTurnAction =
				binding && (source !== "external" || trigger)
					? {
							turnId: binding.turnId,
							acceptanceState: binding.acceptanceState,
							semanticEntryRefKey:
								turn?.definition.kind === "human"
									? (turn.definition.reviewSemanticRef ?? null)
									: null,
							externalTrigger: trigger,
						}
					: null;
			return {
				action,
				summary,
				resolvedTurnAction,
				visible: binding ? !!resolvedTurnAction : !("firstTurnId" in action),
			};
		},
		listVisibleActions(processId, process) {
			const turn = selectedTurn(processes.get(processId), process.selectedTurnId);
			const actions = activeTurnActions(turn, process.lifecycleStatus);
			return Array.from(actions?.values() ?? [], (binding) =>
				describeAction(binding, turn, process.lifecycleStatus),
			);
		},
		getSelectedTurnSummary(processId, process, projects) {
			return buildSelectedTurnSummaryForProcess(processes.get(processId), process, projects);
		},
		getTurnDefinition(processId, turnId) {
			return processes.get(processId)?.turns.get(turnId)?.definition;
		},
		getProcessGraph(processId) {
			return processes.get(processId);
		},
		resolveContextData(processId, process) {
			return resolveProcessContextData(processes.get(processId), process);
		},
	};
}
