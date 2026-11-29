import { mkdir } from "node:fs/promises";
import path from "node:path";
import {
	type PreparedTurnStart,
	type ProcessInstance,
	type ProcessProject,
	readNonBlankString as readNonEmptyString,
	type WorkerBootstrapReceipt,
} from "@leitwerk-dev/domain";
import type { ResolvedWorkerProcess } from "@leitwerk-dev/extension-runtime";
import type {
	RepositoryCredentialRequirement,
	ResolvedProcessPiConfig,
} from "@leitwerk-dev/process-sdk";
import { repositoryHttpsUrl } from "@leitwerk-dev/process-sdk";
import { createTemplateContext, resolveProcessPiConfig } from "@leitwerk-dev/process-sdk/pi-config";
import type {
	WorkerReadyPayload,
	WorkerRepositoryCredential,
	WorkerStartPayload,
} from "@leitwerk-dev/worker-protocol";
import {
	type DevelopmentToolEnvironment,
	MiseDevelopmentToolEnvironment,
	type PreparedToolEnvironment,
} from "../development-tool-environment.js";
import type { InputItem } from "../input-consumer.js";
import {
	resolveManagedPiAgentDir,
	writeManagedPiCredentialFiles,
} from "../managed-pi-agent-dir.js";
import {
	assertManagedPiCredentialFiles,
	buildManagedPiCredentialFiles,
	readAndValidateManagedPiResourceManifest,
} from "../managed-pi-bootstrap.js";
import type { PiTreeHandle, PiTreeHandleFactory, PiTreePlanningSnapshot } from "../pi-adapter.js";
import {
	materializeCanonicalPiResourceBundle,
	persistPiResourceBundleForStart,
	verifyCanonicalPiResourceBundle,
} from "../pi-resource-bundle.js";
import { resolvePreTurnTargetStartSelection } from "../pre-turn-targeted-inputs.js";
import { planTurnTreeExecution } from "../turn-tree-strategy.js";
import {
	buildProcessSnapshotSeed,
	inputDeliveryToItem,
	parseProcessSemanticEntryRefsFromStateJson,
	projectSnapshotsFromPayload,
	readProcessProductRefs,
	readProcessSemanticEntryRefs,
} from "../worker-payloads.js";
import { isLlmWorkerStartPayload } from "../worker-start-payload.js";
import {
	materializePinnedRunRoot,
	materializeRunRoot,
	planRunRoot,
	prepareOnDemandRunRoot,
	type RunRootGitOps,
} from "../workspace/run-root.js";
import type { WorkerRuntimeScheduler } from "./adapters.js";

export interface BootstrapWorkerRuntimeDeps {
	instanceId: string;
	payload: WorkerStartPayload;
	piFactory: PiTreeHandleFactory;
	gitOps: RunRootGitOps;
	scheduler: WorkerRuntimeScheduler;
	developmentTools?: DevelopmentToolEnvironment;
	configureDockerCredentials?(
		credentials: NonNullable<WorkerStartPayload["dockerRegistryCredentials"]>,
		enabled: boolean,
	): void;
	toolPreparationSignal?: AbortSignal;
	onToolPreparationProgress?(repositoryKey: string, phase: "installing" | "verifying"): void;
	onToolDiagnosticTrace?(text: string): void;
	resolveWorkerProcess?: (
		processId: string,
		opts?: { paramsJson?: string | null; stateJson?: string | null },
	) => ResolvedWorkerProcess | Promise<ResolvedWorkerProcess | undefined> | undefined;
}

export interface AcceptedStartActivationResult {
	piHandle: PiTreeHandle | null;
	diagnostics: string[];
}

/** @internal */
export interface PreparedStartActivation {
	/** @internal */
	startPayload: WorkerStartPayload;
	/** @internal */
	managedAgentDir: string | null;
	/** @internal */
	managedModelProfileId: string | null;
	/** @internal */
	workspaceRoot: string;
	/** @internal */
	sessionCwd: string;
	/** @internal */
	processSnapshot: ProcessInstance;
	/** @internal */
	resolvedPiConfig: ResolvedProcessPiConfig;
}

/** @internal */
export interface BootstrapWorkerRuntimeResult {
	/** @internal */
	startPayload: WorkerStartPayload;
	/** @internal */
	resolvedWorkerProcess?: ResolvedWorkerProcess;
	/** @internal */
	projectSnapshots: ProcessProject[];
	/** @internal */
	processSnapshot: ProcessInstance;
	/** @internal */
	activation: PreparedStartActivation;
	/** @internal */
	resolvedPiConfig: ResolvedProcessPiConfig;
	/** @internal */
	diagnostics: string[];
	/** @internal */
	readyPayload: WorkerReadyPayload & {
		/** @internal */
		rootEntryId: string | null;
	};
	/** @internal */
	pendingInputs: InputItem[];
	/** @internal */
	credentialRefresh?: {
		/** @internal */
		agentDir: string;
		/** @internal */
		declaredCredentialPaths: readonly string[];
		/** @internal */
		providerId: string;
		/** @internal */
		revision: number;
	};
}

function withoutCredentialValues(payload: WorkerStartPayload): WorkerStartPayload {
	const withoutCredentials = {
		...payload,
		repositoryCredentials: undefined,
		dockerRegistryCredentials: undefined,
	} as WorkerStartPayload;
	if (!isLlmWorkerStartPayload(withoutCredentials) || !withoutCredentials.bootstrap.credential) {
		return withoutCredentials;
	}
	return {
		...withoutCredentials,
		bootstrap: {
			...withoutCredentials.bootstrap,
			credential: { ...withoutCredentials.bootstrap.credential, values: {} },
		},
	};
}

export function validateRepositoryCredentials(input: {
	credentials: readonly WorkerRepositoryCredential[];
	requirements: readonly RepositoryCredentialRequirement[];
	projectKeys: ReadonlySet<string>;
	projects?: readonly { key: string; repoLocator: string }[];
}): void {
	const credentialKeys = new Set<string>();
	for (const credential of input.credentials) {
		if (
			!input.projectKeys.has(credential.projectKey) ||
			!["git_ssh", "git_https"].includes(credential.kind)
		) {
			throw new Error(`Repository credential does not match project '${credential.projectKey}'`);
		}
		if (credentialKeys.has(credential.projectKey)) {
			throw new Error(`Duplicate repository credential for project '${credential.projectKey}'`);
		}
		credentialKeys.add(credential.projectKey);
		if (credential.kind === "git_https") {
			const project = input.projects?.find((project) => project.key === credential.projectKey);
			if (
				!project ||
				repositoryHttpsUrl(credential.repositoryUrl).href !== project.repoLocator ||
				!credential.username ||
				!credential.password ||
				/[\r\n\0]/.test(credential.username + credential.password)
			) {
				throw new Error(
					`Invalid HTTPS credential scope or material for project '${credential.projectKey}'`,
				);
			}
		}
	}
	const identities = (items: readonly RepositoryCredentialRequirement[]) =>
		new Set(items.map((item) => `${item.projectKey}:${item.kind}:${item.credentialRef}`));
	const delivered = identities(input.credentials);
	const declared = identities(input.requirements);
	if (delivered.size !== declared.size || [...declared].some((item) => !delivered.has(item))) {
		throw new Error("Delivered repository credentials do not exactly satisfy process requirements");
	}
}

export function shouldPreservePersistedLeafForActiveTurnResume(input: {
	processSnapshot: Pick<ProcessInstance, "selectedTurnId" | "currentExecution" | "metadata">;
	payload: Pick<WorkerStartPayload, "resume" | "turnStart">;
}): boolean {
	const { payload, processSnapshot } = input;
	return (
		payload.resume &&
		readNonEmptyString(processSnapshot.selectedTurnId) !== null &&
		processSnapshot.currentExecution?.kind === "worker_start" &&
		processSnapshot.currentExecution.id === payload.turnStart.id &&
		payload.turnStart.state.kind === "accepted" &&
		readNonEmptyString(payload.turnStart.state.turnRecordId) !== null &&
		readNonEmptyString(processSnapshot.metadata?.continueFromPiEntryId) === null &&
		readNonEmptyString(processSnapshot.metadata?.retryForkPiEntryId) === null
	);
}

type ResumeLeafEntryCandidate = {
	entryId: string;
	source: "continue" | "retry" | "state" | "payload";
};

function resolveResumeLeafEntryCandidates(
	processSnapshot: ProcessInstance,
	payload: WorkerStartPayload,
): ResumeLeafEntryCandidate[] {
	const semanticEntryRefs = parseProcessSemanticEntryRefsFromStateJson(processSnapshot.stateJson);
	const candidates: ResumeLeafEntryCandidate[] = [];
	for (const [source, entryId] of [
		[
			"continue",
			typeof processSnapshot.metadata?.continueFromPiEntryId === "string"
				? processSnapshot.metadata.continueFromPiEntryId
				: null,
		],
		[
			"retry",
			typeof processSnapshot.metadata?.retryForkPiEntryId === "string"
				? processSnapshot.metadata.retryForkPiEntryId
				: null,
		],
		["state", payload.resume ? semanticEntryRefs.currentPrimaryPathLeaf?.entryId : null],
		["payload", payload.resume ? payload.resumeLeafEntryId : null],
	] as const) {
		if (entryId && !candidates.some((candidate) => candidate.entryId === entryId)) {
			candidates.push({ entryId, source });
		}
	}

	return candidates;
}

function requireResumeLeafEntry(
	candidate: ResumeLeafEntryCandidate,
	entryExists: boolean,
): boolean {
	if (entryExists) return true;
	const subject =
		candidate.source === "continue"
			? "Continuation Pi entry"
			: candidate.source === "retry"
				? "Retry fork Pi entry"
				: null;
	if (subject) {
		throw new Error(
			`${subject} '${candidate.entryId}' was requested but does not exist in the persisted instance tree`,
		);
	}
	return false;
}

function resolvePlanningRootEntryId(
	snapshot: PiTreePlanningSnapshot,
	leafId: string | null,
): string | null {
	const entriesById = new Map(snapshot.entries.map((entry) => [entry.id, entry]));
	let current = leafId ? entriesById.get(leafId) : undefined;
	const visited = new Set<string>();
	while (current && !visited.has(current.id)) {
		visited.add(current.id);
		if (!current.parentId) return current.id;
		current = entriesById.get(current.parentId);
	}
	return snapshot.entries.find((entry) => entry.parentId === null)?.id ?? null;
}

function resolvePlanningLeaf(input: {
	snapshot: PiTreePlanningSnapshot;
	processSnapshot: ProcessInstance;
	payload: WorkerStartPayload;
}): string | null {
	const entryIds = new Set(input.snapshot.entries.map((entry) => entry.id));
	for (const candidate of resolveResumeLeafEntryCandidates(input.processSnapshot, input.payload)) {
		if (requireResumeLeafEntry(candidate, entryIds.has(candidate.entryId)))
			return candidate.entryId;
	}
	return input.snapshot.currentLeafId;
}

function leadingTargetedInputsAfterOrdinaryInputs(inputs: readonly InputItem[]) {
	const firstTargetedIndex = inputs.findIndex((input) => input.target !== null);
	if (firstTargetedIndex < 0) return [];
	const targeted = [];
	for (const input of inputs.slice(firstTargetedIndex)) {
		if (!input.target) break;
		targeted.push({ ...input, target: input.target });
	}
	return targeted;
}

async function prepareFreshLlmTurnStart(input: {
	payload: WorkerStartPayload;
	processSnapshot: ProcessInstance;
	resolvedWorkerProcess: ResolvedWorkerProcess | undefined;
	piFactory: PiTreeHandleFactory;
	sessionCwd: string;
	pendingInputs: readonly InputItem[];
}): Promise<PreparedTurnStart> {
	const turnId = input.payload.turnStart.turnId;
	const definition = input.resolvedWorkerProcess?.turns.get(turnId)?.definition;
	if (!definition || definition.kind !== "llm") {
		throw new Error(`Selected LLM turn '${turnId}' is unavailable during worker bootstrap`);
	}
	const snapshot = await input.piFactory.inspectPrimaryTree({
		treeFile: input.payload.treePaths.primaryTreeFile,
		sessionCwd: input.sessionCwd,
	});
	const entryIds = new Set(snapshot.entries.map((entry) => entry.id));
	const continuation = input.payload.turnStart.continuation;
	if (continuation) {
		requireResumeLeafEntry(
			{ entryId: continuation.continueFromPiEntryId, source: "continue" },
			entryIds.has(continuation.continueFromPiEntryId),
		);
		return {
			pathType: definition.branchType,
			contextMode: definition.context,
			startTarget: { kind: "entry", entryId: continuation.continueFromPiEntryId },
			forkPiEntryId: continuation.continueFromPiEntryId,
		};
	}

	const currentLeafId = resolvePlanningLeaf({
		snapshot,
		processSnapshot: input.processSnapshot,
		payload: input.payload,
	});
	const targetedInputs = leadingTargetedInputsAfterOrdinaryInputs(input.pendingInputs);
	const plan = planTurnTreeExecution({
		turnDef: definition,
		currentLeafId,
		rootEntryId: resolvePlanningRootEntryId(snapshot, currentLeafId),
		semanticEntryRefs:
			readProcessSemanticEntryRefs(input.resolvedWorkerProcess?.state) ??
			parseProcessSemanticEntryRefsFromStateJson(input.processSnapshot.stateJson),
		productRefs: readProcessProductRefs(input.resolvedWorkerProcess?.state),
		entryExists: (entryId) => entryIds.has(entryId),
		preTurnStartSelection: resolvePreTurnTargetStartSelection(targetedInputs),
		hasPreTurnTargetedInputs: targetedInputs.length > 0,
	});
	return {
		pathType: plan.pathType,
		contextMode: definition.context,
		startTarget: plan.startTarget,
		forkPiEntryId: plan.forkPiEntryId,
	};
}

async function restorePrimaryPathLeaf(
	piHandle: PiTreeHandle,
	processSnapshot: ProcessInstance,
	payload: WorkerStartPayload,
): Promise<string[]> {
	if (shouldPreservePersistedLeafForActiveTurnResume({ processSnapshot, payload })) {
		return [];
	}
	const candidates = resolveResumeLeafEntryCandidates(processSnapshot, payload);
	for (const candidate of candidates) {
		if (!requireResumeLeafEntry(candidate, Boolean(piHandle.getEntry(candidate.entryId)))) continue;
		await piHandle.branch(candidate.entryId);
		return [];
	}
	return candidates.length > 0
		? [
				`Worker bootstrap could not restore any requested primary-path leaf candidates (${candidates.map((candidate) => `${candidate.source}:${candidate.entryId}`).join(", ")}). Continuing with the persisted instance-tree leaf.`,
			]
		: [];
}

export async function activatePreparedStart(input: {
	instanceId: string;
	piFactory: PiTreeHandleFactory;
	activation: PreparedStartActivation;
}): Promise<AcceptedStartActivationResult> {
	const prepared = input.activation;
	if (!isLlmWorkerStartPayload(prepared.startPayload)) {
		return { piHandle: null, diagnostics: [] };
	}
	if (!prepared.managedAgentDir) throw new Error("Managed Pi agent directory is unavailable");
	const piHandle = await input.piFactory.createPrimaryTreeHandle({
		instanceId: input.instanceId,
		treeFile: prepared.startPayload.treePaths.primaryTreeFile,
		workspaceRoot: prepared.workspaceRoot,
		sessionCwd: prepared.sessionCwd,
		resume: prepared.startPayload.resume,
		agentDir: prepared.managedAgentDir,
		configSnapshot: prepared.startPayload.configSnapshot,
		modelProfileId: prepared.managedModelProfileId,
		piConfig: prepared.resolvedPiConfig,
		...(prepared.startPayload.iteration ? { iteration: prepared.startPayload.iteration } : {}),
	});
	const diagnostics = await restorePrimaryPathLeaf(
		piHandle,
		prepared.processSnapshot,
		prepared.startPayload,
	);
	return { piHandle, diagnostics };
}

export async function bootstrapWorkerRuntime(
	deps: BootstrapWorkerRuntimeDeps,
): Promise<BootstrapWorkerRuntimeResult> {
	const llmPayload = isLlmWorkerStartPayload(deps.payload) ? deps.payload : null;
	const processId = deps.payload.processSnapshot.processId ?? "";
	const paramsJson = deps.payload.processSnapshot.paramsJson ?? null;
	const stateJson = deps.payload.processSnapshot.stateJson ?? null;

	const resolvedWorkerProcess = deps.resolveWorkerProcess
		? await deps.resolveWorkerProcess(processId, { paramsJson, stateJson })
		: undefined;

	const dockerCredentials = deps.payload.dockerRegistryCredentials ?? [];
	if (dockerCredentials.length && !deps.configureDockerCredentials)
		throw new Error("Docker credential delivery is unavailable");
	deps.configureDockerCredentials?.(
		dockerCredentials,
		resolvedWorkerProcess?.runtime?.docker === true,
	);
	const projectSnapshots = projectSnapshotsFromPayload(deps.payload.projectSnapshots);
	const repositoryCredentials = deps.payload.repositoryCredentials ?? [];
	const declaredRequirements =
		resolvedWorkerProcess?.repositoryCredentials?.({
			params: resolvedWorkerProcess.params,
			projects: projectSnapshots,
		}) ?? [];
	validateRepositoryCredentials({
		credentials: repositoryCredentials,
		requirements: declaredRequirements,
		projectKeys: new Set(projectSnapshots.map((project) => project.key)),
		projects: projectSnapshots,
	});
	const pin = resolvedWorkerProcess?.pinnedRepositoryCheckout?.({
		params: resolvedWorkerProcess.params,
		state: resolvedWorkerProcess.state,
	});
	if (
		pin &&
		(!deps.gitOps.cleanupRepositoryCredentials ||
			!deps.gitOps.configureRepositoryCredentials ||
			resolvedWorkerProcess?.runtime?.developmentTools ||
			resolvedWorkerProcess?.runtime?.repositorySubmodules ||
			resolvedWorkerProcess?.runtime?.repositoryCheckout === "on_demand" ||
			resolvedWorkerProcess?.runtime?.repositoryCheckout === "none")
	)
		throw new Error("Pinned inspection checkout requires isolated eager preparation");
	if (!pin) deps.gitOps.configureRepositoryCredentials?.(repositoryCredentials);
	const processSnapshot = buildProcessSnapshotSeed(processId, deps.payload.processSnapshot);

	const workspaceRoot = deps.payload.treePaths.workspaceRoot;
	const runRootProjects = projectSnapshots.map((project) => ({
		key: project.key,
		repoLocator: project.repoLocator,
		repoLocatorKind: project.repoLocatorKind,
		baseBranch: project.baseBranch,
		workBranch: project.workBranch ?? "",
	}));
	const plan = planRunRoot(
		workspaceRoot,
		deps.instanceId,
		runRootProjects,
		resolvedWorkerProcess?.runtime?.repositorySubmodules === "best_effort"
			? { signal: deps.toolPreparationSignal }
			: undefined,
	);

	const prepareRunRoot = () =>
		resolvedWorkerProcess?.runtime?.repositoryCheckout === "none"
			? mkdir(workspaceRoot, { recursive: true }).then(() => ({
					aggregatedAgentsMdSources: [],
					loadedSkills: [],
				}))
			: resolvedWorkerProcess?.runtime?.repositoryCheckout === "on_demand"
				? prepareOnDemandRunRoot(plan, deps.gitOps)
				: materializeRunRoot(plan, deps.gitOps, deps.payload.resume);

	const resolvedPiConfig = llmPayload
		? resolveProcessPiConfig({
				processId,
				processPiConfig: resolvedWorkerProcess?.piConfig,
				turns: resolvedWorkerProcess?.turns?.values(),
				configSnapshot: llmPayload.configSnapshot,
				templateContext: createTemplateContext({
					params: resolvedWorkerProcess?.params,
					process: processSnapshot,
					projects: projectSnapshots,
				}),
			})
		: { systemPrompt: "", availableToolNames: [] };

	const sessionCwd = resolvedPiConfig.sessionCwd
		? path.resolve(workspaceRoot, resolvedPiConfig.sessionCwd)
		: workspaceRoot;
	const pendingInputs = (deps.payload.pendingInputs ?? []).map(inputDeliveryToItem);
	const diagnostics: string[] = [];
	let managedAgentDir: string | null = null;
	let credentialRefresh: BootstrapWorkerRuntimeResult["credentialRefresh"];
	let managedModelProfileId: string | null = null;
	let loadedAgentsFiles: Array<{ path: string; sizeBytes: number }> = [];
	let loadedSkillFiles: Array<{ name: string; path: string }> = [];
	let receipt: WorkerBootstrapReceipt;
	const runRoot = await (pin
		? (async () => {
				try {
					deps.gitOps.configureRepositoryCredentials?.(repositoryCredentials);
					return await materializePinnedRunRoot(plan, deps.gitOps, pin);
				} finally {
					deps.gitOps.cleanupRepositoryCredentials?.();
				}
			})()
		: prepareRunRoot());
	if ("submoduleWarnings" in runRoot) diagnostics.push(...(runRoot.submoduleWarnings ?? []));
	let preparedTools: PreparedToolEnvironment | undefined;
	if (resolvedWorkerProcess?.runtime?.developmentTools) {
		if (!deps.payload.developmentTools) {
			throw new Error("Development-tool settings are unavailable for an opted-in process");
		}
		preparedTools = await (deps.developmentTools ?? new MiseDevelopmentToolEnvironment()).prepare({
			config: deps.payload.developmentTools,
			repositories: projectSnapshots.map((project) => ({
				repositoryKey: project.key,
				workingDirectory: path.join(workspaceRoot, project.key),
			})),
			signal: deps.toolPreparationSignal,
			onProgress: deps.onToolPreparationProgress,
			onDiagnosticTrace: deps.onToolDiagnosticTrace,
		});
		for (const [key, value] of Object.entries(preparedTools.commandEnvironment)) {
			if (key === "PATH" || key.startsWith("MISE_")) process.env[key] = value;
		}
	}
	if (llmPayload) {
		const start =
			deps.payload.turnStart.state.kind === "starting" ||
			deps.payload.turnStart.state.kind === "accepted"
				? deps.payload.turnStart.state.start
				: null;
		if (!start || start.kind !== "llm")
			throw new Error("LLM worker start lacks resolved LLM inputs");
		const configuredProfile = llmPayload.configSnapshot.pi.model_profiles.find(
			(profile) => profile.id === start.model.profileId,
		);
		if (
			!configuredProfile ||
			configuredProfile.provider !== start.model.providerId ||
			configuredProfile.model_id !== start.model.modelId
		) {
			throw new Error("Resolved LLM start model does not match the worker model catalog");
		}
		managedModelProfileId = start.model.profileId;
		if (start.piResourceSnapshotDigest !== llmPayload.bootstrap.resourceBundle.digest) {
			throw new Error("LLM worker start resource digest does not match the delivered bundle");
		}
		if (
			deps.payload.processSnapshot.selectedTurnModelProfileId !== undefined &&
			deps.payload.processSnapshot.selectedTurnModelProfileId !== null &&
			deps.payload.processSnapshot.selectedTurnModelProfileId !== start.model.profileId
		) {
			throw new Error("Selected model profile does not match the resolved LLM start");
		}
		const root = llmPayload.configSnapshot.pi.agent_dir;
		managedAgentDir = resolveManagedPiAgentDir({
			agentDirRoot: root,
			instanceId: deps.instanceId,
			startOrLeaseId: deps.payload.workerLeaseId,
		});
		const deliveredBundle =
			llmPayload.bootstrap.resourceBundle.archiveBase64 === undefined
				? undefined
				: Buffer.from(llmPayload.bootstrap.resourceBundle.archiveBase64, "base64");
		if (deliveredBundle) {
			verifyCanonicalPiResourceBundle(deliveredBundle, llmPayload.bootstrap.resourceBundle.digest);
		}
		const resourceBundleInput = {
			bundlesDir: deps.payload.treePaths.piResourceBundlesDir,
			startRecordId: deps.payload.turnStart.id,
			digest: llmPayload.bootstrap.resourceBundle.digest,
			archiveBase64: llmPayload.bootstrap.resourceBundle.archiveBase64,
		};
		const persistedResourceBundle = persistPiResourceBundleForStart({
			...resourceBundleInput,
			...(deliveredBundle ? { deliveredBundle } : {}),
		});
		const bundle = deliveredBundle ?? (await persistedResourceBundle).bundle;
		await Promise.all([
			persistedResourceBundle,
			materializeCanonicalPiResourceBundle({
				bundle,
				digest: llmPayload.bootstrap.resourceBundle.digest,
				targetDir: managedAgentDir,
			}),
		]);
		const manifest = await readAndValidateManagedPiResourceManifest({
			agentDir: managedAgentDir,
			resourceDigest: llmPayload.bootstrap.resourceBundle.digest,
			start,
		});
		const deliveredCredential = llmPayload.bootstrap.credential;
		await writeManagedPiCredentialFiles(
			managedAgentDir,
			buildManagedPiCredentialFiles({
				manifest,
				credential: deliveredCredential,
				providerId: start.model.providerId,
			}),
		);
		await assertManagedPiCredentialFiles({
			agentDir: managedAgentDir,
			manifest,
			credential: deliveredCredential,
		});
		const prepared = await deps.piFactory.prepareManagedBootstrap({
			agentDir: managedAgentDir,
			workspaceRoot,
			sessionCwd,
			configSnapshot: llmPayload.configSnapshot,
			piConfig: resolvedPiConfig,
			manifest,
			expectedModel: { providerId: start.model.providerId, modelId: start.model.modelId },
		});
		if (
			prepared.resolvedModel.providerId !== start.model.providerId ||
			prepared.resolvedModel.modelId !== start.model.modelId
		) {
			throw new Error("Prepared Pi model does not match the resolved LLM start");
		}
		diagnostics.push(...prepared.diagnostics);
		loadedAgentsFiles = prepared.loadedAgentsFiles;
		loadedSkillFiles = prepared.loadedSkillFiles;
		const credentialRevision = deliveredCredential?.revision ?? null;
		if (deliveredCredential && credentialRevision !== null) {
			credentialRefresh = {
				agentDir: managedAgentDir,
				declaredCredentialPaths: manifest.declaredCredentialPaths,
				providerId: deliveredCredential.providerId,
				revision: credentialRevision,
			};
		}
		const preparedStart =
			deps.payload.turnStart.state.kind === "accepted"
				? deps.payload.acceptedPreparedStart
				: await prepareFreshLlmTurnStart({
						payload: deps.payload,
						processSnapshot,
						resolvedWorkerProcess,
						piFactory: deps.piFactory,
						sessionCwd,
						pendingInputs,
					});
		if (!preparedStart) {
			throw new Error("Accepted LLM worker start lacks its original prepared tree start");
		}
		receipt = {
			kind: "llm",
			startRecordId: deps.payload.turnStart.id,
			workerLeaseId: deps.payload.workerLeaseId,
			receiptEpoch: deps.payload.workerLeaseId,
			verifiedResourceSnapshotDigest: llmPayload.bootstrap.resourceBundle.digest,
			credentialRevision,
			loadedResourceIds: prepared.loadedResourceIds,
			resolvedModel: { providerId: start.model.providerId, modelId: start.model.modelId },
			preparedStart,
			readyAt: deps.scheduler.now().toISOString(),
		};
	} else {
		receipt = {
			kind: "automatic",
			startRecordId: deps.payload.turnStart.id,
			workerLeaseId: deps.payload.workerLeaseId,
			receiptEpoch: deps.payload.workerLeaseId,
			readyAt: deps.scheduler.now().toISOString(),
		};
	}
	// Pi credentials are file-backed after bootstrap. The complete result and
	// deferred activation must not retain or mutate the IPC credential values.
	const startPayload = withoutCredentialValues(deps.payload);
	const activation: PreparedStartActivation = {
		startPayload,
		managedAgentDir,
		managedModelProfileId,
		workspaceRoot,
		sessionCwd,
		processSnapshot,
		resolvedPiConfig,
	};

	return {
		startPayload,
		resolvedWorkerProcess,
		projectSnapshots,
		processSnapshot,
		activation,
		resolvedPiConfig,
		diagnostics,
		readyPayload: {
			resumed: deps.payload.resume,
			primaryTreeFile: deps.payload.treePaths.primaryTreeFile,
			workspaceRoot: deps.payload.treePaths.workspaceRoot,
			aggregatedAgentsSources: runRoot.aggregatedAgentsMdSources,
			loadedSkills: runRoot.loadedSkills,
			loadedAgentsFiles,
			loadedSkillFiles,
			rootEntryId: null,
			receipt,
			...(preparedTools
				? {
						developmentTools: {
							miseVersion: preparedTools.miseVersion,
							repositories: preparedTools.repositories.map((repository) => ({
								repositoryKey: repository.repositoryKey,
								tools: repository.tools,
							})),
							warnings: preparedTools.warnings,
						},
					}
				: {}),
		},
		pendingInputs,
		...(credentialRefresh ? { credentialRefresh } : {}),
	};
}
