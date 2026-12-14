import {
	type LaunchModelConfigInput,
	type ProcessInstance,
	type ProcessProject,
	trimToNull,
} from "@leitwerk-dev/domain";
import {
	findUiLauncherById,
	isLlmTurnDefinition,
	type LauncherModelConfigServiceLike,
	type LaunchPlanPreparationIssue,
	type ProcessLauncherService,
	type ProcessLaunchPlan,
	type ProcessModelSelectionServiceLike,
} from "@leitwerk-dev/process-sdk";
import type { ModelStatusCache } from "./model-providers/model-status-cache.js";
import type { ReadonlyPiSessionTree } from "./pi-session-tree.js";
import { buildProcessActionNextTurnModelSummary } from "./process-action-next-turn-model.js";
import { planProcessAction } from "./process-action-planner.js";
import type { ProcessActionRegistry } from "./process-action-registry.js";
import type { ProcessGraphRegistry } from "./process-graph.js";
import {
	presentProcessModelPolicyFailure,
	type ServerProcessModelPolicy,
} from "./process-model-policy/index.js";
import type { ScopedSettingsService } from "./scoped-settings-service.js";
import type { ProcessTurnRecordLookup, TurnStartRecordLookup } from "./turn-result-markdown.js";

export interface ProcessModelSelectionDeps {
	processGraphs: ProcessGraphRegistry;
	processActionRegistry: ProcessActionRegistry;
	processes: { getById(id: string): ProcessInstance | null };
	projects: { listByInstance(instanceId: string): readonly ProcessProject[] };
	scheduledActions: {
		getScheduledActionByInstance(instanceId: string): { actionId: string | null } | null;
	};
	turnRecords: ProcessTurnRecordLookup;
	turnStarts: TurnStartRecordLookup;
	instanceTrees: {
		readPiSessionTree(instanceId: string): Promise<ReadonlyPiSessionTree>;
	};
	processModelPolicy: ServerProcessModelPolicy;
	modelStatusCache: Pick<ModelStatusCache, "snapshot">;
}

export function createProcessModelSelection(
	deps: ProcessModelSelectionDeps,
): ProcessModelSelectionServiceLike {
	return {
		listAvailableProfiles(instanceId) {
			const process = deps.processes.getById(instanceId);
			if (!process) return null;
			return deps.processModelPolicy.project({
				kind: "profile_options",
				target: { kind: "process_default" },
				processId: process.processId,
				availability: deps.modelStatusCache.snapshot(),
			});
		},

		async preview(instanceId, actionId, actionInput) {
			const process = deps.processes.getById(instanceId);
			if (!process) return { kind: "operational_failure", code: "process_not_found" };

			const projects = deps.projects.listByInstance(instanceId);
			const scheduledAction = deps.scheduledActions.getScheduledActionByInstance(instanceId);
			const availability = deps.modelStatusCache.snapshot();
			let tree: ReadonlyPiSessionTree;
			try {
				tree = await deps.instanceTrees.readPiSessionTree(instanceId);
			} catch {
				return { kind: "operational_failure", code: "instance_tree_unavailable" };
			}

			const planned = await planProcessAction({
				processGraphs: deps.processGraphs,
				processActionRegistry: deps.processActionRegistry,
				process,
				projects,
				turnRecords: deps.turnRecords,
				actionId,
				actionInput,
				allowHiddenTurnScopedAction: scheduledAction?.actionId === actionId,
				requirePurePlan: true,
			});
			if (!planned.ok) {
				return {
					kind: "unavailable",
					turnId: null,
					description: null,
					unavailableReason: planned.code,
					unavailableMessage: planned.error,
				};
			}

			const turnId = planned.candidateSelectedTurnId;
			if (!turnId) return { kind: "not_applicable", turnId: null, description: null };

			const candidateTurnDef = deps.processActionRegistry.getTurnDefinition(
				process.processId,
				turnId,
			);
			if (!candidateTurnDef || !isLlmTurnDefinition(candidateTurnDef)) {
				return {
					kind: "not_applicable",
					turnId,
					description: trimToNull(candidateTurnDef?.description) ?? turnId,
				};
			}

			const policyResult = deps.processModelPolicy.evaluate({
				kind: "process_turn",
				process: planned.candidateProcess,
				turnId,
				availability,
			});
			const nextTurnModel = buildProcessActionNextTurnModelSummary({
				process: planned.candidateProcess,
				candidateTurnDef,
				entryExists: (entryId) => {
					const entry = tree.getEntry(entryId);
					return entry !== undefined && entry.type !== "label";
				},
				turnRecords: deps.turnRecords,
				turnStarts: deps.turnStarts,
				resolveCompatibleModelProfileIds: (providerId, modelId) =>
					deps.processModelPolicy.project({
						kind: "compatible_profiles",
						target: { kind: "turn", turnId },
						availability,
						processId: process.processId,
						providerId,
						modelId,
					}),
				resolvedModel: {
					status: policyResult.ok ? (policyResult.selection ? "resolved" : "none") : "error",
					modelProfileId: policyResult.selection?.modelProfileId ?? null,
					source: policyResult.selection?.provenance.source ?? null,
					error: policyResult.ok ? null : presentProcessModelPolicyFailure(policyResult),
				},
			});
			return {
				kind: "llm_turn",
				turnId,
				description: trimToNull(candidateTurnDef.description) ?? turnId,
				resolvedModel: nextTurnModel.resolvedModel,
				warmPromptCache: nextTurnModel.warmPromptCache,
			};
		},
	};
}

type LauncherModelConfigDeps = {
	scopedSettingsService?: ScopedSettingsService;
	launcherService: ProcessLauncherService;
	/** Server construction always supplies the authoritative model policy and availability view. */
	processModelPolicy: ServerProcessModelPolicy;
	modelStatusCache: Pick<ModelStatusCache, "snapshot">;
};

/** @internal */
export function buildLauncherModelConfigSchemaForLauncher(
	input: LauncherModelConfigDeps & { launcherId: string },
) {
	const launcher = findUiLauncherById(input.launcherService, input.launcherId);
	if (!launcher) return null;
	return input.processModelPolicy.project({
		kind: "launcher_schema",
		processId: launcher.processId,
		availability: input.modelStatusCache.snapshot(),
	});
}

function projectLauncherPreview(
	input: LauncherModelConfigDeps,
	processId: string,
	modelConfig: LaunchModelConfigInput,
	plan?: ProcessLaunchPlan,
) {
	const preview = input.processModelPolicy.project({
		kind: "launcher_preview",
		plan,
		processId,
		modelConfig,
		availability: input.modelStatusCache.snapshot(),
	});
	const context = plan ? input.scopedSettingsService?.forLaunch(plan) : undefined;
	return {
		...preview,
		...(context
			? {
					settingsSubjectId: context.context.repository ?? "instance",
					settingsExplanations: context.explanations,
				}
			: {}),
	};
}

/** @internal */
export type LauncherModelConfigPreviewResult =
	| {
			readonly ok: true;
			readonly launcher: NonNullable<ReturnType<typeof findUiLauncherById>>;
			readonly preview: ReturnType<typeof projectLauncherPreview>;
	  }
	| {
			readonly ok: false;
			readonly launcher: NonNullable<ReturnType<typeof findUiLauncherById>>;
			readonly errors: readonly LaunchPlanPreparationIssue[];
	  };

/** @internal */
export async function buildLauncherModelConfigPreviewForLauncher(
	input: LauncherModelConfigDeps & {
		launcherId: string;
		launcherInput: Record<string, unknown>;
		modelConfig: LaunchModelConfigInput;
		replaceModelConfig?: boolean;
		ignoreResolveErrors?: boolean;
	},
): Promise<LauncherModelConfigPreviewResult | null> {
	const launcher = findUiLauncherById(input.launcherService, input.launcherId);
	if (!launcher) return null;
	let modelConfig = input.modelConfig;
	let resolved: Awaited<ReturnType<ProcessLauncherService["resolveUiLauncher"]>> | null = null;
	try {
		resolved = await input.launcherService.resolveUiLauncherPreview(
			input.launcherId,
			input.launcherInput,
		);
	} catch (error) {
		if (!input.ignoreResolveErrors) throw error;
	}
	if (resolved?.ok) {
		const prepared = input.processModelPolicy.prepareLaunchPlan(resolved.launcher.launchPlan, {
			modelConfig: input.modelConfig,
			replaceModelConfig: input.replaceModelConfig,
			invalidModelConfig: "reject",
		});
		if (!prepared.ok) {
			if (!input.ignoreResolveErrors) {
				return { ok: false, launcher, errors: prepared.errors };
			}
		} else {
			modelConfig = prepared.modelConfig;
		}
	}
	return {
		ok: true,
		launcher,
		preview: projectLauncherPreview(
			input,
			launcher.processId,
			modelConfig,
			resolved?.ok ? resolved.launcher.launchPlan : undefined,
		),
	};
}

/** @internal */
export function createLauncherModelConfigService(
	input: LauncherModelConfigDeps,
): LauncherModelConfigServiceLike {
	return {
		async getSchema(launcherId) {
			return buildLauncherModelConfigSchemaForLauncher({ ...input, launcherId });
		},
		async preview(launcherId, launcherInput, opts = {}) {
			const result = await buildLauncherModelConfigPreviewForLauncher({
				...input,
				launcherId,
				launcherInput,
				modelConfig: opts.modelConfig ?? {},
				replaceModelConfig: opts.modelConfig !== undefined,
				ignoreResolveErrors: true,
			});
			return result?.ok ? result.preview : null;
		},
	};
}
