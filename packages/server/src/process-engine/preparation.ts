import type { TurnStartRecordState } from "@leitwerk-dev/domain";
import type { ModelStatusCacheSnapshot } from "../model-providers/model-status-cache.js";
import {
	evaluateAtStableAvailabilityRevision,
	presentProcessModelPolicyFailure,
} from "../process-model-policy/index.js";
import { type RejectedDecision, reject } from "./decision.js";
import { planMappedTurnEntries } from "./mapped-turns.js";
import type { DecisionMetadata, Mutation } from "./mutation.js";
import { pendingTurnWait } from "./turn-wait-state.js";
import type { ProcessEngineDeps } from "./types.js";

function automaticRetrySelection(state?: TurnStartRecordState) {
	if (!state?.automaticRetry) return;
	if (state.kind === "preparation_failed") {
		const { requestedModelProfileId: modelProfileId, modelSelectionProvenance: provenance } = state;
		if (modelProfileId && provenance) return { modelProfileId, provenance };
	}
	if (state.kind === "starting" && state.start.kind === "llm") {
		const { model, modelSelectionProvenance: provenance } = state.start;
		if (provenance) return { modelProfileId: model.profileId, provenance };
	}
}

async function prepareModel(
	deps: ProcessEngineDeps,
	mutation: Mutation,
	metadata: DecisionMetadata | undefined,
	availability: ModelStatusCacheSnapshot,
): Promise<RejectedDecision | undefined> {
	const { before, process, patch } = mutation;
	const turnId = process.selectedTurnId;
	const start = mutation.start?.turnType === "llm" ? mutation.start : undefined;
	const override = Object.hasOwn(metadata ?? {}, "nextTurnModelProfileId");
	const isModelTurn =
		turnId &&
		deps.processGraphs.get(process.processId)?.turns.get(turnId)?.definition.kind === "llm";
	if (start && (!isModelTurn || start.turnId !== turnId))
		return reject("invalid_outcome_contract", "Selected LLM turn is unavailable");
	const pendingLaunch =
		!turnId &&
		process.lifecycleStatus === "discovered" &&
		process.selectedTurnModelSource === "launch_override";
	if (!isModelTurn && !pendingLaunch) {
		patch.selectedTurnModelProfileId = null;
		patch.selectedTurnModelKind = null;
		patch.selectedTurnModelSource = null;
	} else if (
		turnId &&
		!pendingTurnWait(process) &&
		(start ||
			turnId !== before.selectedTurnId ||
			(process.lifecycleStatus === "active" && before.lifecycleStatus !== "active") ||
			override)
	) {
		const wait = pendingTurnWait(before);
		const retainedSelection = automaticRetrySelection(start?.state);
		const resolution = deps.processModelPolicy.evaluate({
			kind: "process_turn",
			process,
			turnId,
			availability,
			retainedSelection,
			startKind: start?.startKind,
			initialSelection:
				(mutation.waitForAdmission === wait?.id && wait?.initialSelection === true) ||
				(start?.startKind === "selected_turn" &&
					before.selectedTurnId === null &&
					before.lifecycleStatus === "discovered" &&
					before.planRevision === 0),
			...(override ? { modelOverride: metadata?.nextTurnModelProfileId ?? null } : {}),
		});
		if (
			!resolution.ok &&
			!(retainedSelection && resolution.selection) &&
			!["model_unavailable", "model_stale", "model_required"].includes(resolution.code)
		) {
			const message = presentProcessModelPolicyFailure(resolution);
			if (!start) return reject(resolution.code, message);
			start.state = {
				kind: "preparation_failed",
				requestedModelProfileId: process.selectedTurnModelProfileId?.trim() || null,
				providerOptions:
					start.state.kind === "preparation_failed" ? { ...start.state.providerOptions } : {},
				code: "invalid_model_configuration",
				safeSummary: message,
			};
			patch.lifecycleStatus = "error";
			mutation.worker = undefined;
			return;
		}
		const { selection } = resolution;
		patch.selectedTurnModelProfileId = selection?.modelProfileId ?? null;
		patch.selectedTurnModelKind = selection?.provenance.kind ?? null;
		patch.selectedTurnModelSource = selection?.provenance.source ?? null;

		if (!start) return;
		const prepared = await deps.prepareTurnStarts?.(mutation, {
			model: resolution,
			retained: !!retainedSelection,
			providerOptions: metadata?.providerOptions,
		});
		if (prepared && !prepared.ok) return reject(prepared.code, prepared.message);
		if (start.startKind === "selected_turn" && start.state.kind === "preparation_failed")
			patch.lifecycleStatus = "error";
	}
}

/** Freeze routes once. Only model preparation can retry when availability changes. @internal */
export async function prepareMutation(
	deps: ProcessEngineDeps,
	mutation: Mutation,
	metadata?: DecisionMetadata,
): Promise<RejectedDecision | undefined> {
	const failure = await planMappedTurnEntries({
		processGraphs: deps.processGraphs,
		registry: deps.getProcessActionRegistry?.(),
		mappedRuns: deps.mappedRuns,
		projects: deps.projects,
		mutation,
		metadata,
	});
	if (failure) return failure;

	const { patch, start, worker } = mutation;
	const stable = await evaluateAtStableAvailabilityRevision({
		availability: deps.getModelAvailabilitySnapshot(),
		getModelAvailabilitySnapshot: deps.getModelAvailabilitySnapshot,
		evaluate(availability) {
			mutation.patch = { ...patch };
			mutation.start = start && { ...start, state: { ...start.state } };
			mutation.worker = worker;
			return prepareModel(deps, mutation, metadata, availability);
		},
	});
	if (!stable.ok)
		return reject(
			"stale_evaluation_snapshot",
			"Model availability changed repeatedly during start preparation",
		);
	if (stable.value) return stable.value;

	if (mutation.start)
		mutation.start.state.automaticRetry = start?.state.automaticRetry ?? {
			episodeStartRecordId: mutation.start.id,
			starts: 1,
			nextRetryAt: null,
		};
}
