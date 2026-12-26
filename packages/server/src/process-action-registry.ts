import type {
	ProcessInstance,
	ProcessProject,
	ProcessSemanticEntryRefKey,
	ProcessTurnTerminalLifecycleStatus,
} from "@leitwerk-dev/domain";
import type { ExtensionCatalog } from "@leitwerk-dev/extension-runtime";
import type {
	CompiledProcess,
	ProcessActionDefinition,
	ProcessActionExecutionSource,
	ProcessActionPreviewDefinition,
	ProcessActionSchedulingDefinition,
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
export interface ResolvedUiHumanTurnAction {
	kind: "ui_human_action";
	turnId: string;
	turnType: "human";
	semanticEntryRefKey: ProcessSemanticEntryRefKey | null;
	acceptanceState: TurnAcceptanceState;
}

/** @internal */
export interface ResolvedExternalHumanTriggerAction {
	kind: "external_human_trigger";
	turnId: string;
	turnType: "external";
	semanticEntryRefKey: ProcessSemanticEntryRefKey | null;
	acceptanceState: TurnAcceptanceState;
	externalTrigger: {
		/** @internal */
		id: string;
		/** @internal */
		actionId: string;
		/** @internal */
		label: string;
		/** @internal */
		description: string;
	};
}

/** @internal */
export type ResolvedTurnScopedAction =
	| ResolvedUiHumanTurnAction
	| ResolvedExternalHumanTriggerAction;

/** @internal */
interface ResolvedAction<Definition> {
	definition: Definition;
	candidateSelectedTurnId: string | null;
	lifecycleStatus: ProcessTurnTerminalLifecycleStatus | null;
}

/** @internal */
export type ResolvedActionPreview = ResolvedAction<ProcessActionPreviewDefinition>;
/** @internal */
export type ResolvedActionScheduling = ResolvedAction<ProcessActionSchedulingDefinition>;

/** @internal */
export interface VisibleProcessActionSummary {
	id: string;
	label: string;
	description: string | null;
	form?: ProcessActionDefinition["form"];
	destructive?: boolean;
	preview: ResolvedActionPreview | null;
}

/** A turn with a visible, non-passive operator choice. @internal */
export type DecisionTurn = readonly [processId: string, turnId: string];

/** @internal */
export interface ProcessActionRegistry {
	/** @internal */
	readonly decisionTurns: readonly DecisionTurn[];
	getAction(processId: string, actionId: string): ProcessActionDefinition | undefined;
	isTurnScopedAction(processId: string, actionId: string): boolean;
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
	resolveTurnScopedAction(
		processId: string,
		process: Pick<
			ProcessInstance,
			"selectedTurnId" | "paramsJson" | "stateJson" | "lifecycleStatus"
		>,
		actionId: string,
		source: ProcessActionExecutionSource,
	): ResolvedTurnScopedAction | null;
	resolveActionPreview(
		processId: string,
		process: Pick<
			ProcessInstance,
			"selectedTurnId" | "paramsJson" | "stateJson" | "lifecycleStatus"
		>,
		actionId: string,
	): ResolvedActionPreview | null;
	resolveActionScheduling(
		processId: string,
		process: Pick<
			ProcessInstance,
			"selectedTurnId" | "paramsJson" | "stateJson" | "lifecycleStatus"
		>,
		actionId: string,
	): ResolvedActionScheduling | null;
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

function isLlmErrorState(
	turn: ProcessTurnBinding | undefined,
	lifecycleStatus: ProcessInstance["lifecycleStatus"],
) {
	return lifecycleStatus === "error" && turn?.definition.kind === "llm";
}

function activeTurnActions(
	turn: ProcessTurnBinding | undefined,
	lifecycleStatus: ProcessInstance["lifecycleStatus"],
) {
	return isLlmErrorState(turn, lifecycleStatus) ? turn?.errorActions : turn?.humanView?.actions;
}

function listExternalTriggers(
	turnId: string,
	{ definition: turnDef, humanView }: ProcessTurnBinding,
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
	const triggers =
		humanView?.externalTriggers.map(({ id, label, description }) => ({
			id,
			kind: "human_action_external_trigger",
			label,
			description,
		})) ?? [];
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

function actionPreview(
	visible:
		| { preview?: ProcessActionPreviewDefinition; scheduling?: ProcessActionSchedulingDefinition }
		| undefined,
	action: ProcessActionDefinition | undefined,
) {
	return (
		visible?.preview ??
		visible?.scheduling?.preview ??
		action?.preview ??
		action?.scheduling?.preview ??
		null
	);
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

function resolveActionTarget<
	Definition extends ProcessActionPreviewDefinition | ProcessActionSchedulingDefinition,
>(
	definition: Definition | null,
	turn: ProcessTurnBinding | undefined,
): ResolvedAction<Definition> | null {
	if (!definition) return null;
	const metadata: ProcessActionPreviewDefinition | ProcessActionSchedulingDefinition = definition;
	const preview = "preview" in metadata ? metadata.preview : metadata;
	if (preview.kind === "fixed_turn") {
		return { definition, candidateSelectedTurnId: preview.turnId, lifecycleStatus: null };
	}
	if (preview.kind === "terminal") {
		return { definition, candidateSelectedTurnId: null, lifecycleStatus: preview.lifecycleStatus };
	}
	const matchingTransitions = turn?.transitions.filter(
		(transition) => transition.trigger === preview.trigger,
	);
	if (matchingTransitions?.length !== 1) return null;
	const [transition] = matchingTransitions;
	return {
		definition,
		candidateSelectedTurnId: transition.nextTurnId ?? null,
		lifecycleStatus: transition.lifecycleStatus ?? null,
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
			if (turn.humanView?.actions.some(({ actionId }) => process.server.actions.has(actionId))) {
				decisionTurns.push([process.id, id]);
			}
		}
	}
	return {
		decisionTurns,
		getAction(processId, actionId) {
			return processes.get(processId)?.server.actions.get(actionId);
		},

		isTurnScopedAction(processId, actionId) {
			for (const turn of processes.get(processId)?.turns.values() ?? []) {
				if (
					turn.humanView?.actions.some((action) => action.actionId === actionId) ||
					turn.errorActions?.some((action) => action.actionId === actionId)
				)
					return true;
			}
			return false;
		},

		listVisibleActions(processId, process) {
			const definition = processes.get(processId);
			const turn = selectedTurn(definition, process.selectedTurnId);
			const turnActions = activeTurnActions(turn, process.lifecycleStatus);
			if (!definition || !turn || !turnActions?.length) return [];
			const visible: VisibleProcessActionSummary[] = [];
			for (const turnAction of turnActions) {
				const action = definition.server.actions.get(turnAction.actionId);
				if (!action) continue;
				visible.push({
					id: action.id,
					label: turnAction.label ?? action.label,
					description: turnAction.description ?? null,
					form: action.form,
					destructive: turnAction.destructive,
					preview: resolveActionTarget(actionPreview(turnAction, action), turn),
				});
			}
			return visible;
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
		resolveTurnScopedAction(processId, process, actionId, source) {
			const turnId = process.selectedTurnId;
			const turn = selectedTurn(processes.get(processId), turnId);
			if (!turnId || !turn) return null;
			if (isLlmErrorState(turn, process.lifecycleStatus)) {
				if (source === "external") return null;
				const errorAction = activeTurnActions(turn, process.lifecycleStatus)?.find(
					(candidate) => candidate.actionId === actionId,
				);
				if (!errorAction) return null;
				return {
					turnId,
					semanticEntryRefKey: null,
					acceptanceState: errorAction.acceptanceState,
					kind: "ui_human_action",
					turnType: "human",
				};
			}
			if (turn.definition.kind !== "human" || !turn.humanView) return null;
			const action = activeTurnActions(turn, process.lifecycleStatus)?.find(
				(candidate) => candidate.actionId === actionId,
			);
			if (!action) return null;
			const common = {
				turnId,
				semanticEntryRefKey: turn.definition.reviewSemanticRef ?? null,
				acceptanceState: action.acceptanceState,
			};
			if (source !== "external") {
				return { ...common, kind: "ui_human_action", turnType: "human" };
			}
			const trigger = turn.humanView.externalTriggers.find(
				(candidate) => candidate.actionId === actionId,
			);
			if (!trigger) return null;
			return {
				...common,
				kind: "external_human_trigger",
				turnType: "external",
				externalTrigger: { ...trigger },
			};
		},
		resolveActionPreview(processId, process, actionId) {
			const definition = processes.get(processId);
			const turn = selectedTurn(definition, process.selectedTurnId);
			const visible = activeTurnActions(turn, process.lifecycleStatus)?.find(
				(candidate) => candidate.actionId === actionId,
			);
			return resolveActionTarget(
				actionPreview(visible, definition?.server.actions.get(actionId)),
				turn,
			);
		},
		resolveActionScheduling(processId, process, actionId) {
			const definition = processes.get(processId);
			const turn = selectedTurn(definition, process.selectedTurnId);
			if (isLlmErrorState(turn, process.lifecycleStatus)) return null;
			const action = definition?.server.actions.get(actionId);
			if (action?.executionMode === "side_effect") return null;
			const visible = turn?.humanView?.actions.find((candidate) => candidate.actionId === actionId);
			return resolveActionTarget(visible?.scheduling ?? action?.scheduling ?? null, turn);
		},
	};
}
