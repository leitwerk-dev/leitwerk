import { createHash } from "node:crypto";
import { type ProcessInstance, trimToNull } from "@leitwerk-dev/domain";
import type { ProcessLaunchPlan } from "@leitwerk-dev/process-sdk";
import { WORKER_API_VERSION } from "@leitwerk-dev/worker-protocol";
import type { LeitwerkConfig } from "../config/config-types.js";
import type { ModelStatusCacheSnapshot } from "../model-providers/model-status-cache.js";
import type { ProcessActionRegistry } from "../process-action-registry.js";
import type { ProcessGraphRegistry } from "../process-graph.js";
import type { ScopedSettingsService } from "../scoped-settings-service.js";
import { constructPolicySnapshot, ProcessModelPolicyConfigurationError } from "./construct.js";
import {
	presentProcessModelPolicyFailure,
	recoverPreparation,
	resolveTurn,
	validateSelection,
} from "./evaluate.js";
import {
	candidate,
	existingTurnSelectionFromProcess,
	modelConfigurationFromLaunchInput,
	modelConfigurationFromPersistedInput,
} from "./input.js";
import { prepareLaunchPlan, presentLaunchPlanPreparationIssues } from "./launch.js";
import { projectPolicy } from "./project.js";
import type {
	PersistedModelIntegrity,
	PersistedModelIntegrityIssue,
	PolicySnapshot,
	PrepareLaunchPlanOptions,
	ProcessModelPolicyEvaluation,
	ProcessModelPolicyEvaluationSubject,
	ProcessModelPolicyFingerprintSubject,
	ProcessModelPolicyProjectionByKind,
	ProcessModelPolicyProjectionKind,
	ProcessModelPolicyProjectionSubject,
	ProcessModelPolicyProjectionSubjectFor,
	ServerProcessModelPolicy,
} from "./types.js";

export type {
	PersistedModelIntegrity,
	PersistedModelIntegrityIssue,
	PrepareLaunchPlanOptions,
	ProcessModelAvailabilitySnapshot,
	ProcessModelPolicyEvaluation,
	ProcessModelPolicyEvaluationSubject,
	ProcessModelPolicyFingerprintSubject,
	ProcessModelPolicyProjectionKind,
	ProcessModelPolicyProjectionSubject,
	ProcessModelPolicyProjectionSubjectFor,
	ServerProcessModelPolicy,
} from "./types.js";
export { isPinnedModelSelection } from "./types.js";
export {
	ProcessModelPolicyConfigurationError,
	presentLaunchPlanPreparationIssues,
	presentProcessModelPolicyFailure,
};

/** @internal */
export type StableAvailabilityEvaluation<T> =
	| { ok: true; availability: ModelStatusCacheSnapshot; value: T }
	| { ok: false; availability: ModelStatusCacheSnapshot };

/** Evaluates against one availability revision, retrying once when that revision changes. @internal */
export async function evaluateAtStableAvailabilityRevision<T>(input: {
	availability: ModelStatusCacheSnapshot;
	getModelAvailabilitySnapshot: () => ModelStatusCacheSnapshot;
	evaluate: (availability: ModelStatusCacheSnapshot) => T | Promise<T>;
}): Promise<StableAvailabilityEvaluation<T>> {
	let availability = input.availability;
	for (let attempt = 0; attempt < 2; attempt += 1) {
		const value = await input.evaluate(availability);
		const current = input.getModelAvailabilitySnapshot();
		if (current.revision === availability.revision) {
			return { ok: true, availability, value };
		}
		availability = current;
	}
	return { ok: false, availability };
}

function canonical(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonical);
	if (typeof value !== "object" || value === null) return value;
	return Object.fromEntries(
		Object.entries(value as Record<string, unknown>)
			.sort(([left], [right]) => left.localeCompare(right))
			.map(([key, child]) => [key, canonical(child)]),
	);
}

function fingerprintPolicy(
	snapshot: PolicySnapshot,
	request: ProcessModelPolicyFingerprintSubject,
): string {
	const start = request.currentStart;
	const prepared =
		start.state.kind === "starting" ||
		start.state.kind === "accepted" ||
		start.state.kind === "bootstrap_failed"
			? { ...start.state.start, availabilityRevision: undefined }
			: null;
	const profile =
		prepared?.kind === "llm" ? snapshot.profilesById.get(prepared.model.profileId) : undefined;
	const material = canonical({
		version: 4,
		workerApiVersion: WORKER_API_VERSION,
		workerRuntimeSettings: snapshot.workerRuntimeSettings,
		workerPiConfig:
			prepared?.kind === "llm"
				? snapshot.processesById.get(request.process.processId)?.workerPiConfig
				: undefined,
		configuredModel: profile && { provider: profile.provider, modelId: profile.modelId },
		process: {
			id: request.process.id,
			processId: request.process.processId,
			selectedTurnId: request.process.selectedTurnId,
		},
		start: {
			id: start.id,
			turnId: start.turnId,
			turnType: start.turnType,
			proposedTurnRecordId: start.proposedTurnRecordId,
			startKind: start.startKind,
			recoveryTurnRecordId: start.recoveryTurnRecordId,
			continuation: start.continuation,
			iteration: start.iteration,
			prepared,
		},
	});
	return createHash("sha256").update(JSON.stringify(material), "utf8").digest("hex");
}

/**
 * Inspects only durable encoding and relational invariants. Catalog membership,
 * allowlists, provider availability, and credentials are deliberately excluded:
 * those are properties of the current server configuration, not persisted data.
 */
function inspectPersistedModelIntegrity(
	snapshot: PolicySnapshot,
	process: ProcessInstance,
): PersistedModelIntegrity {
	const issues: PersistedModelIntegrityIssue[] = [];
	const configuration = modelConfigurationFromPersistedInput(process);
	if (configuration.kind === "invalid") {
		issues.push(...configuration.issues);
	} else {
		const llmTurnIds = snapshot.processesById.get(process.processId)?.llmTurnIds ?? new Set();
		for (const turnId of configuration.turnProfileIds.keys()) {
			if (!llmTurnIds.has(turnId)) {
				issues.push({ code: "model_config_requires_llm_turn", turnId });
			}
		}
	}

	const selectedProfileId = trimToNull(process.selectedTurnModelProfileId);
	if (selectedProfileId) {
		if (!process.selectedTurnId) {
			const isPendingLaunchSelection =
				process.lifecycleStatus === "discovered" &&
				process.planRevision === 0 &&
				process.selectedTurnModelKind === "explicit" &&
				process.selectedTurnModelSource === "launch_override";
			if (!isPendingLaunchSelection)
				issues.push({
					code: "selected_model_requires_selected_turn",
					modelProfileId: selectedProfileId,
				});
		} else {
			const llmTurnIds = snapshot.processesById.get(process.processId)?.llmTurnIds ?? new Set();
			if (!llmTurnIds.has(process.selectedTurnId)) {
				issues.push({
					code: "selected_model_requires_llm_turn",
					turnId: process.selectedTurnId,
					modelProfileId: selectedProfileId,
				});
			} else {
				const selection = existingTurnSelectionFromProcess(process);
				if (selection.kind === "invalid") issues.push(...selection.issues);
			}
		}
	}

	return issues.length === 0 ? { kind: "valid" } : { kind: "malformed", issues };
}

function evaluateSubject(
	snapshot: PolicySnapshot,
	request: ProcessModelPolicyEvaluationSubject,
): ProcessModelPolicyEvaluation {
	if (request.kind === "process_turn") {
		return resolveTurn(
			snapshot,
			modelConfigurationFromPersistedInput(request.process),
			request.turnId,
			request.availability,
			{
				retainedSelection: request.retainedSelection,
				preservePinnedSelection:
					request.initialSelection === true ||
					request.startKind === "retry" ||
					request.startKind === "startup_retry" ||
					request.startKind === "continue",
				existingSelection: existingTurnSelectionFromProcess(request.process),
				override: Object.hasOwn(request, "modelOverride")
					? candidate(request.modelOverride, "action_override")
					: undefined,
			},
		);
	}
	if (request.kind === "process_default_turn") {
		return resolveTurn(
			snapshot,
			modelConfigurationFromLaunchInput(request.processId, {}),
			request.turnId,
			request.availability,
		);
	}
	if (request.kind === "launch_plan_turn") {
		const selected = request.plan.processInput.selectedTurnModelProfileId;
		return resolveTurn(
			snapshot,
			modelConfigurationFromPersistedInput({
				processId: request.plan.processId,
				defaultModelProfileId: request.plan.processInput.defaultModelProfileId,
				turnConfigsJson: request.plan.processInput.turnConfigsJson,
			}),
			request.turnId,
			request.availability,
			{ override: candidate(selected, "launch_override") },
		);
	}
	if (request.kind === "runtime_selection") {
		return validateSelection(
			snapshot,
			request.processId,
			request.selection,
			request.availability,
			request.target.kind === "turn" ? request.target.turnId : undefined,
		);
	}
	return recoverPreparation(
		snapshot,
		request.cause,
		modelConfigurationFromPersistedInput(request.process),
		request.currentStart,
		request.availability,
	);
}

/** Constructs the immutable, server-owned process model policy once at startup. */
export function createServerProcessModelPolicy(input: {
	config: LeitwerkConfig;
	processGraphs: ProcessGraphRegistry;
	processActionRegistry: Pick<ProcessActionRegistry, "getTurnDefinition">;
	capabilities?: (
		providerId: string,
		modelId: string,
	) => Readonly<Record<string, boolean | "unknown">>;
	scopedSettings?: Pick<ScopedSettingsService, "modelDefault">;
}): ServerProcessModelPolicy {
	const snapshot = constructPolicySnapshot(input);
	function scopedSnapshot(
		processId: string,
		process?: ProcessInstance,
		plan?: ProcessLaunchPlan,
	): PolicySnapshot {
		if (!input.scopedSettings) return snapshot;
		const policy = snapshot.processesById.get(processId);
		if (!policy) return snapshot;
		const processesById = new Map(snapshot.processesById);
		processesById.set(processId, {
			...policy,
			scopedProfileIdForTurn: (turnId) =>
				input.scopedSettings?.modelDefault(processId, turnId, process, plan) ?? null,
		});
		return { ...snapshot, processesById };
	}
	function projectionSnapshot(request: ProcessModelPolicyProjectionSubject): PolicySnapshot {
		return request.kind === "process_configuration"
			? scopedSnapshot(request.process.processId, request.process)
			: request.kind === "launcher_preview"
				? scopedSnapshot(request.processId, undefined, request.plan)
				: snapshot;
	}

	return Object.freeze({
		prepareLaunchPlan: (launchPlan: ProcessLaunchPlan, opts?: PrepareLaunchPlanOptions) =>
			prepareLaunchPlan(
				scopedSnapshot(launchPlan.processId, undefined, launchPlan),
				launchPlan,
				opts,
			),
		inspectPersistedState: (process: ProcessInstance) =>
			inspectPersistedModelIntegrity(snapshot, process),
		evaluate: (request: ProcessModelPolicyEvaluationSubject) =>
			evaluateSubject(
				request.kind === "process_turn" || request.kind === "preparation_recovery"
					? scopedSnapshot(request.process.processId, request.process)
					: request.kind === "launch_plan_turn"
						? scopedSnapshot(request.plan.processId, undefined, request.plan)
						: request.kind === "process_default_turn"
							? scopedSnapshot(request.processId)
							: snapshot,
				request,
			),
		project: <K extends ProcessModelPolicyProjectionKind>(
			request: ProcessModelPolicyProjectionSubjectFor<K>,
		) =>
			projectPolicy(projectionSnapshot(request), request) as ProcessModelPolicyProjectionByKind[K],
		fingerprint: (request: ProcessModelPolicyFingerprintSubject) =>
			fingerprintPolicy(snapshot, request),
	});
}
