import { VERSION as PI_RUNTIME_VERSION } from "@earendil-works/pi-coding-agent";
import type {
	ProcessInstance,
	ResolvedTurnStart,
	TurnStartPreparationFailureCode,
} from "@leitwerk-dev/domain";
import { resolveOutcomeContract } from "@leitwerk-dev/process-sdk";
import { IPC_PROTOCOL_VERSION, WORKER_API_VERSION } from "@leitwerk-dev/worker-protocol";
import type { LeitwerkConfig } from "../config/config-types.js";
import type { RepositoryBundle } from "../db/repositories.js";
import { resolveRegisteredProviderOptions } from "../model-providers/provider-options.js";
import type { ModelProviderRegistry } from "../model-providers/registry.js";
import { assemblePiResourceSnapshot, type PiResourceBundleCache } from "../pi-resources/index.js";
import {
	type ProcessModelPolicyEvaluation,
	presentProcessModelPolicyFailure,
} from "../process-model-policy/index.js";
import type { ScopedSettingsService } from "../scoped-settings-service.js";
import {
	buildRuntimeProfileSelectionInput,
	defaultWorkerRuntimeProfile,
	selectWorkerRuntimeProfile,
} from "../worker-runtime-profile-selection.js";
import { type RejectedDecision, reject } from "./decision.js";
import { mappedIteration } from "./mapped-turns.js";
import type { Mutation } from "./mutation.js";

export interface TurnStartPreflightDeps {
	processActionRegistry?: Pick<
		import("../process-action-registry.js").ProcessActionRegistry,
		"getTurnDefinition" | "resolveContextData" | "getProcessGraph"
	>;
	mappedRuns?: Pick<RepositoryBundle["mappedRuns"], "getById" | "getItem">;
	scopedSettings?: Pick<ScopedSettingsService, "capture">;
	config: LeitwerkConfig;
	registry: ModelProviderRegistry;
	piContributions: Parameters<typeof assemblePiResourceSnapshot>[0]["piContributions"];
	bundleCache: PiResourceBundleCache;
	projects: Pick<RepositoryBundle["projects"], "listByInstance">;
	processSkills: Pick<RepositoryBundle["processSkills"], "listResourceLayers">;
}

export type TurnStartPreflightResult = { ok: true } | RejectedDecision;

/** @internal */
export interface TurnStartPreflightInput {
	model: ProcessModelPolicyEvaluation;
	retained?: boolean;
	providerOptions?: Readonly<Record<string, string>>;
}

type LlmStart = Extract<ResolvedTurnStart, { kind: "llm" }>;

function resolveRuntimeProfile(
	deps: TurnStartPreflightDeps,
	process: ProcessInstance,
): { ok: true; id: string } | { ok: false; message: string } {
	if (deps.config.workers.runner === "local") {
		return { ok: true, id: defaultWorkerRuntimeProfile(deps.config) ?? "local" };
	}
	const selection = selectWorkerRuntimeProfile(
		buildRuntimeProfileSelectionInput({
			config: deps.config,
			processId: process.processId,
			componentKeys: deps.projects.listByInstance(process.id).map((project) => project.key),
			docker:
				deps.processActionRegistry?.getProcessGraph(process.processId)?.runtime?.docker === true,
		}),
	);
	return selection.ok
		? { ok: true, id: selection.runtimeProfile }
		: { ok: false, message: selection.error };
}

function resolveProviderWorkerConfig(
	provider: ReturnType<ModelProviderRegistry["require"]>,
	options: Readonly<Record<string, string>>,
): LlmStart["providerWorkerConfig"] {
	if (provider.definition.worker.kind !== "extension_pi_worker") return null;
	const definition = provider.definition.worker.config;
	if (!definition) return null;
	const projected = definition.resolve({ config: provider.config, options });
	const value = definition.schema.parse(projected);
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new Error("Provider worker configuration must be a JSON object");
	}
	return { version: definition.version, value };
}

function resolveProviderPiModels(
	provider: ReturnType<ModelProviderRegistry["require"]>,
): Record<string, unknown> {
	const worker = provider.definition.worker;
	return worker.kind === "configured_pi_provider"
		? worker.resolveModels({ config: provider.config })
		: { providers: {} };
}

function buildPiSettings(config: LeitwerkConfig): Record<string, unknown> {
	// Keep the immutable settings layer declarative. Runtime duration parsing and
	// request retries are still applied by the worker's standard Pi services.
	return {
		retry: {
			enabled: config.pi.retry.enabled,
			maxRetries: config.pi.retry.max_retries,
			baseDelay: config.pi.retry.base_delay,
			provider: {
				timeout: config.pi.retry.provider.timeout,
				maxRetries: config.pi.retry.provider.max_retries,
				maxRetryDelay: config.pi.retry.provider.max_retry_delay,
			},
		},
	};
}

async function assembleBundle(
	deps: TurnStartPreflightDeps,
	instanceId: string,
	provider: ReturnType<ModelProviderRegistry["require"]>,
	{
		model,
		providerOptions,
		providerWorkerConfig,
		piSettings,
	}: Pick<LlmStart, "model" | "providerOptions" | "providerWorkerConfig" | "piSettings">,
) {
	const resourceLayers = deps.processSkills.listResourceLayers(instanceId);
	const { bundle } = await assemblePiResourceSnapshot({
		resourceLayers,
		piContributions: deps.piContributions,
		model,
		providerOptions,
		providerWorkerConfig,
		piSettings,
		piModels: resolveProviderPiModels(provider),
		declaredCredentialPaths: [
			"auth.json",
			...(provider.definition.worker.kind === "extension_pi_worker"
				? (provider.definition.worker.credentialFiles ?? [])
				: []),
		],
		compatibility: {
			workerApiVersion: WORKER_API_VERSION,
			piVersion: PI_RUNTIME_VERSION,
			protocolVersion: IPC_PROTOCOL_VERSION,
		},
	});
	return bundle;
}

/** Supply evicted bytes only if we can reproduce the exact prepared snapshot. */
async function restorePreparedBundle(
	deps: TurnStartPreflightDeps,
	instanceId: string,
	start: LlmStart,
) {
	const digest = start.piResourceSnapshotDigest;
	if (deps.bundleCache.has(digest)) return;
	try {
		const provider = deps.registry.require(start.model.providerId);
		const bundle = await assembleBundle(deps, instanceId, provider, start);
		if (bundle.digest === digest) deps.bundleCache.put(bundle);
	} catch {
		// Workers can still verify and reuse a bundle on the process volume by digest.
	}
}

/** Prepare provider resources from the same model decision recorded on the process. @internal */
export async function prepareCreatedTurnStarts(
	deps: TurnStartPreflightDeps,
	mutation: Mutation,
	{ model: evaluated, retained, providerOptions: explicitProviderOptions }: TurnStartPreflightInput,
): Promise<TurnStartPreflightResult> {
	const { process: nextProcess, start } = mutation;
	if (start?.turnType !== "llm") return { ok: true };

	const parkFailure = (
		code: TurnStartPreparationFailureCode,
		safeSummary: string,
		providerOptions?: Readonly<Record<string, string>>,
	) => {
		start.state = {
			kind: "preparation_failed",
			code,
			safeSummary,
			requestedModelProfileId: evaluated.selection?.modelProfileId ?? null,
			providerOptions: { ...providerOptions },
		};
		if (!evaluated.ok) {
			start.state.availabilityRevision = evaluated.availabilityRevision;
			if (evaluated.selection)
				start.state.modelSelectionProvenance = evaluated.selection.provenance;
		}
		mutation.patch.lifecycleStatus = "error";
		// Reconcile obsolete workers without launching this failed start.
		mutation.worker = undefined;
		return { ok: true } as const;
	};

	const prior =
		start.state.kind === "preparation_failed"
			? start.state
			: start.state.start?.kind === "llm"
				? start.state.start
				: undefined;
	const prepared = retained && prior?.kind === "llm" ? prior : undefined;
	let outcomeContract: Record<string, unknown> | undefined;
	if (!prepared && deps.processActionRegistry) {
		try {
			const registry = deps.processActionRegistry;
			const turn = registry.getTurnDefinition(nextProcess.processId, start.turnId);
			if (!turn || turn.kind !== "llm") throw new Error("Selected LLM turn is unavailable");
			const ref = start.iteration;

			let iteration = mutation.mappedItem;
			if (ref && !iteration) {
				const item = deps.mappedRuns?.getItem(ref.runId, ref.itemIndex);
				const run = deps.mappedRuns?.getById(ref.runId);
				if (item && run) iteration = mappedIteration(run.id, run.itemCount, item);
			}
			if (
				ref &&
				(!iteration ||
					iteration.runId !== ref.runId ||
					iteration.itemKey !== ref.itemKey ||
					iteration.itemIndex !== ref.itemIndex)
			)
				throw new Error("Frozen mapped item is unavailable");
			outcomeContract = {
				...resolveOutcomeContract(
					turn,
					registry.resolveContextData(nextProcess.processId, nextProcess),
					iteration,
				),
			};
		} catch (error) {
			return reject(
				"invalid_outcome_contract",
				error instanceof Error ? error.message : "Unable to resolve outcome contract",
			);
		}
	}

	const requestedProfileId = evaluated.selection?.modelProfileId;
	const profile = deps.config.pi.model_profiles.find((item) => item.id === requestedProfileId);
	const retainedProviderId =
		prior?.kind === "llm"
			? prior.model.providerId
			: deps.config.pi.model_profiles.find((item) => item.id === prior?.requestedModelProfileId)
					?.provider;
	const providerChanged =
		profile && retainedProviderId !== undefined && retainedProviderId !== profile.provider;
	const retainedOptions = providerChanged ? undefined : prior?.providerOptions;
	if (!evaluated.ok) {
		const code =
			evaluated.code === "model_unavailable" ||
			evaluated.code === "model_stale" ||
			evaluated.code === "model_required"
				? evaluated.code
				: "invalid_model_configuration";
		return parkFailure(code, presentProcessModelPolicyFailure(evaluated), retainedOptions);
	}
	if (!evaluated.selection)
		return reject("invalid_outcome_contract", "Selected LLM turn is unavailable");
	const { provenance } = evaluated.selection;
	if (!profile)
		return reject("invalid_model_profile", `Unknown model profile '${requestedProfileId}'`);
	if (prepared) {
		if (providerChanged || profile.model_id !== prepared.model.modelId)
			return parkFailure(
				"invalid_model_configuration",
				"The prepared profile now uses a different provider or model. Retry manually.",
				retainedOptions,
			);
		await restorePreparedBundle(deps, nextProcess.id, prepared);
		return { ok: true };
	}
	// Capture settings synchronously before resource assembly can yield to an edit.
	let scopedSettings: ReturnType<ScopedSettingsService["capture"]>;
	try {
		scopedSettings = deps.scopedSettings?.capture(
			nextProcess,
			start.turnId,
			!retained && provenance.source === "scoped_purpose_default",
		);
	} catch (error) {
		return parkFailure(
			"invalid_model_configuration",
			error instanceof Error ? error.message : "Correct invalid scoped settings before retrying",
		);
	}
	const provider = deps.registry.require(profile.provider);
	const recoveryOptions = explicitProviderOptions ?? retainedOptions;
	const optionResult = resolveRegisteredProviderOptions({
		provider,
		explicit: recoveryOptions,
		profileDefaults: profile.provider_options ?? {},
	});
	if (!optionResult.ok) {
		const onlyRequired = optionResult.issues.every((issue) => issue.code === "required");
		const message = optionResult.issues.map((issue) => issue.message).join("; ");
		if (!onlyRequired) return reject("invalid_provider_options", message);
		return parkFailure("provider_options_required", message, recoveryOptions);
	}

	try {
		const runtimeProfile = resolveRuntimeProfile(deps, nextProcess);
		if (!runtimeProfile.ok) throw new Error(runtimeProfile.message);
		const providerWorkerConfig = resolveProviderWorkerConfig(provider, optionResult.value);
		const piSettings = buildPiSettings(deps.config);
		const model = {
			profileId: profile.id,
			providerId: profile.provider,
			modelId: profile.model_id,
			thinkingLevel: profile.thinking_level ?? "off",
		};
		const resources = {
			model,
			providerOptions: { ...optionResult.value },
			providerWorkerConfig,
			piSettings,
		};
		const bundle = await assembleBundle(deps, nextProcess.id, provider, resources);
		deps.bundleCache.put(bundle);
		start.state = {
			kind: "starting",
			start: {
				kind: "llm",
				...resources,
				...(outcomeContract ? { outcomeContract } : {}),
				...(scopedSettings ? { scopedSettings } : {}),
				modelSelectionProvenance: provenance,
				availabilityRevision: evaluated.availabilityRevision,
				piResourceSnapshotDigest: bundle.digest,
				workerRuntimeProfileId: runtimeProfile.id,
			},
		};
		mutation.patch.lifecycleStatus = "active";
		mutation.worker = { kind: "restart_worker" };
	} catch {
		return parkFailure(
			"provider_preflight_failed",
			"The provider could not prepare this worker start",
			optionResult.value,
		);
	}
	return { ok: true };
}
