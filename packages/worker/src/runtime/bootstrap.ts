import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { ProcessInstance, ProcessProject, WorkerBootstrapReceipt } from "@leitwerk-dev/domain";
import type { ResolvedWorkerProcess } from "@leitwerk-dev/extension-runtime";
import type { RepositoryCredentialRequirement } from "@leitwerk-dev/process-sdk";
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
import type { PiManagedBootstrapResult, PiTreeHandle, PiTreeHandleFactory } from "../pi-adapter.js";
import {
	materializeCanonicalPiResourceBundle,
	persistPiResourceBundleForStart,
	verifyCanonicalPiResourceBundle,
} from "../pi-resource-bundle.js";
import {
	prepareFreshLlmTurnStart,
	restorePrimaryPathLeaf,
	type TreePositionInput,
} from "../turn-tree-planning.js";
import {
	buildProcessSnapshotSeed,
	inputDeliveryToItem,
	projectSnapshotsFromPayload,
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
export interface PreparedStartActivation extends TreePositionInput {
	preparedPi: PiManagedBootstrapResult | null;
	processSnapshot: ProcessInstance;
}

/** @internal */
export interface BootstrapWorkerRuntimeResult {
	activation: PreparedStartActivation;
	resolvedWorkerProcess?: ResolvedWorkerProcess;
	projectSnapshots: ProcessProject[];
	diagnostics: string[];
	readyPayload: WorkerReadyPayload & {
		/** @internal */
		rootEntryId: string | null;
	};
	pendingInputs: InputItem[];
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

export async function activatePreparedStart(
	prepared: PreparedStartActivation,
): Promise<AcceptedStartActivationResult> {
	if (!prepared.preparedPi) return { piHandle: null, diagnostics: [] };
	const piHandle = await prepared.preparedPi.open();
	try {
		const diagnostics = await restorePrimaryPathLeaf(piHandle, prepared.processSnapshot, prepared);
		return { piHandle, diagnostics };
	} catch (error) {
		await piHandle.close();
		throw error;
	}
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
	const runtime = resolvedWorkerProcess?.runtime;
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

	const prepareRunRoot = async () => {
		const git = deps.gitOps;
		const checkout = runtime?.repositoryCheckout ?? "eager";
		if (pin) {
			if (
				!git.configureRepositoryCredentials ||
				!git.cleanupRepositoryCredentials ||
				runtime?.developmentTools ||
				runtime?.repositorySubmodules ||
				checkout !== "eager"
			)
				throw new Error("Pinned inspection checkout requires isolated eager preparation");
			try {
				git.configureRepositoryCredentials(repositoryCredentials);
				return await materializePinnedRunRoot(plan, git, pin);
			} finally {
				git.cleanupRepositoryCredentials();
			}
		}
		if (checkout === "none") {
			await mkdir(workspaceRoot, { recursive: true });
			return { aggregatedAgentsMdSources: [], loadedSkills: [] };
		}
		if (checkout === "on_demand") return prepareOnDemandRunRoot(plan, git);
		return materializeRunRoot(plan, git, deps.payload.resume);
	};

	const pendingInputs = (deps.payload.pendingInputs ?? []).map(inputDeliveryToItem);
	const diagnostics: string[] = [];
	let preparedPi: PiManagedBootstrapResult | null = null;
	let credentialRefresh: BootstrapWorkerRuntimeResult["credentialRefresh"];
	let receipt: WorkerBootstrapReceipt;
	const runRoot = await prepareRunRoot();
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
		const resolvedPiConfig = resolveProcessPiConfig({
			processPiConfig: resolvedWorkerProcess?.piConfig,
			turns: resolvedWorkerProcess?.turns?.values(),
			promptTemplates: llmPayload.workerPiConfig,
			templateContext: createTemplateContext({
				params: resolvedWorkerProcess?.params,
				process: processSnapshot,
				projects: projectSnapshots,
			}),
		});
		const sessionCwd = resolvedPiConfig.sessionCwd
			? path.resolve(workspaceRoot, resolvedPiConfig.sessionCwd)
			: workspaceRoot;
		const managedAgentDir = resolveManagedPiAgentDir({
			agentDirRoot: llmPayload.workerPiConfig.agentDir,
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
		preparedPi = await deps.piFactory.prepareManagedBootstrap({
			instanceId: deps.instanceId,
			treeFile: llmPayload.treePaths.primaryTreeFile,
			resume: llmPayload.resume,
			agentDir: managedAgentDir,
			workspaceRoot,
			sessionCwd,
			piConfig: resolvedPiConfig,
			manifest,
			...(llmPayload.iteration ? { iteration: llmPayload.iteration } : {}),
		});
		if (
			preparedPi.resolvedModel.providerId !== start.model.providerId ||
			preparedPi.resolvedModel.modelId !== start.model.modelId
		) {
			await preparedPi.dispose();
			throw new Error("Prepared Pi model does not match the resolved LLM start");
		}
		diagnostics.push(...preparedPi.diagnostics);
		const credentialRevision = deliveredCredential?.revision ?? null;
		if (deliveredCredential && credentialRevision !== null) {
			credentialRefresh = {
				agentDir: managedAgentDir,
				declaredCredentialPaths: manifest.declaredCredentialPaths,
				providerId: deliveredCredential.providerId,
				revision: credentialRevision,
			};
		}
		receipt = {
			kind: "llm",
			startRecordId: deps.payload.turnStart.id,
			workerLeaseId: deps.payload.workerLeaseId,
			receiptEpoch: deps.payload.workerLeaseId,
			verifiedResourceSnapshotDigest: llmPayload.bootstrap.resourceBundle.digest,
			credentialRevision,
			loadedResourceIds: preparedPi.loadedResourceIds,
			resolvedModel: preparedPi.resolvedModel,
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
	// Activation retains tree position and prepared services only. Credential
	// values and the bundle archive can be released with the start message.
	const { turnStart, resume, resumeLeafEntryId, retryForkPiEntryId } = deps.payload;
	return {
		activation: {
			turnStart,
			resume,
			resumeLeafEntryId,
			retryForkPiEntryId,
			processSnapshot,
			preparedPi,
		},
		resolvedWorkerProcess,
		projectSnapshots,
		diagnostics,
		readyPayload: {
			resumed: deps.payload.resume,
			primaryTreeFile: deps.payload.treePaths.primaryTreeFile,
			workspaceRoot: deps.payload.treePaths.workspaceRoot,
			aggregatedAgentsSources: runRoot.aggregatedAgentsMdSources,
			loadedSkills: runRoot.loadedSkills,
			loadedAgentsFiles: preparedPi?.loadedAgentsFiles ?? [],
			loadedSkillFiles: preparedPi?.loadedSkillFiles ?? [],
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
