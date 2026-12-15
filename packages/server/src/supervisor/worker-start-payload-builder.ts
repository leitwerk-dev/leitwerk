import { randomUUID } from "node:crypto";
import path from "node:path";
import type {
	InspectionProduct,
	ProcessInstance,
	ProcessProject,
	ProcessTurnRecord,
	TurnStartRecord,
} from "@leitwerk-dev/domain";
import { parseDurationMs } from "@leitwerk-dev/process-sdk";
import type { ConfigSnapshot } from "@leitwerk-dev/protocol";
import {
	createIpcMessage,
	type InputDelivery,
	type PiResourceBundle,
	type ServerToWorkerMessage,
	verifyCanonicalPiResourceBundle,
	type WorkerMappedItem,
	type WorkerRuntimeSettingsSnapshot,
	type WorkerStartPayload,
} from "@leitwerk-dev/worker-protocol";
import type { LeitwerkConfig } from "../config/config-types.js";
import type { RepositoryBundle } from "../db/repositories.js";
import { resolveDockerRegistryCredentials } from "../docker-registry-credentials.js";
import type { ResolvedProviderCredential } from "../model-providers/credentials.js";
import {
	type ProcessActionRegistry,
	resolveTurnIntegrationToolNames,
} from "../process-action-registry.js";
import { getProcessTurnGraph, type ProcessGraphRegistry } from "../process-graph.js";
import { toInputDelivery } from "../process-input-dispatch.js";
import { createTurnMarkdownReader } from "../turn-result-markdown.js";
import { createWorkerStorageLayout, type WorkerStorageLayout } from "./worker-storage-layout.js";

/** @internal */
export interface WorkerStartPayloadBuilderDeps
	extends Pick<
		RepositoryBundle,
		"processes" | "projects" | "inputs" | "turnRecords" | "turnStarts" | "leases" | "events"
	> {
	/** Required for processes that declare mapped LLM turns. @internal */
	mappedRuns?: Pick<RepositoryBundle["mappedRuns"], "getById" | "getItem">;
	/** @internal */
	config: LeitwerkConfig;
	/** @internal */
	processGraphs: ProcessGraphRegistry;
	/** @internal */
	processActionRegistry: Pick<ProcessActionRegistry, "getTurnDefinition" | "resolveContextData">;
	/** @internal */
	storageLayout?: WorkerStorageLayout;
	/**
	 * The sole server-side resource-bundle seam. The resulting canonical bytes are
	 * delivered only in the authenticated `worker.start` message, irrespective of
	 * whether the physical worker is local, Docker, or Kubernetes.
	 */
	/** @internal */
	resolveResourceBundle?(digest: string): PiResourceBundle | null;
	/** @internal */
	resolveRepositoryCredentials?(input: {
		/** @internal */
		process: ProcessInstance;
		/** @internal */
		projects: ReturnType<RepositoryBundle["projects"]["listByInstance"]>;
	}): import("@leitwerk-dev/worker-protocol").WorkerRepositoryCredential[];
	/** @internal */
	resolveCredential?(
		providerId: string,
		options: Readonly<Record<string, string>>,
	): Pick<ResolvedProviderCredential, "revision" | "values"> | null;
	/** @internal */
	integrationTools?: {
		/** @internal */
		declarations(
			names: readonly string[],
			context?: {
				/** @internal */
				paramsJson: string | null;
			},
		): import("@leitwerk-dev/worker-protocol").IntegrationToolDeclaration[];
	};
}

export function buildWorkerRuntimeSettingsSnapshot(
	config: LeitwerkConfig,
): WorkerRuntimeSettingsSnapshot {
	return {
		heartbeat_interval: config.workers.heartbeat_interval,
		turn_max_duration: config.workers.turn_max_duration,
		turn_inactivity_timeout: config.workers.turn_inactivity_timeout,
		turn_abort_grace_period: config.workers.turn_abort_grace_period,
	};
}

const TRANSITION_SCOPED_PRODUCT_NAMES = new Set(["input", "message"]);

export function buildWorkerConfigSnapshot(config: LeitwerkConfig): ConfigSnapshot {
	const processConfigs = Object.fromEntries(
		Object.entries(config.process_configs ?? {}).map(([processId, processConfig]) => [
			processId,
			processConfig.pi ? { pi: processConfig.pi } : {},
		]),
	);
	return {
		workers: buildWorkerRuntimeSettingsSnapshot(config),
		pi: {
			...config.pi,
			model_profiles: config.pi.model_profiles.map(
				({ labels: _labels, default: _default, ...profile }) => profile,
			),
		},
		...(Object.keys(processConfigs).length > 0 ? { process_configs: processConfigs } : {}),
	};
}

function collectMarkdown<Key extends string>(
	requiredKeys: readonly Key[] = [],
	optionalKeys: readonly Key[] = [],
	read: (key: Key, required: boolean) => string | null,
) {
	const entries: Record<string, string> = {};
	const required = new Set(requiredKeys);
	for (const key of new Set([...required, ...optionalKeys])) {
		const markdown = read(key, required.has(key));
		if (markdown) entries[key] = markdown;
	}
	return Object.keys(entries).length ? entries : undefined;
}

function buildTurnInputs(process: ProcessInstance, deps: WorkerStartPayloadBuilderDeps) {
	const inspectionProducts: InspectionProduct[] = [];
	const turn =
		process.selectedTurnId &&
		getProcessTurnGraph(deps.processGraphs, process.processId, process.selectedTurnId);
	if (!turn) return { inspectionProducts };

	const { turnRecords } = deps;
	const reader = createTurnMarkdownReader(process, turnRecords);
	const turnResultMarkdownBySemanticRef = collectMarkdown(
		turn.requiredSemanticMarkdownRefs,
		turn.optionalSemanticMarkdownRefs,
		reader.semantic,
	);

	let latest: ProcessTurnRecord | null | undefined;
	function isFresh(productName: string, turnRecordId: string) {
		if (!TRANSITION_SCOPED_PRODUCT_NAMES.has(productName)) return true;
		if (latest === undefined)
			latest =
				turnRecords
					.listByInstance(process.id)
					.findLast((record) => record.status === "succeeded") ?? null;
		if (!latest || latest.id === turnRecordId) return true;
		const review = getProcessTurnGraph(deps.processGraphs, process.processId, latest.turnId);
		return review?.turnType === "human" && review.reviewProduct === productName;
	}

	const turnResultMarkdownByProduct = collectMarkdown(
		turn.consumedProducts,
		turn.optionalConsumedProducts,
		(productName, required) => {
			const { ref, markdown: readMarkdown } = reader.product(productName);
			if (ref?.turnRecordId && !isFresh(productName, ref.turnRecordId)) {
				if (!required) return null;
				throw new Error(
					`Invalid process state for process '${process.id}': turn '${process.selectedTurnId}' requires transition-scoped product '${productName}', but the latest '${productName}' publication belongs to an earlier transition`,
				);
			}
			const markdown = readMarkdown(required);
			if (markdown && ref?.turnRecordId)
				inspectionProducts.push({
					name: productName,
					producerTurnRecordId: ref.turnRecordId,
					entryId: ref.entryId,
					content: { state: "recorded", value: markdown },
				});
			return markdown;
		},
	);
	return {
		...(turnResultMarkdownBySemanticRef ? { turnResultMarkdownBySemanticRef } : {}),
		...(turnResultMarkdownByProduct ? { turnResultMarkdownByProduct } : {}),
		inspectionProducts,
	};
}

function resolveMappedItem(
	start: TurnStartRecord,
	deps: Pick<WorkerStartPayloadBuilderDeps, "mappedRuns">,
): WorkerMappedItem | undefined {
	if (!start.iteration) return undefined;
	const run = deps.mappedRuns?.getById(start.iteration.runId);
	const item = deps.mappedRuns?.getItem(start.iteration.runId, start.iteration.itemIndex);
	if (!run || !item || item.itemKey !== start.iteration.itemKey) {
		throw new Error(`Mapped item for worker start '${start.id}' is unavailable`);
	}
	return {
		runId: run.id,
		itemKey: item.itemKey,
		itemLabel: item.label,
		itemIndex: item.itemIndex,
		itemCount: run.itemCount,
		item: JSON.parse(item.itemJson) as unknown,
	};
}

function resolveLlmPreparation(
	start: TurnStartRecord,
	deps: Pick<WorkerStartPayloadBuilderDeps, "events">,
): WorkerStartPayload["llmPreparation"] {
	const sourceTurnRecordId =
		start.state.kind === "accepted"
			? start.state.turnRecordId
			: start.startKind === "continue"
				? start.recoveryTurnRecordId
				: null;
	if (!sourceTurnRecordId) return undefined;
	const events = deps.events.listByInstanceTurnRecordEventTypes(
		start.instanceId,
		sourceTurnRecordId,
		["turn.prepared"],
	);
	const event = events.at(-1);
	if (!event || !("data" in event.data)) return undefined;
	return { sourceTurnRecordId, data: event.data.data };
}

type WorkerStartMessage = Extract<ServerToWorkerMessage, { type: "worker.start" }>;

export function createWorkerStartPayloadBuilder(deps: WorkerStartPayloadBuilderDeps) {
	const storageLayout = deps.storageLayout ?? createWorkerStorageLayout(deps.config);

	function buildProjectSnapshots(projects: readonly ProcessProject[]) {
		return projects.map((project) => ({
			key: project.key,
			repoLocator: project.repoLocator,
			repoLocatorKind: project.repoLocatorKind,
			baseBranch: project.baseBranch,
			workBranch: project.workBranch ?? project.baseBranch,
			externalId: project.externalId,
			externalUrl: project.externalUrl,
			metadata: project.metadata,
			pipelineStatus: project.pipelineStatus,
			createdAt: project.createdAt,
			updatedAt: project.updatedAt,
		}));
	}

	function buildWorkerRuntimeContextSnapshot(
		process: ProcessInstance,
		start: TurnStartRecord,
		projects: readonly ProcessProject[],
	) {
		const prepared =
			start.state.kind === "starting" ||
			start.state.kind === "accepted" ||
			start.state.kind === "bootstrap_failed"
				? start.state.start
				: null;
		const preparedLlm = prepared?.kind === "llm" ? prepared : null;
		return {
			processSnapshot: {
				...process,
				selectedTurnModelProfileId: preparedLlm?.model.profileId ?? null,
				selectedTurnModelKind: preparedLlm?.modelSelectionProvenance?.kind ?? null,
				selectedTurnModelSource: preparedLlm?.modelSelectionProvenance?.source ?? null,
			},
			projectSnapshots: buildProjectSnapshots(projects),
			...buildTurnInputs(process, deps),
		};
	}

	function buildPendingInputsSnapshot(instanceId: string): InputDelivery[] {
		return deps.inputs.listUnconsumed(instanceId).map(toInputDelivery);
	}

	return {
		buildStartMessage(instanceId: string, workerId: string): WorkerStartMessage | null {
			const process = deps.processes.getById(instanceId);
			if (!process) {
				return null;
			}
			const lease = deps.leases.getByInstance(instanceId);
			const startId =
				process.currentExecution?.kind === "worker_start" ? process.currentExecution.id : null;
			const start = startId ? deps.turnStarts.getById(startId) : null;
			if (!lease || lease.workerId !== workerId || !start || start.instanceId !== instanceId) {
				return null;
			}
			const acceptedRunningTurn =
				start.state.kind === "accepted" &&
				deps.turnRecords.getById(start.state.turnRecordId)?.status === "running";
			if (start.state.kind !== "starting" && !acceptedRunningTurn) return null;
			const acceptedLease =
				start.state.kind === "accepted"
					? deps.leases.getById(start.state.acceptedWorkerLeaseId)
					: null;
			const acceptedPreparedStart =
				acceptedLease?.bootstrapReceipt?.kind === "llm"
					? acceptedLease.bootstrapReceipt.preparedStart
					: null;
			const treePaths = storageLayout(instanceId);
			const pendingInputs = buildPendingInputsSnapshot(instanceId);
			const llmPreparation =
				start.turnType === "llm" ? resolveLlmPreparation(start, deps) : undefined;
			const resumeLeafEntryId = treePaths.resume
				? (deps.turnRecords.getLatestSucceededPrimaryByInstance(instanceId)?.resultPiEntryId ??
					null)
				: null;
			const projects = deps.projects.listByInstance(instanceId);
			const contextSnapshot = buildWorkerRuntimeContextSnapshot(process, start, projects);
			const iteration = resolveMappedItem(start, deps);
			const repositoryCredentials =
				deps.resolveRepositoryCredentials?.({
					process,
					projects,
				}) ?? [];
			const dockerRegistryCredentials = resolveDockerRegistryCredentials(
				deps.config,
				process.processId,
				deps.processGraphs.get(process.processId)?.runtime?.docker === true,
			);
			const bootstrap = resolveBootstrap(start, deps);
			const integrationToolNames = resolveTurnIntegrationToolNames(
				deps.processActionRegistry,
				process,
				start.turnId,
			);
			const integrationTools =
				integrationToolNames.length > 0
					? deps.integrationTools?.declarations(integrationToolNames, {
							paramsJson: process.paramsJson,
						})
					: undefined;
			if (integrationToolNames.length > 0 && !integrationTools) {
				throw new Error(`Integration tools are unavailable for turn '${start.turnId}'`);
			}
			const payloadBase = {
				...contextSnapshot,
				workerLeaseId: lease.id,
				turnStart: start,
				...(start.state.kind === "accepted" ? { acceptedPreparedStart } : {}),
				pendingInputs,
				treePaths: {
					primaryTreeFile: treePaths.primaryTreeFile,
					workspaceRoot: treePaths.workspaceRoot,
					piResourceBundlesDir: treePaths.piResourceBundlesDir,
				},
				resume: treePaths.resume,
				workerRuntimeSettings: buildWorkerRuntimeSettingsSnapshot(deps.config),
				developmentTools: {
					runner:
						deps.config.workers.runner === "local" ? ("local" as const) : ("isolated" as const),
					miseCommand:
						deps.config.workers.runner === "local"
							? deps.config.development_tools.local.mise_command
							: "/usr/local/bin/mise",
					installTimeoutMs: parseDurationMs(
						deps.config.development_tools.install_timeout,
						30 * 60 * 1_000,
					),
					processStorageRoot:
						deps.config.workers.runner === "local"
							? treePaths.workspaceRoot
							: path.dirname(treePaths.workspaceRoot),
				},
				...(treePaths.resume ? { resumeLeafEntryId } : {}),
				...(llmPreparation ? { llmPreparation } : {}),
				...(repositoryCredentials.length > 0 ? { repositoryCredentials } : {}),
				...(dockerRegistryCredentials.length > 0 ? { dockerRegistryCredentials } : {}),
				...(integrationTools && integrationTools.length > 0 ? { integrationTools } : {}),
				...(iteration ? { iteration } : {}),
			};
			const payload: WorkerStartPayload =
				bootstrap.kind === "llm"
					? {
							...payloadBase,
							bootstrap,
							configSnapshot: buildWorkerConfigSnapshot(deps.config),
						}
					: { ...payloadBase, bootstrap };

			return createIpcMessage<WorkerStartMessage>({
				type: "worker.start",
				instanceId,
				workerId,
				messageId: randomUUID(),
				payload,
			});
		},
	};
}

function resolveBootstrap(
	start: TurnStartRecord,
	deps: WorkerStartPayloadBuilderDeps,
): WorkerStartPayload["bootstrap"] {
	if (start.turnType === "automatic") return { kind: "automatic" };
	if (
		(start.state.kind !== "starting" && start.state.kind !== "accepted") ||
		start.state.start.kind !== "llm"
	) {
		throw new Error(`LLM start '${start.id}' has no resolved LLM inputs`);
	}
	const bundle = deps.resolveResourceBundle?.(start.state.start.piResourceSnapshotDigest) ?? null;
	if (bundle && bundle.digest !== start.state.start.piResourceSnapshotDigest) {
		throw new Error(
			`Pi resource bundle resolver returned '${bundle.digest}' for requested digest '${start.state.start.piResourceSnapshotDigest}'`,
		);
	}
	// Cache implementations normally verify on insertion. Recheck at this IPC
	// boundary so an alternate resolver cannot turn a runner path into a
	// filesystem or network-bundle bypass.
	if (bundle) verifyCanonicalPiResourceBundle(bundle.bytes, bundle.digest);
	const credential =
		deps.resolveCredential?.(
			start.state.start.model.providerId,
			start.state.start.providerOptions,
		) ?? null;
	return {
		kind: "llm",
		resourceBundle: {
			digest: start.state.start.piResourceSnapshotDigest,
			...(bundle ? { archiveBase64: Buffer.from(bundle.bytes).toString("base64") } : {}),
		},
		credential: credential
			? {
					providerId: start.state.start.model.providerId,
					revision: credential.revision,
					values: credential.values,
				}
			: null,
	};
}
