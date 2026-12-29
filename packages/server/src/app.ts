import type { spawn } from "node:child_process";
import path from "node:path";
import cookie from "@fastify/cookie";
import {
	type DiscoveredExtensionEntry,
	type ExtensionCatalog,
	type LeitwerkRuntimeLane,
	serializeResolvedExtensionEntries,
	setupServerExtensions,
} from "@leitwerk-dev/extension-runtime";
import type {
	LauncherModelProfileSummary,
	ProvidedCapability,
	ServerExtensionEventMap,
} from "@leitwerk-dev/process-sdk";
import {
	parseDurationMs,
	scopedSettingsCapability,
	topicWikiCapability,
} from "@leitwerk-dev/process-sdk";
import type { ModelProfileSnapshot } from "@leitwerk-dev/protocol";
import { DEFAULT_SESSION_TRANSFER_LIMITS } from "@leitwerk-dev/session-transfer";
import Fastify, { type FastifyInstance, type FastifyServerOptions } from "fastify";
import { createAuthService } from "./auth/auth-service.js";
import { getDefaultConfig, type LeitwerkConfig, validateResolvedConfig } from "./config/index.js";
import {
	closeDatabase,
	createDatabase,
	createInMemoryDatabase,
	type LeitwerkDb,
} from "./db/database.js";
import { createAllRepos, createCredentialCipherFromEnvironment } from "./db/repositories.js";
import { createTopicWikiRepo } from "./db/topic-wiki-repo.js";
import { createWatcherCheckRepo } from "./db/watcher-check-repo.js";
import { buildExtensionUiCatalog, type ExtensionUiCatalog } from "./extension-ui/catalog.js";
import { createExtensionHost, type ExtensionHost } from "./extensions/extension-host.js";
import { createExternalSourceService } from "./external-source-service.js";
import {
	createFutureExecutionLifecycle,
	type FutureExecutionLifecycle,
} from "./future-execution/index.js";
import {
	createIntegrationToolRequestService,
	IntegrationToolRegistry,
} from "./integration-tool-registry.js";
import { createLaunchCoordinator, type LaunchCoordinator } from "./launch-coordinator.js";
import { createLaunchPipeline } from "./launch-pipeline.js";
import { createLauncherRecentValuesService } from "./launcher-recent-values-service.js";
import {
	createBuiltinPiServerAdapter,
	createModelProviderCredentialService,
	createModelProviderRegistry,
	createModelProviderServerAdapterRegistry,
	createModelStatusCache,
	defaultModelProviderCredentialStatus,
	type ModelProviderCredentialStatusResolver,
	type ModelProviderRegistry,
	type ModelProviderServerAdapterRegistry,
	type ModelStatusCache,
} from "./model-providers/index.js";
import {
	createPiResourceBundleCache,
	createPiResourceBundlePinReconciler,
} from "./pi-resources/index.js";
import { createPollingCoordinator } from "./polling-coordinator.js";
import { buildProcessActionRegistry } from "./process-action-registry.js";
import { createProcessDeletionService } from "./process-deletion-service.js";
import { createProcessEngine } from "./process-engine/engine.js";
import { reconcileProcessesOnStartup } from "./process-engine/startup-reconciliation.js";
import { prepareCreatedTurnStarts } from "./process-engine/turn-start-preflight.js";
import type { ProcessGraphRegistry } from "./process-graph.js";
import { createProcessFromLaunchPlan } from "./process-launch-executor.js";
import { buildProcessLauncherRegistry } from "./process-launcher-registry.js";
import { createServerProcessModelPolicy } from "./process-model-policy/index.js";
import {
	applyProcessModelAvailabilityTransitions,
	reconcilePersistedProcessModelIntegrity,
	recoverModelAvailabilityFailures,
} from "./process-model-reconciliation.js";
import {
	createLauncherModelConfigService,
	createProcessModelSelection,
} from "./process-model-selection.js";
import { createProcessOperationCoordinator } from "./process-operation-coordinator.js";
import { listVisibleActionsForProcess as listVisibleOperatorActionsForProcess } from "./process-operator-attention.js";
import { createProcessQuestionService } from "./process-question-service.js";
import {
	assertProcessRuntimeAvailable,
	resolveKubernetesDockerConfig,
} from "./process-runtime-availability.js";
import {
	createFileBackedProcessSessionSnapshotStore,
	ProcessSessionReader,
} from "./process-session-store.js";
import {
	createProcessTitleGenerator,
	type ProcessTitleGenerator,
	TITLE_SYSTEM_PROMPT,
} from "./process-title-generator.js";
import { buildProcessWatcherRegistry } from "./process-watcher-registry.js";
import {
	createProjectMutationService,
	type ProjectMutationService,
} from "./project-mutation-service.js";
import { RepositoryCredentialService } from "./repository-credentials/service.js";
import { ResultImageStore } from "./result-image-store.js";
import type { RouteDeps } from "./routes/processes.js";
import { createScopedSettingsService } from "./scoped-settings-service.js";
import { collectCleanupErrors, createAppLifecycle } from "./server-bootstrap/app-lifecycle.js";
import { buildHostCapabilities } from "./server-bootstrap/build-host-capabilities.js";
import {
	createDevelopmentReload,
	hasUnfinishedWork,
} from "./server-bootstrap/development-reload.js";
import { loadServerExtensionCatalog } from "./server-bootstrap/load-extension-catalog.js";
import { registerHttp } from "./server-bootstrap/register-http.js";
import { registerWebsocket } from "./server-bootstrap/register-websocket.js";
import { resolveServerTlsOptions } from "./server-topology.js";
import { createProjectedSessionSnapshotStore } from "./session-summary-projection.js";
import { createSessionTransferHelperRelays } from "./session-transfer-helper-relays.js";
import { createSessionTransferService } from "./session-transfer-service.js";
import { importBundledSkills } from "./skills/bundled-skills.js";
import { createSkillCatalogService } from "./skills/catalog-service.js";
import { importExtensionSkills } from "./skills/extension-importer.js";
import {
	createDiagnosticTraceWriter,
	createIpcHandler,
	type IpcHandler,
} from "./supervisor/ipc-handler.js";
import { createRecoveryBackoff } from "./supervisor/recovery-backoff.js";
import { startStaleHeartbeatWatchdog } from "./supervisor/stale-heartbeat-watchdog.js";
import { createStartupRecovery } from "./supervisor/startup-recovery.js";
import { createWorkerSupervisor, type WorkerSupervisor } from "./supervisor/worker-supervisor.js";
import {
	createWorkerWebSocketIpcManager,
	type WorkerWebSocketIpcManager,
} from "./supervisor/worker-websocket-ipc.js";
import { createToolApprovalGate } from "./tool-approval-gate.js";
import { recordTurnProgress } from "./turn-progress.js";
import { createTurnWaitService } from "./turn-wait-service.js";
import { createWatcherCheckService } from "./watcher-check-service.js";
import { registerWikiTools } from "./wiki-tools.js";
import {
	cleanupRetainedProcessVolumes,
	planProcessVolumeRetentionCleanup,
} from "./worker-runners/process-volume-retention.js";
import type {
	ProcessStateExporter,
	ProcessStateExportHelperRelayProvider,
	ProcessVolume,
	WorkerRunner,
} from "./worker-runners/types.js";
import { defaultWorkerRuntimeProfile } from "./worker-runtime-profile-selection.js";
import { type Broadcaster, createBroadcaster } from "./ws/broadcast.js";

/** @public */
export interface AppOptions {
	/** Clock and cadence seam for readiness integration tests. @internal */
	turnWait?: {
		/** @internal */
		now?: () => number;
		/** @internal */
		pollIntervalMs?: number;
		/** @internal */
		timeoutMs?: number;
	};
	config?: LeitwerkConfig;
	/** @internal */
	db?: LeitwerkDb;
	/** @internal */
	logger?: FastifyServerOptions["logger"];
	/** @internal */
	extensionCatalog?: ExtensionCatalog | Promise<ExtensionCatalog>;
	/** @internal */
	resolvedExtensionEntries?: readonly DiscoveredExtensionEntry[];
	extensionLoadingStartDir?: string;
	/** Runtime lane override for extension UI assets. @internal */
	extensionUiRuntimeLane?: LeitwerkRuntimeLane;
	/** Pre-provided capabilities injected before extensions are set up (e.g. fake adapters for testing). @internal */
	preProvidedCapabilities?: readonly ProvidedCapability[];
	/** @internal */
	processTitleGenerator?: ProcessTitleGenerator;
	/** Test/custom seam for supplying a concrete container runner implementation. @internal */
	workerRunnerRuntime?: {
		/** @internal */
		runner: WorkerRunner;
		/** @internal */
		volume?: ProcessVolume;
		/** @internal */
		exporter: ProcessStateExporter;
		/** @internal */
		webSocketIpc?: WorkerWebSocketIpcManager;
	};
	/** Local runner spawn seam for tests/dev only. @public */
	localWorkerSpawnImpl?: typeof spawn;
	/** Enable idle reloads and direct local workers to the private backend. @internal */
	development?: { localWorkerServerUrl: string };
	/** Test seam shared by local Docker admission and worker startup. @public */
	localWorkerDockerPreflightImpl?: (timeoutMs: number) => Promise<void>;
	/** Credential-store seam. Declared credential providers default unavailable until it is wired. @internal */
	modelProviderCredentialStatus?: ModelProviderCredentialStatusResolver;
}

/** @public */
export interface ServerListenOptions {
	host?: string;
	port?: number;
	/** Only for unauthenticated loopback fixtures. @public */
	useBoundAddressAsBaseUrl?: boolean;
}

/** @public */
export interface ServerListenResult {
	address: string;
	port: number;
}

/** @public */
export interface AppContext {
	app: FastifyInstance;
	/** @internal */
	db: LeitwerkDb;
	/** @internal */
	broadcaster: Broadcaster;
	/** @internal */
	config: LeitwerkConfig;
	deps: RouteDeps;
	/** @internal */
	modelProviderRegistry: ModelProviderRegistry;
	/** @internal */
	modelProviderServerAdapters: ModelProviderServerAdapterRegistry;
	/** @internal */
	modelStatusCache: ModelStatusCache;
	/** @internal */
	extensionUiCatalog: ExtensionUiCatalog;
	/** @internal */
	processGraphs: ProcessGraphRegistry;
	/** @internal */
	extensionHost: ExtensionHost;
	/** @internal */
	projectMutations: ProjectMutationService;
	/** @internal */
	ipcHandler: IpcHandler;
	supervisor: WorkerSupervisor;
	listen(options?: ServerListenOptions): Promise<ServerListenResult>;
	close(): Promise<void>;
	/** @internal */
	isReady(): boolean;
	/** Fence mutations and pause pollers until shutdown or cancellation. @internal */
	pauseForDevelopmentReload?(signal?: AbortSignal): Promise<boolean>;
}

function createConfiguredDatabase(config: LeitwerkConfig): LeitwerkDb {
	return config.storage.sqlite_path === ":memory:"
		? createInMemoryDatabase()
		: createDatabase({ sqlitePath: config.storage.sqlite_path });
}

function configuredExporterProfile(config: LeitwerkConfig): {
	image: string | undefined;
	imagePullPolicy: string | undefined;
} {
	const profileId = defaultWorkerRuntimeProfile(config);
	const profile = profileId ? config.worker_runtime_profiles?.[profileId] : undefined;
	return { image: profile?.image, imagePullPolicy: profile?.image_pull_policy };
}

async function createConfiguredWorkerRunnerRuntime(input: {
	config: LeitwerkConfig;
	webSocketIpc: WorkerWebSocketIpcManager;
	provided?: AppOptions["workerRunnerRuntime"];
	helperRelays: ProcessStateExportHelperRelayProvider;
	onVolumePoolError: (error?: unknown) => void;
	onImagePreparationEvent: NonNullable<
		Parameters<
			typeof import("./worker-runners/kubernetes-worker-runner.js").createKubernetesWorkerRunner
		>[0]["imagePreload"]
	>["onEvent"];
	localWorkerSpawnImpl?: AppOptions["localWorkerSpawnImpl"];
	localWorkerDockerPreflightImpl?: AppOptions["localWorkerDockerPreflightImpl"];
}): Promise<{
	runner: WorkerRunner;
	volume?: ProcessVolume;
	exporter: ProcessStateExporter;
	webSocketIpc: WorkerWebSocketIpcManager;
	preparation?: { start(): void; stop(): Promise<void> };
}> {
	if (input.provided) {
		return {
			...input.provided,
			webSocketIpc: input.provided.webSocketIpc ?? input.webSocketIpc,
		};
	}
	if (input.config.workers.runner === "local") {
		const { createLocalWorkerRunner } = await import("./worker-runners/local-worker-runner.js");
		const created = createLocalWorkerRunner({
			command: input.config.local_worker?.command,
			args: input.config.local_worker?.args,
			processWorkspacesDir: input.config.storage.process_workspaces_dir,
			treeFilesDir: input.config.storage.tree_files_dir,
			allowHostDocker: input.config.local_worker?.allow_host_docker,
			localWorkerSpawnImpl: input.localWorkerSpawnImpl,
			dockerPreflightImpl: input.localWorkerDockerPreflightImpl,
		});
		return { ...created, webSocketIpc: input.webSocketIpc };
	}
	if (input.config.workers.runner === "kubernetes") {
		const [{ createKubernetesWorkerRunner }, { createInClusterKubernetesApiClient }] =
			await Promise.all([
				import("./worker-runners/kubernetes-worker-runner.js"),
				import("./worker-runners/kubernetes-http-client.js"),
			]);
		const processVolume = input.config.kubernetes?.process_volume;
		const kubernetesDocker = resolveKubernetesDockerConfig(input.config);
		const pod = input.config.kubernetes?.pod;
		const exporterProfile = configuredExporterProfile(input.config);
		const kubernetesClient = createInClusterKubernetesApiClient({
			apiServerUrl: input.config.kubernetes?.api_server_url,
		});
		const created = createKubernetesWorkerRunner({
			client: kubernetesClient,
			reclaimOnClose: processVolume?.reclaim_on_close === true,
			preProvision: processVolume?.pre_provision
				? { ...processVolume.pre_provision, onError: input.onVolumePoolError }
				: undefined,
			imagePreload: input.config.kubernetes?.image_preload?.enabled
				? {
						images: Object.values(input.config.worker_runtime_profiles ?? {}).map(
							(profile) => profile.image,
						),
						onEvent: input.onImagePreparationEvent,
					}
				: undefined,
			processNamespacePrefix:
				input.config.kubernetes?.process_namespace_prefix ?? "leitwerk-process-",
			volume: {
				size: processVolume?.size ?? "20Gi",
				accessModes: processVolume?.access_modes ?? ["ReadWriteOnce"],
				mountPath: processVolume?.mount_path ?? "/state",
				...(processVolume?.storage_class_name
					? { storageClassName: processVolume.storage_class_name }
					: {}),
			},
			docker: kubernetesDocker,
			serverCaFile: input.config.kubernetes?.server_ca_file,
			serverNamespace: input.config.kubernetes?.server_namespace ?? "leitwerk-system",
			serverUrl: input.config.kubernetes?.server_url,
			exporterImage: exporterProfile.image,
			exporterImagePullPolicy: exporterProfile.imagePullPolicy,
			helperRelays: input.helperRelays,
			imagePullSecretCopies: input.config.kubernetes?.image_pull_secret_copies?.map((copy) => ({
				sourceName: copy.source_name,
				targetName: copy.target_name,
			})),
			pod: {
				workerServiceAccount: input.config.kubernetes?.worker_service_account,
				imagePullSecrets: input.config.kubernetes?.image_pull_secrets,
				...(pod
					? {
							annotations: pod.annotations,
							nodeSelector: pod.node_selector,
							tolerations: pod.tolerations,
							hostAliases: pod.host_aliases,
						}
					: {}),
			},
		});
		return { ...created, webSocketIpc: input.webSocketIpc };
	}
	const [{ createDockerWorkerRunner }, { createDockerEngineHttpClient }] = await Promise.all([
		import("./worker-runners/docker-worker-runner.js"),
		import("./worker-runners/docker-engine-http-client.js"),
	]);
	const dockerVolume = input.config.docker?.process_volume;
	const exporterProfile = configuredExporterProfile(input.config);
	const created = createDockerWorkerRunner({
		engine: createDockerEngineHttpClient({
			socket: input.config.docker?.socket ?? "unix:///var/run/docker.sock",
		}),
		volume: {
			mode: dockerVolume?.mode ?? "bind",
			hostRoot: dockerVolume?.host_root ?? "/var/lib/leitwerk/processes",
			mountPath: dockerVolume?.mount_path ?? "/state",
		},
		defaultNetwork: input.config.docker?.network ?? "leitwerk",
		privateDaemonIsolation: input.config.docker?.private_daemon?.isolation,
		serverCaFile: input.config.docker?.server_ca_file,
		serverUrl: input.config.docker?.server_url,
		exporterImage: exporterProfile.image,
		helperRelays: input.helperRelays,
	});
	return { ...created, webSocketIpc: input.webSocketIpc };
}

/** @public */
export async function createAppContext(opts: AppOptions = {}): Promise<AppContext> {
	const startupStartedAt = performance.now();
	let previousStartupMark = startupStartedAt;
	const config = opts.config ?? getDefaultConfig();
	const configErrors = validateResolvedConfig(config as unknown as Record<string, unknown>);
	if (configErrors.length > 0) {
		throw new Error(`Invalid config:\n${configErrors.join("\n")}`);
	}
	// Internal worker → server TLS (default off). Public UI/API HTTPS terminates
	// at a reverse proxy; this only secures the internal IPC listener.
	const tlsOptions = resolveServerTlsOptions(config);
	const app = Fastify({
		logger: opts.logger ?? true,
		...(tlsOptions
			? {
					https: {
						cert: tlsOptions.cert,
						key: tlsOptions.key,
						...(tlsOptions.ca !== undefined ? { ca: tlsOptions.ca } : {}),
						requestCert: tlsOptions.requestCert,
						rejectUnauthorized: tlsOptions.rejectUnauthorized,
					},
				}
			: {}),
	});
	const reload = opts.development ? createDevelopmentReload(app) : undefined;
	const markStartup = (stage: string): void => {
		const now = performance.now();
		app.log.info(
			{
				startupStage: stage,
				stageDurationMs: Math.round((now - previousStartupMark) * 10) / 10,
				totalDurationMs: Math.round((now - startupStartedAt) * 10) / 10,
			},
			"Server startup stage complete",
		);
		previousStartupMark = now;
	};
	let finishCleanup: (() => Promise<void>) | undefined;
	let stopAcquiredWorkers: (() => Promise<void>) | undefined;
	let closeOwnedDatabase: (() => void) | undefined;
	const preCloseCleanup: Array<() => void | Promise<void>> = [];
	try {
		await app.register(cookie);
		markStartup("fastify_plugins");
		const ownsDb = !opts.db;
		const db = opts.db ?? createConfiguredDatabase(config);
		if (ownsDb) closeOwnedDatabase = () => closeDatabase(db);
		preCloseCleanup.push(() => stopAcquiredWorkers?.());
		app.addHook("onClose", async () => {
			await finishCleanup?.();
		});
		markStartup("database");
		const { resolvedExtensionEntries, extensionCatalog } = await loadServerExtensionCatalog({
			config,
			extensionCatalog: opts.extensionCatalog,
			resolvedExtensionEntries: opts.resolvedExtensionEntries,
			extensionLoadingStartDir: opts.extensionLoadingStartDir,
		});
		markStartup("extension_catalog");
		const modelProviderRegistry = createModelProviderRegistry({
			sets: extensionCatalog.modelProviders,
			piContributions: extensionCatalog.piContributions,
			extensionConfig: config.extensions ?? {},
			modelProfiles: config.pi.model_profiles,
			titleModelProfileId: config.pi.process_title_generation.model_profile,
		});
		const credentialCipher = createCredentialCipherFromEnvironment();
		const repos = createAllRepos(db, {
			...(credentialCipher ? { credentialCipher } : {}),
		});
		const extensionSkills = await importExtensionSkills(extensionCatalog.modules);
		repos.transaction((transactionRepos) => {
			transactionRepos.skills.reconcileExtensions(extensionSkills);
			// Directly configured skills are no longer supported. Deactivate any left by an older release.
			transactionRepos.skills.reconcile([]);
			transactionRepos.skills.backfillDependencies();
		});
		const skillCatalog = createSkillCatalogService({
			repositories: config.skill_repositories ?? [],
			repos,
			bundledSkills: await importBundledSkills(extensionCatalog.piContributions),
		});
		await skillCatalog.refresh();
		markStartup("skill_catalog");
		if (!credentialCipher && repos.providerCredentials.count() > 0) {
			throw new Error(
				"Encrypted provider credentials exist but LEITWERK_CREDENTIAL_ENCRYPTION_KEY is unavailable",
			);
		}
		const modelProviderCredentials = createModelProviderCredentialService({
			registry: modelProviderRegistry,
			repo: repos.providerCredentials,
		});
		modelProviderCredentials.initialize();
		const modelStatusCache = createModelStatusCache({
			registry: modelProviderRegistry,
			// Restorations after a restart must be newer than starts still waiting for a model.
			initialRevision: repos.turnStarts
				.listCurrentPreparationFailures()
				.reduce((latest, { state }) => Math.max(latest, state.availabilityRevision ?? 0), 0),
			modelProfiles: config.pi.model_profiles,
			credentialStatus:
				opts.modelProviderCredentialStatus ??
				(modelProviderRegistry.size > 0
					? modelProviderCredentials.status
					: defaultModelProviderCredentialStatus),
		});
		await modelStatusCache.refresh();
		const modelProviderServerAdapters = await createModelProviderServerAdapterRegistry({
			registry: modelProviderRegistry,
			modelProfiles: config.pi.model_profiles,
			credentials: modelProviderCredentials,
			createBuiltinAdapter: (providerId) => createBuiltinPiServerAdapter(providerId),
		});
		const piResourceBundles = createPiResourceBundleCache();
		const piResourceBundlePins = createPiResourceBundlePinReconciler({
			turnStarts: repos.turnStarts,
			turnRecords: repos.turnRecords,
			bundleCache: piResourceBundles,
		});
		markStartup("model_providers");

		const broadcaster = createBroadcaster();
		repos.topicWiki = createTopicWikiRepo(db, (topicId) =>
			broadcaster.sendDurable("wiki.updated", { topicId }),
		);
		const processOperations = createProcessOperationCoordinator();
		const processGraphs = extensionCatalog.processes;
		const processActionRegistry = buildProcessActionRegistry(extensionCatalog);
		const integrationTools = new IntegrationToolRegistry(repos.externalWrites, reload?.pending);
		const scopedSettings = createScopedSettingsService({
			repos,
			catalog: extensionCatalog,
			config,
			modelChoices: () =>
				config.pi.model_profiles.map((profile) => {
					const status = modelStatusCache
						.snapshot()
						.profiles.find((entry) => entry.profileId === profile.id);
					return {
						value: profile.id,
						labels: [...new Set(profile.labels ?? [])],
						label: `${profile.id} — ${profile.provider}/${profile.model_id}`,
						...(status?.availability === "available"
							? {}
							: { disabledReason: status?.safeReason ?? "Model unavailable" }),
					};
				}),
		});
		const processModelPolicy = createServerProcessModelPolicy({
			capabilities: (providerId, modelId) => {
				const provider = modelProviderRegistry.require(providerId);
				return provider.definition.capabilities?.({ config: provider.config, modelId }) ?? {};
			},
			scopedSettings,
			config,
			processGraphs,
			processActionRegistry,
		});
		const extensionUiCatalog = await buildExtensionUiCatalog(
			extensionCatalog.modules,
			opts.extensionUiRuntimeLane ? { runtimeLane: opts.extensionUiRuntimeLane } : {},
		);
		markStartup("extension_ui_catalog");
		const launcherModelProfiles: LauncherModelProfileSummary[] = config.pi.model_profiles.map(
			(profile: ModelProfileSnapshot): LauncherModelProfileSummary => ({
				labels: [...new Set(profile.labels ?? [])],
				default: profile.default ?? false,
				id: profile.id,
				provider: profile.provider,
				modelId: profile.model_id,
				thinkingLevel: profile.thinking_level ?? "off",
			}),
		);
		const launcherModelProfilesById = new Map(
			launcherModelProfiles.map((profile) => [profile.id, profile] as const),
		);
		const getModelProfilesForProcess = (processId: string) => {
			return processModelPolicy
				.project({
					kind: "profile_options",
					target: { kind: "process_default" },
					processId,
					availability: modelStatusCache.snapshot(),
				})
				.map((profile) => launcherModelProfilesById.get(profile.id))
				.filter(
					(
						profile: LauncherModelProfileSummary | undefined,
					): profile is LauncherModelProfileSummary => profile !== undefined,
				);
		};
		const launcherService = buildProcessLauncherRegistry(extensionCatalog, {
			logger: { warn: (message) => app.log.warn(message) },
			modelProfiles: launcherModelProfiles,
			commitMessages: config.commit_messages,
			getModelProfilesForProcess,
		});
		const watcherChecks = createWatcherCheckService(createWatcherCheckRepo(db));
		const processWatcherService = buildProcessWatcherRegistry(extensionCatalog, config, {
			modelProfiles: launcherModelProfiles,
			getModelProfilesForProcess,
			processModelPolicy,
		});
		const workerWebSocketIpc = createWorkerWebSocketIpcManager();
		// This window must open before listen(): workers from the previous server
		// process can reconnect as soon as the socket accepts connections, before
		// startup adoption has registered their worker ids.
		workerWebSocketIpc.setUnknownWorkerConnectionsRetryable(true);
		const serverEpoch = `epoch_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
		const sessionSnapshots = createProjectedSessionSnapshotStore(
			createFileBackedProcessSessionSnapshotStore(config.storage.tree_files_dir),
			repos,
		);
		for (const process of repos.processes.listAll()) await sessionSnapshots.backfill(process.id);
		const sessionReader = new ProcessSessionReader(sessionSnapshots);
		const resultImages = new ResultImageStore({
			rootDir: path.join(config.storage.tree_files_dir, "result-images"),
		});
		const authService = createAuthService({ config, repos, logger: app.log });
		await registerWebsocket(app, broadcaster, workerWebSocketIpc, authService);
		const extensionHost = createExtensionHost<ServerExtensionEventMap>(reload?.pending);
		let launchCoordinator: LaunchCoordinator | undefined;
		let applyGeneratedFutureExecutionTitle: NonNullable<
			Parameters<typeof createProcessTitleGenerator>[0]["futureExecutionTitleApplier"]
		> = async () => ({
			kind: "failed",
			error: "Future execution lifecycle is not initialized",
		});
		const processTitles: ProcessTitleGenerator | undefined =
			opts.processTitleGenerator ??
			(config.pi.process_title_generation.model_profile === null
				? undefined
				: createProcessTitleGenerator({
						modelPolicyError: (processId, modelProfileId) => {
							const result = processModelPolicy.evaluate({
								kind: "runtime_selection",
								target: { kind: "process_default" },
								processId,
								selection: {
									modelProfileId,
									provenance: { kind: "inherited", source: "fixed_purpose" },
								},
								availability: modelStatusCache.snapshot(),
							});
							return result.ok ? null : `Title model '${modelProfileId}' blocked: ${result.code}`;
						},
						config,
						repos,
						broadcaster,
						extensionHost,
						futureExecutionTitleApplier: (input) => applyGeneratedFutureExecutionTitle(input),
						refreshLaunchStep: (id) => launchCoordinator?.refresh(id),
						logger: {
							warn: (message, details) => app.log.warn(details ?? {}, message),
						},
						runtime: {
							generateTitle: ({ prompt, maxTokens, providerOptions }) =>
								modelProviderServerAdapters.generateText({
									profileId: config.pi.process_title_generation.model_profile as string,
									prompt,
									systemPrompt: TITLE_SYSTEM_PROMPT,
									maxTokens,
									request: providerOptions,
								}),
						},
					}));

		const baseDeps = {
			...repos,
			broadcaster,
			processOperations,
		};
		let invalidateExternalSourceArmings: ((instanceId: string) => void) | null = null;
		const projectMutations = createProjectMutationService({
			projects: baseDeps.projects,
			transaction: baseDeps.transaction,
			broadcaster,
			onProjectMutated: (project) => invalidateExternalSourceArmings?.(project.instanceId),
		});
		const launcherRecentValues = createLauncherRecentValuesService({
			repos: baseDeps,
			launcherService,
		});
		const launcherModelConfigs = createLauncherModelConfigService({
			scopedSettingsService: scopedSettings,
			launcherService,
			processModelPolicy,
			modelStatusCache,
		});
		const polling = createPollingCoordinator(app.log);

		const startHooks: Array<() => void | Promise<void>> = [];
		const stopHooks: Array<() => void | Promise<void>> = [];
		preCloseCleanup.push(async () => {
			const errors = await collectCleanupErrors(stopHooks);
			if (errors.length) throw new AggregateError(errors, "Background service cleanup failed");
		});
		const modelRefreshWork = new Set<Promise<void>>();
		let modelStatusRefreshTimer: NodeJS.Timeout | null = null;
		let futureExecutionLifecycle: FutureExecutionLifecycle;
		async function recoverProcesses(profileIds?: ReadonlySet<string>) {
			await recoverModelAvailabilityFailures({
				turnStarts: baseDeps.turnStarts,
				commands: processEngine,
				profileIds,
				logger: app.log,
			});
		}
		async function refreshModelStatusAndApplyTransitions(): Promise<void> {
			if (reload?.paused) return;
			const snapshot = await modelStatusCache.refresh();
			await applyProcessModelAvailabilityTransitions({
				snapshot,
				reconcileFutureExecutions: async (profileIds) => {
					await futureExecutionLifecycle.reconcileModelAvailability({
						availability: snapshot,
						profileIds,
					});
				},
				recoverProcesses,
			});
		}
		startHooks.push(() => {
			if (modelProviderRegistry.size === 0) return;
			modelStatusRefreshTimer = setInterval(() => {
				const work = refreshModelStatusAndApplyTransitions().catch((error: unknown) => {
					app.log.warn({ error }, "Model provider status refresh failed");
				});
				modelRefreshWork.add(work);
				void work.finally(() => modelRefreshWork.delete(work));
			}, 15_000);
		});
		stopHooks.push(async () => {
			if (modelStatusRefreshTimer) clearInterval(modelStatusRefreshTimer);
			modelStatusRefreshTimer = null;
			await Promise.all(modelRefreshWork);
		});
		let stopAuthSweep: (() => Promise<void>) | null = null;
		startHooks.push(() => {
			stopAuthSweep = authService.startExpiredAuthStateSweep();
		});
		stopHooks.push(async () => {
			await stopAuthSweep?.();
			stopAuthSweep = null;
		});

		async function reconcileStartup(assertOpen: () => void): Promise<void> {
			if (!supervisor) {
				throw new Error("worker supervisor not initialized");
			}
			workerWebSocketIpc.setUnknownWorkerConnectionsRetryable(true);
			try {
				await futureExecutionLifecycle.reconcileModelAvailability({
					availability: modelStatusCache.snapshot(),
				});
				assertOpen();
				await recoverProcesses();
				assertOpen();
				await reconcilePersistedProcessModelIntegrity({
					processes: baseDeps.processes,
					commands: processEngine,
					policy: processModelPolicy,
					logger: app.log,
				});
				assertOpen();
				await supervisor.adoptRegisteredWorkers();
				assertOpen();
				await reconcileProcessesOnStartup({
					deferRecovery: backoff.defer,
					config,
					processes: baseDeps.processes,
					leases: baseDeps.leases,
					turnStarts: baseDeps.turnStarts,
					turnRecords: baseDeps.turnRecords,
					broadcaster,
					supervisor,
					commands: processEngine,
					bundlePins: piResourceBundlePins,
					processActionRegistry,
					logger: app.log,
				});
				assertOpen();
			} finally {
				workerWebSocketIpc.setUnknownWorkerConnectionsRetryable(false);
			}
		}

		let supervisor: WorkerSupervisor | undefined;
		let isNewTurnBlocked = (_instanceId: string): boolean => false;
		const afterSuccessHooks = new Set<(instanceId: string) => void | Promise<void>>();
		const toastTtlMs = parseDurationMs(config.server.websocket.toast_ttl, 6_000);
		const processEngine = createProcessEngine({
			reload,
			processes: baseDeps.processes,
			events: baseDeps.events,
			futureExecutions: baseDeps.futureExecutions,
			projects: baseDeps.projects,
			inputs: baseDeps.inputs,
			pendingExternalSourceFires: baseDeps.pendingExternalSourceFires,
			leafOutcomeSnapshots: baseDeps.leafOutcomeSnapshots,
			questionRequests: baseDeps.questionRequests,
			turnRecords: baseDeps.turnRecords,
			turnStarts: baseDeps.turnStarts,
			leases: baseDeps.leases,
			turnAnnotations: baseDeps.turnAnnotations,
			mappedRuns: baseDeps.mappedRuns,
			transaction: baseDeps.transaction,
			broadcaster,
			config,
			toastTtlMs,
			processOperations,
			getSupervisor: () => supervisor,
			extensionHost,
			processGraphs,
			sessionReader,
			getProcessActionRegistry: () => processActionRegistry,
			logger: app.log,
			processModelPolicy,
			getModelAvailabilitySnapshot: () => modelStatusCache.snapshot(),
			afterRecord(process) {
				invalidateExternalSourceArmings?.(process.id);
				// The process volume is the durable source for an already-created start.
				// A missing server-cache entry is valid after restart.
				piResourceBundlePins.reconcile(process);
				toolApprovalGate.reconcile(process.id);
			},
			afterSuccessHooks,
			isNewTurnBlocked: (instanceId) => isNewTurnBlocked(instanceId),
			checkRetryReadiness: (process, projects): Promise<boolean> =>
				turnWaitService.readyForRetry(process, projects),
			prepareTurnStarts: (...args) =>
				prepareCreatedTurnStarts(
					{
						config,
						registry: modelProviderRegistry,
						processActionRegistry,
						mappedRuns: baseDeps.mappedRuns,
						piContributions: extensionCatalog.piContributions,
						bundleCache: piResourceBundles,
						projects: baseDeps.projects,
						processSkills: baseDeps.processSkills,
						scopedSettings,
					},
					...args,
				),
		});

		const processQuestions = createProcessQuestionService({
			repos: baseDeps,
			processOperations,
			broadcaster,
			getWorkerId: (instanceId) => supervisor?.getWorker(instanceId)?.workerId ?? null,
			sendQuestionResponse: (instanceId, workerId, payload) =>
				supervisor?.questionResponse(instanceId, workerId, payload),
			emitQuestionRequested: (request) =>
				extensionHost
					.emit("question_requested", { instanceId: request.instanceId, request })
					.catch((error) =>
						app.log.error(
							{ error, instanceId: request.instanceId },
							"Question delivery event failed",
						),
					),
		});

		const toolApprovalGate = createToolApprovalGate({
			repos: baseDeps,
			processOperations,
			broadcaster,
		});
		const integrationToolRequests = createIntegrationToolRequestService({
			registry: integrationTools,
			repos: baseDeps,
			processActionRegistry,
			toolApprovalGate,
			reportProgress: (report) => {
				recordTurnProgress(baseDeps, report);
			},
		});
		const diagnosticTraceWriter = createDiagnosticTraceWriter(
			path.join(config.storage.tree_files_dir, "diagnostic-traces"),
		);
		const startupRecovery = createStartupRecovery(baseDeps, processEngine);
		const backoff = createRecoveryBackoff(
			baseDeps,
			() => {
				if (!supervisor) throw new Error("Worker supervisor unavailable");
				return supervisor;
			},
			(err) => app.log.warn({ err }, "Recovery worker handoff failed"),
		);
		const ipcHandler = createIpcHandler(
			{
				executionInspections: baseDeps.executionInspections,
				startupObservations: baseDeps.startupObservations,
				processes: baseDeps.processes,
				getLaunchCoordinator: () => launchCoordinator,
				projects: baseDeps.projects,
				inputs: baseDeps.inputs,
				events: baseDeps.events,
				leases: baseDeps.leases,
				turnRecords: baseDeps.turnRecords,
				handleIntegrationToolRequest: (instanceId, payload) =>
					integrationToolRequests.handle(instanceId, payload),
				handleIntegrationToolCancel: (instanceId, payload) =>
					void integrationToolRequests.cancel(instanceId, payload),
				processQuestions,
				broadcaster,
				commands: processEngine,
				updateCredential: ({ providerId, expectedRevision, values }) => {
					const result = modelProviderCredentials.compareAndSet({
						providerId,
						expectedRevision,
						value: values,
					});
					if (result.accepted && !lifecycle.isClosing()) {
						const work = refreshModelStatusAndApplyTransitions().catch((error: unknown) => {
							app.log.warn(
								{ error, providerId },
								"Model status refresh after credential update failed",
							);
						});
						modelRefreshWork.add(work);
						void work.finally(() => modelRefreshWork.delete(work));
					}
					return result;
				},
				appendDiagnosticTrace(instanceId, text) {
					try {
						diagnosticTraceWriter(instanceId, text);
					} catch (error) {
						app.log.warn({ error, instanceId }, "Could not append worker diagnostic trace");
					}
				},
				processOperations,
				piRetriesEnabled: config.pi.retry.enabled,
				checkRecovery: startupRecovery.relevant,
				deferRecovery: backoff.defer,
				workerEventLogger: config.workers.log_worker_events_to_stdout
					? (entry) => {
							// Worker IPC is WebSocket-only; terminal visibility comes from mirroring
							// worker.event payloads through the server's own logger.
							app.log.info({ source: "worker_event", ...entry }, "worker.event");
						}
					: undefined,
				webSocketIpc: workerWebSocketIpc,
			},
			{
				onTurnFailedRecorded(input) {
					app.log.warn(input, "Worker turn failed");
				},
				onTurnTerminalRecordingFailed(input) {
					app.log.error(input, "Worker turn terminal recording failed");
					baseDeps.events.create({
						instanceId: input.instanceId,
						eventType: "worker_terminal_recording_failed",
						data: {
							workerId: input.workerId,
							turnRecordId: input.turnRecordId,
							terminalType: input.terminalType,
							code: input.code,
							message: input.message,
						},
					});
				},
			},
		);

		const repositoryCredentials = new RepositoryCredentialService(extensionCatalog.processes);
		const sessionTransferLimits = config.session_transfer
			? {
					maxEntries: config.session_transfer.max_entries,
					maxLogicalBytes: config.session_transfer.max_logical_bytes,
					maxCompressedBytes: config.session_transfer.max_compressed_bytes,
				}
			: DEFAULT_SESSION_TRANSFER_LIMITS;
		const sessionTransferHelperRelays = createSessionTransferHelperRelays({
			repos: baseDeps,
			limits: sessionTransferLimits,
		});
		const supervisorConfig =
			config.workers.runner === "local" && opts.development
				? {
						...config,
						server: { ...config.server, base_url: opts.development.localWorkerServerUrl },
					}
				: config;
		const runnerRuntime = await createConfiguredWorkerRunnerRuntime({
			config: supervisorConfig,
			webSocketIpc: workerWebSocketIpc,
			provided: opts.workerRunnerRuntime,
			helperRelays: sessionTransferHelperRelays,
			onVolumePoolError: (error) =>
				app.log.warn(
					{ err: error },
					"Volume pool degraded; inspect preparation Pods and CSI storage scheduling",
				),
			onImagePreparationEvent: (event) => {
				if (event.outcome === "succeeded") app.log.info(event, "Worker image prepared");
				else app.log.warn(event, "Worker image preparation failed; retrying in the background");
			},
			localWorkerSpawnImpl: opts.localWorkerSpawnImpl,
			localWorkerDockerPreflightImpl: opts.localWorkerDockerPreflightImpl,
		});
		if (runnerRuntime.preparation) {
			startHooks.push(() => runnerRuntime.preparation?.start());
			stopHooks.push(() => runnerRuntime.preparation?.stop());
		}
		markStartup("worker_runner");
		supervisor = createWorkerSupervisor({
			deferRecovery: backoff.defer,
			executionInspections: baseDeps.executionInspections,
			startupObservations: baseDeps.startupObservations,
			config: supervisorConfig,
			processGraphs,
			processActionRegistry,
			processModelPolicy,
			ipcHandler,
			leases: baseDeps.leases,
			getLaunchCoordinator: () => launchCoordinator,
			processes: baseDeps.processes,
			projects: baseDeps.projects,
			inputs: baseDeps.inputs,
			turnRecords: baseDeps.turnRecords,
			turnStarts: baseDeps.turnStarts,
			mappedRuns: baseDeps.mappedRuns,
			events: baseDeps.events,
			broadcaster,
			runnerRuntime,
			logger: app.log,
			resolvedExtensionEntriesJson: serializeResolvedExtensionEntries(resolvedExtensionEntries),
			serverEpoch,
			resolveResourceBundle(digest) {
				return piResourceBundles.get(digest);
			},
			resolveRepositoryCredentials: (input) =>
				repositoryCredentials.resolveWorkerCredentials(input),
			integrationTools,
			resolveCredential: (providerId, options) =>
				modelProviderCredentials.resolve(providerId, options),
		});

		let staleHeartbeatWatchdog: ReturnType<typeof startStaleHeartbeatWatchdog> | null = null;
		let workersClosedForServerShutdown = false;
		stopAcquiredWorkers = async () => {
			if (workersClosedForServerShutdown) return;
			workersClosedForServerShutdown = true;
			if (config.workers.runner === "local") await supervisor?.shutdownAll("server_shutdown");
			else await supervisor?.detachAll("server_shutdown");
		};
		let retentionWork: Promise<void> | undefined;
		let retainedVolumeCleanupTimer: NodeJS.Timeout | null = null;
		let retainedVolumeCleanupRunning = false;
		const retentionPolicy = {
			completedProcessRetention: config.workers.cleanup.completed_process_retention,
			errorProcessRetention: config.workers.cleanup.error_process_retention,
		};
		const reclaimTerminalStorage =
			config.workers.runner === "kubernetes" &&
			config.kubernetes?.process_volume.reclaim_on_close === true;
		const volumeRetentionPolicy = reclaimTerminalStorage
			? { ...retentionPolicy, completedProcessRetention: "0s", abortedProcessRetention: "0s" }
			: retentionPolicy;
		const pendingVolumeReleases = new Set<Promise<void>>();
		function releaseRetainedVolume(instanceId: string): Promise<void> {
			const work = processOperations.runExclusive(instanceId, async () => {
				// Re-read under the lifecycle lock so a resumed process keeps its workspace.
				const process = baseDeps.processes.getById(instanceId);
				const lease = baseDeps.leases.getByInstance(instanceId);
				if (!process || (lease && !lease.exitedAt)) return;
				await cleanupRetainedProcessVolumes({
					volume: runnerRuntime.volume,
					processes: [process],
					now: new Date(),
					policy:
						process.lifecycleStatus === "aborted" &&
						baseDeps.events.listByInstanceEventTypes(
							instanceId,
							["turn.completion_recorded", "turn_outcome_recorded"],
							1,
						)[0]?.eventType === "turn.completion_recorded"
							? {
									...volumeRetentionPolicy,
									abortedProcessRetention: retentionPolicy.errorProcessRetention,
								}
							: volumeRetentionPolicy,
					reclaimTerminalBackingStorage: reclaimTerminalStorage,
				});
			});
			pendingVolumeReleases.add(work);
			return work.finally(() => pendingVolumeReleases.delete(work));
		}
		afterSuccessHooks.add(async (instanceId) => {
			const process = baseDeps.processes.getById(instanceId);
			if (
				!reclaimTerminalStorage ||
				!process ||
				!["completed", "aborted"].includes(process.lifecycleStatus)
			)
				return;
			try {
				await releaseRetainedVolume(instanceId);
			} catch (err) {
				app.log.warn({ err, instanceId }, "process PVC release failed; retention sweep will retry");
			}
		});
		async function runRetainedVolumeCleanup(): Promise<void> {
			if (retainedVolumeCleanupRunning) return;
			retainedVolumeCleanupRunning = true;
			const processes = baseDeps.processes.listAll();
			const now = new Date();
			const expiredImageProcesses = new Set(
				planProcessVolumeRetentionCleanup({ processes, now, policy: retentionPolicy }),
			);
			const expiredVolumes = planProcessVolumeRetentionCleanup({
				processes,
				now,
				policy: volumeRetentionPolicy,
			});
			for (const instanceId of expiredVolumes) {
				try {
					await releaseRetainedVolume(instanceId);
				} catch (err) {
					app.log.warn({ err, instanceId }, "retained process volume cleanup failed");
				}
			}
			try {
				await resultImages.cleanupProcesses({
					// Refresh after volume cleanup so a process created during the sweep is
					// never mistaken for an orphan.
					retainedInstanceIds: new Set(baseDeps.processes.listAll().map((process) => process.id)),
					expiredInstanceIds: expiredImageProcesses,
				});
			} catch (error) {
				app.log.warn({ error }, "retained result image cleanup failed");
			} finally {
				retainedVolumeCleanupRunning = false;
			}
		}
		startHooks.push(() => {
			if (!supervisor) {
				throw new Error("worker supervisor not initialized");
			}
			retentionWork = runRetainedVolumeCleanup();
			const cleanupIntervalMs = Math.max(
				60_000,
				parseDurationMs(config.workers.cleanup.transient_ttl, 3_600_000),
			);
			retainedVolumeCleanupTimer = setInterval(() => {
				if (!retainedVolumeCleanupRunning) retentionWork = runRetainedVolumeCleanup();
			}, cleanupIntervalMs);
			staleHeartbeatWatchdog = startStaleHeartbeatWatchdog({
				recoverStarts: () => {
					startupRecovery.tick();
					backoff.tick();
				},
				leases: baseDeps.leases,
				processes: baseDeps.processes,
				turnRecords: baseDeps.turnRecords,
				turnStarts: baseDeps.turnStarts,
				ipcHandler,
				supervisor,
				staleHeartbeatTimeout: config.workers.stale_heartbeat_timeout,
			});
		});
		stopHooks.push(async () => {
			staleHeartbeatWatchdog?.stop();
			staleHeartbeatWatchdog = null;
			if (retainedVolumeCleanupTimer) {
				clearInterval(retainedVolumeCleanupTimer);
				retainedVolumeCleanupTimer = null;
			}
			await retentionWork;
			await Promise.allSettled([...pendingVolumeReleases]);
		});

		if (processTitles?.close) {
			stopHooks.push(() => processTitles.close?.());
		}

		const launchPipeline = createLaunchPipeline({
			launchRuns: baseDeps.launchRuns,
			broadcaster,
			titleGenerationAvailable: Boolean(processTitles),
			logger: app.log,
		});
		const assertRuntimeAvailable = (processId: string) =>
			assertProcessRuntimeAvailable(
				{
					config,
					processes: extensionCatalog.processes,
					dockerInfo: opts.localWorkerDockerPreflightImpl,
				},
				processId,
			);
		const processLaunchDeps = {
			...baseDeps,
			skillDefaults: config,
			broadcaster,
			commands: processEngine,
			processTitles,
			extensionHost,
			logger: app.log,
			repositoryCredentials,
			assertRuntimeAvailable,
		};
		const createProcess = createProcessFromLaunchPlan.bind(null, processLaunchDeps);
		futureExecutionLifecycle = createFutureExecutionLifecycle({
			skillDefaults: config,
			futureExecutions: baseDeps.futureExecutions,
			processes: baseDeps.processes,
			projects: baseDeps.projects,
			processRelations: baseDeps.processRelations,
			handoffDedupKeys: baseDeps.handoffDedupKeys,
			turnRecords: baseDeps.turnRecords,
			skills: baseDeps.skills,
			processSkills: baseDeps.processSkills,
			transaction: baseDeps.transaction,
			broadcaster,
			commands: processEngine,
			processOperations,
			processTitles,
			extensionHost,
			launcherService,
			launcherRecentValues,
			processGraphs,
			processActionRegistry: processActionRegistry ?? undefined,
			processModelPolicy,
			modelStatusCache,
			launchPipeline,
			assertRuntimeAvailable,
			logger: app.log,
		});
		applyGeneratedFutureExecutionTitle = (input) =>
			futureExecutionLifecycle.applyGeneratedFutureLaunchTitleIfUnchanged(input);
		launchCoordinator = createLaunchCoordinator({
			events: baseDeps.events,
			commands: processEngine,
			launchRuns: baseDeps.launchRuns,
			processes: baseDeps.processes,
			leases: baseDeps.leases,
			turnRecords: baseDeps.turnRecords,
			turnStarts: baseDeps.turnStarts,
			skills: baseDeps.skills,
			skillDefaults: config,
			getProcessTitleStatus: (processId, launchRunId) =>
				processTitles?.getProcessTitleStatus?.(processId, launchRunId) ?? null,
			launcherService,
			processModelPolicy,
			modelStatusCache,
			launcherRecentValues,
			launchPipeline,
			createProcessFromLaunchPlan: createProcess,
			titleGenerationAvailable: Boolean(processTitles),
			logger: app.log,
		});
		startHooks.push(() => launchCoordinator?.reconcileIncomplete());
		const futureExecutionPoller = polling.create({
			id: "future-executions",
			pollOnce: async () => {
				const outcome = await futureExecutionLifecycle.runDueWork(new Date().toISOString());
				return {
					errors: outcome.items
						.filter((item) => item.kind === "unexpected_error")
						.map((item) => `${item.futureExecutionId}: ${item.error}`),
				};
			},
			isEnabled: () => true,
			pollInterval: () => "1s",
			defaultIntervalMs: 1_000,
		});
		startHooks.push(async () => {
			await futureExecutionLifecycle.reconcileMissedScheduleOccurrences(new Date().toISOString());
			await futureExecutionPoller.poll();
		});
		const externalSourceService = createExternalSourceService({
			events: baseDeps.events,
			processes: baseDeps.processes,
			projects: baseDeps.projects,
			pendingExternalSourceFires: baseDeps.pendingExternalSourceFires,
			commands: processEngine,
			processActionRegistry,
		});
		invalidateExternalSourceArmings = (instanceId) =>
			externalSourceService.invalidateArmings(instanceId);
		startHooks.push(() => externalSourceService.reconcileAllArmings());
		afterSuccessHooks.add(async (instanceId) => {
			const process = baseDeps.processes.getById(instanceId);
			if (process) piResourceBundlePins.reconcile(process);
			await externalSourceService.reconcileArmings(instanceId);
			await externalSourceService.drainQueued(instanceId);
		});

		if (!supervisor) throw new Error("worker supervisor not initialized");
		const deletionPending = new Set<string>();
		const sessionTransfers = createSessionTransferService({
			repos: baseDeps,
			processOperations,
			supervisor,
			exporter: runnerRuntime.exporter,
			helperRelays: sessionTransferHelperRelays,
			sessionSource: sessionSnapshots,
			config,
			limits: sessionTransferLimits,
			logger: app.log,
			isDeletionPending: (instanceId) => deletionPending.has(instanceId),
			onUpdated: (attempt) => {
				broadcaster.sendDurable(
					"session_transfer.updated",
					{ attemptId: attempt.id },
					attempt.instanceId,
				);
			},
		});
		isNewTurnBlocked = (instanceId) => {
			const attempt = sessionTransfers.activeForProcess(instanceId);
			return attempt?.state === "queued" || attempt?.state === "exporting";
		};
		startHooks.push(async () => {
			await sessionTransfers.reconcile();
			sessionTransfers.start();
		});
		stopHooks.push(() => sessionTransfers.stop());
		const processDeletion = createProcessDeletionService({
			processes: baseDeps.processes,
			processEngine,
			processOperations,
			supervisor,
			volume: runnerRuntime.volume,
			sessionSnapshots,
			resultImages,
			sessionTransfers,
			deletionPending,
			broadcaster,
			logger: app.log,
		});

		const processActionListDeps = {
			projects: baseDeps.projects,
			futureExecutions: baseDeps.futureExecutions,
			turnRecords: baseDeps.turnRecords,
			turnStarts: baseDeps.turnStarts,
			processGraphs,
			processActionRegistry,
		};
		const processModelSelection = createProcessModelSelection({
			processGraphs,
			processActionRegistry,
			processes: baseDeps.processes,
			projects: baseDeps.projects,
			scheduledActions: baseDeps.futureExecutions,
			turnRecords: baseDeps.turnRecords,
			turnStarts: baseDeps.turnStarts,
			instanceTrees: sessionReader,
			processModelPolicy,
			modelStatusCache,
		});
		const hostCapabilities = buildHostCapabilities({
			recoveryEligibility: startupRecovery.eligibility,
			integrationTools,
			config,
			baseDeps,
			projectMutations,
			commands: processEngine,
			listVisibleActionsForProcess(instanceId: string) {
				const process = baseDeps.processes.getById(instanceId);
				return process ? listVisibleOperatorActionsForProcess(processActionListDeps, process) : [];
			},
			launcherService,
			launcherRecentValues,
			launcherModelConfigs,
			launchPlans: {
				prepare: async (launchPlan, opts = {}) =>
					processModelPolicy.prepareLaunchPlan(launchPlan, opts),
			},
			processWatcherService,
			watcherChecks: watcherChecks.reporter,
			polling,
			externalSourceService,
			processModelSelection,
			resultImages,
			repositoryCredentials,
			processQuestions,
			launchCoordinator,
			preProvidedCapabilities: opts.preProvidedCapabilities,
		});

		hostCapabilities.provide(scopedSettingsCapability, scopedSettings);
		const turnWaitService = createTurnWaitService({
			commitMessages: config.commit_messages,
			processes: baseDeps.processes,
			projects: baseDeps.projects,
			processGraphs,
			registry: processActionRegistry,
			commands: processEngine,
			require: hostCapabilities.require.bind(hostCapabilities),
			...opts.turnWait,
		});
		polling.create({
			id: "turn-readiness",
			pollOnce: turnWaitService.poll,
			isEnabled: () => true,
			pollInterval: () => "1s",
			defaultIntervalMs: 1000,
		});
		afterSuccessHooks.add((instanceId) => {
			// Resolving readiness invokes this hook again; never await our own check.
			if (reload?.paused) return;
			void turnWaitService.check(instanceId).catch((error: unknown) => {
				app.log.error({ err: error, instanceId }, "Turn readiness check failed");
			});
		});
		const wiki = hostCapabilities.require(topicWikiCapability);
		if (Array.isArray(wiki)) throw new Error("Wiki integration must be singular");
		registerWikiTools({ tool: (definition) => integrationTools.register(definition) }, wiki);
		await setupServerExtensions(
			extensionCatalog,
			{
				events: extensionHost,
				logger: app.log,
				provide: hostCapabilities.provide.bind(hostCapabilities),
				get: hostCapabilities.get.bind(hostCapabilities),
				require: hostCapabilities.require.bind(hostCapabilities),
				tool: (definition) => integrationTools.register(definition),
				onStart(handler: () => void | Promise<void>) {
					startHooks.push(handler);
				},
				onStop(handler: () => void | Promise<void>) {
					stopHooks.push(handler);
				},
			},
			(id: string) => config.extensions?.[id],
		);
		integrationTools.validateTicketProcesses(extensionCatalog.processes);
		startHooks.push(() => {
			watcherChecks.pollingStarted();
			polling.start();
		});
		stopHooks.push(async () => {
			await turnWaitService.stop();
			await polling.stop();
		});
		for (const process of extensionCatalog.processes.values()) {
			for (const [turnId, binding] of process.turns) {
				const definition = binding.definition;
				if (definition.kind !== "llm" || !definition.integrationTools?.length) continue;
				try {
					integrationTools.declarations(definition.integrationTools);
				} catch (error) {
					throw new Error(
						`Invalid integration tools for process '${process.id}' turn '${turnId}': ${error instanceof Error ? error.message : String(error)}`,
					);
				}
			}
		}
		markStartup("server_extensions");

		const deps: RouteDeps = {
			onSettingsChanged: async () => {
				await futureExecutionLifecycle.reconcileModelAvailability({
					availability: modelStatusCache.snapshot(),
				});
			},
			scopedSettingsService: scopedSettings,
			externalSourceService,
			...baseDeps,
			launchCoordinator,
			processGraphs,
			supervisor,
			processEngine,
			processQuestions,
			toolApprovalGate,
			processDeletion,
			processActionRegistry,
			extensionHost,
			launcherService,
			launcherRecentValues,
			processTitles,
			toolRenderers: extensionCatalog.toolRenderers,
			config,
			sessionReader,
			futureExecutionLifecycle,
			modelProviderRegistry,
			modelProviderCredentialStatus: modelProviderCredentials.status,
			modelStatusCache,
			processModelPolicy,
			processModelSelection,
			skillCatalog,
			sessionTransferService: sessionTransfers,
		};

		registerHttp({
			app,
			isReady: () => lifecycle.isReady(),
			deps,
			authService,
			processWatcherService,
			watcherChecks,
			extensionUiCatalog,
			integrationTools,
			sessionSnapshots,
			resultImages,
			maxSessionSnapshotBytes: config.workers.session_snapshot_max_size_bytes,
			extensionUiAssetCacheControl:
				process.env.LEITWERK_RUNTIME_LANE === "source" ? "no-store" : undefined,
		});
		markStartup("routes_ready");

		const lifecycle = createAppLifecycle({
			app,
			server: config.server,
			authEnabled: authService.config.enabled,
			reconcile: reconcileStartup,
			startHooks,
			preCloseCleanup,
			closeDatabase: () => closeOwnedDatabase?.(),
		});
		finishCleanup = lifecycle.finishCleanup;

		return {
			app,
			db,
			broadcaster,
			config,
			deps,
			modelProviderRegistry,
			modelProviderServerAdapters,
			modelStatusCache,
			extensionUiCatalog,
			processGraphs,
			extensionHost,
			projectMutations,
			ipcHandler,
			supervisor,
			listen: lifecycle.listen,
			close: lifecycle.close,
			isReady: lifecycle.isReady,
			async pauseForDevelopmentReload(signal) {
				if (!reload) return false;
				return reload.pause(
					polling,
					() =>
						!lifecycle.isReady() ||
						processOperations.hasPending() ||
						modelRefreshWork.size > 0 ||
						turnWaitService.hasPending() ||
						integrationToolRequests.hasPending() ||
						hasUnfinishedWork(repos),
					signal,
				);
			},
		};
	} catch (error) {
		const errors = [
			error,
			...(await collectCleanupErrors([
				() => app.close(),
				() => closeOwnedDatabase?.(),
				...preCloseCleanup,
			])),
		];
		if (errors.length > 1)
			throw new AggregateError(errors, "Context construction and cleanup failed", { cause: error });
		throw error;
	}
}
