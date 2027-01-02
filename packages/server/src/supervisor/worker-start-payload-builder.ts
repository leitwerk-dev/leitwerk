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
import {
	createIpcMessage,
	type InputDelivery,
	type PiResourceBundle,
	type ServerToWorkerMessage,
	verifyCanonicalPiResourceBundle,
	type WorkerStartPayload,
} from "@leitwerk-dev/worker-protocol";
import type { LeitwerkConfig } from "../config/config-types.js";
import type { RepositoryBundle } from "../db/repositories.js";
import { resolveDockerRegistryCredentials } from "../docker-registry-credentials.js";
import { currentMappedIteration } from "../mapped-iteration.js";
import type { ResolvedProviderCredential } from "../model-providers/credentials.js";
import {
	type ProcessActionRegistry,
	resolveTurnIntegrationToolNames,
} from "../process-action-registry.js";
import { getProcessTurnGraph, type ProcessGraphRegistry } from "../process-graph.js";
import { toInputDelivery } from "../process-input-dispatch.js";
import { resolveTurnPreparation } from "../turn-preparation.js";
import { matchesAcceptedAttempt, resolveStartRecovery } from "../turn-recovery.js";
import { createTurnMarkdownReader } from "../turn-result-markdown.js";
import { buildWorkerPiConfig, buildWorkerRuntimeSettingsSnapshot } from "../worker-config.js";
import { createWorkerStorageLayout, type WorkerStorageLayout } from "./worker-storage-layout.js";

/** @internal */
export interface WorkerStartPayloadBuilderDeps
	extends Pick<
		RepositoryBundle,
		"processes" | "projects" | "inputs" | "turnRecords" | "turnStarts" | "leases" | "events"
	> {
	/** Required for processes that declare mapped LLM turns. @internal */
	mappedRuns?: Pick<RepositoryBundle["mappedRuns"], "getById" | "getItem">;
	config: LeitwerkConfig;
	processGraphs: ProcessGraphRegistry;
	processActionRegistry: Pick<ProcessActionRegistry, "getTurnDefinition" | "resolveContextData">;
	storageLayout?: WorkerStorageLayout;
	/**
	 * The sole server-side resource-bundle seam. The resulting canonical bytes are
	 * delivered only in the authenticated `worker.start` message, irrespective of
	 * whether the physical worker is local, Docker, or Kubernetes.
	 */
	/** @internal */
	resolveResourceBundle?(digest: string): PiResourceBundle | null;
	resolveRepositoryCredentials?(input: {
		/** @internal */
		process: ProcessInstance;
		/** @internal */
		projects: ReturnType<RepositoryBundle["projects"]["listByInstance"]>;
	}): import("@leitwerk-dev/worker-protocol").WorkerRepositoryCredential[];
	resolveCredential?(
		providerId: string,
		options: Readonly<Record<string, string>>,
	): Pick<ResolvedProviderCredential, "revision" | "values"> | null;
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

const TRANSITION_SCOPED_PRODUCT_NAMES = new Set(["input", "message"]);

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

	function acknowledgedTargetedInputs(start: TurnStartRecord): InputDelivery[] {
		if (start.state.kind !== "accepted" || !start.state.targetedInputIds?.length) return [];
		const ids = start.state.targetedInputIds;
		const batch = deps.inputs.listByIds(start.instanceId, ids);
		if (batch.length !== ids.length || batch.some((row, i) => row.id !== ids[i] || !row.target))
			throw new Error("Missing or invalid targeted input for accepted turn");
		const acknowledged = batch.filter((row) => row.consumedAt !== null);
		if (acknowledged.some((row, i) => row.id !== ids[i]))
			throw new Error("Targeted inputs were acknowledged out of order");
		return acknowledged.map(toInputDelivery);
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
			if (start.turnId !== process.selectedTurnId) return null;
			let acceptedPreparedStart = null;
			let retryForkPiEntryId: string | null | undefined;
			if (start.state.kind === "accepted") {
				const record = deps.turnRecords.getById(start.state.turnRecordId);
				if (record?.status !== "running" || !matchesAcceptedAttempt(start, record)) return null;
				if (start.turnType === "llm") {
					const accepted = deps.leases.getById(start.state.acceptedWorkerLeaseId);
					const receipt = accepted?.bootstrapReceipt;
					if (
						accepted?.instanceId !== instanceId ||
						receipt?.kind !== "llm" ||
						receipt.startRecordId !== start.id ||
						receipt.workerLeaseId !== accepted.id ||
						receipt.preparedStart?.pathType !== record.pathType ||
						receipt.preparedStart.forkPiEntryId !== record.forkPiEntryId
					)
						throw new Error("Missing or invalid accepted tree plan");
					acceptedPreparedStart = receipt.preparedStart;
				}
			} else if (start.state.kind !== "starting") return null;
			else if (!start.continuation) {
				const recovery = resolveStartRecovery(start, deps);
				if (!recovery) throw new Error("Invalid Retry history");
				if (start.turnType === "llm") retryForkPiEntryId = recovery.fork;
			}
			const treePaths = storageLayout(instanceId);
			const pendingInputs = deps.inputs.listUnconsumed(instanceId).map(toInputDelivery);
			const acknowledged = acknowledgedTargetedInputs(start);
			const llmPreparation = resolveTurnPreparation(start, deps);
			const resumeLeafEntryId = treePaths.resume
				? (deps.turnRecords.getLatestSucceededPrimaryByInstance(instanceId)?.resultPiEntryId ??
					null)
				: null;
			const projects = deps.projects.listByInstance(instanceId);
			const contextSnapshot = buildWorkerRuntimeContextSnapshot(process, start, projects);
			const iteration = currentMappedIteration(start, deps.mappedRuns);
			if (start.iteration && !iteration)
				throw new Error(`Mapped item for worker start '${start.id}' is unavailable`);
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
				...(retryForkPiEntryId !== undefined ? { retryForkPiEntryId } : {}),
				...(start.state.kind === "accepted" ? { acceptedPreparedStart } : {}),
				...(acknowledged.length ? { acknowledgedTargetedInputs: acknowledged } : {}),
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
							workerPiConfig: buildWorkerPiConfig(deps.config, process.processId),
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
	const { model } = start.state.start;
	const profile = deps.config.pi.model_profiles.find((item) => item.id === model.profileId);
	if (profile?.provider !== model.providerId || profile.model_id !== model.modelId) {
		throw new Error("Prepared model no longer matches the configured provider and model");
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
