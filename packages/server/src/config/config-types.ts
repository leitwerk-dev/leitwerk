import type {
	ComponentConfigSnapshot,
	ConfigSnapshot,
	ExtensionLoadingConfigSnapshot,
	NotificationsConfigSnapshot,
	ProcessConfigSnapshot,
	SandboxConfigSnapshot,
	ServerConfigSnapshot,
	StorageConfigSnapshot,
	WorkersConfigSnapshot,
} from "@leitwerk-dev/protocol/config-snapshot";
import type * as v from "valibot";
import type {
	apiTokensSchema,
	authConfigSchema,
	authGithubProviderSchema,
	authOidcProviderSchema,
	authProviderSchema,
	authSessionSchema,
	commitMessageSchema,
	commitMessageTemplateSchema,
	developmentToolsSchema,
	dockerPrivateDaemonSchema,
	dockerProcessVolumeSchema,
	dockerRegistrySchema,
	dockerRunnerSchema,
	internalTlsSchema,
	kubernetesDockerSchema,
	kubernetesHostAliasSchema,
	kubernetesImagePullSecretCopySchema,
	kubernetesPodSchema,
	kubernetesProcessVolumeSchema,
	kubernetesRunnerSchema,
	oidcAccessPolicySchema,
	sessionTransferSchema,
	skillRepositorySchema,
	workerRuntimeProfileCpuMemorySchema,
	workerRuntimeProfileResourcesSchema,
	workerRuntimeProfileSchema,
} from "./config-loader.js";

export type {
	ComponentConfigSnapshot as ComponentConfig,
	ConfigSnapshot,
	ExtensionLoadingConfigSnapshot as ExtensionLoadingConfig,
	ModelProfileSnapshot as ModelProfile,
	ProcessConfigSnapshot as ProcessConfig,
	SandboxConfigSnapshot as SandboxConfig,
	ServerConfigSnapshot as ServerConfig,
	StorageConfigSnapshot as StorageConfig,
	WorkersConfigSnapshot as WorkersConfig,
} from "@leitwerk-dev/protocol/config-snapshot";

/** @internal */
export type SkillRepositoryConfig = v.InferOutput<typeof skillRepositorySchema>;

/** @internal */
export type AuthSessionConfig = v.InferOutput<typeof authSessionSchema>;

/** @internal */
export type OidcAccessPolicy = v.InferOutput<typeof oidcAccessPolicySchema>;

/** @internal */
export type AuthOidcProviderConfig = v.InferOutput<typeof authOidcProviderSchema>;

/** @internal */
export type AuthGithubProviderConfig = v.InferOutput<typeof authGithubProviderSchema>;

/** @internal */
export type AuthProviderConfig = v.InferOutput<typeof authProviderSchema>;

/** @internal */
export type ApiTokensConfig = v.InferOutput<typeof apiTokensSchema>;

/** @internal */
export type AuthConfig = v.InferOutput<typeof authConfigSchema>;

/** @internal */
export type DockerProcessVolumeConfig = v.InferOutput<typeof dockerProcessVolumeSchema>;

/** @internal */
export type DockerPrivateDaemonConfig = v.InferOutput<typeof dockerPrivateDaemonSchema>;

/**
 * Server-only Docker run-mode wiring. The worker never receives this block; it
 * dials back over WebSocket using launcher-injected connect env.
 * @internal
 */
export type DockerRunnerConfig = v.InferOutput<typeof dockerRunnerSchema>;

/** @internal */
export type KubernetesProcessVolumeConfig = v.InferOutput<typeof kubernetesProcessVolumeSchema>;

/** @internal */
export type KubernetesDockerConfig = v.InferOutput<typeof kubernetesDockerSchema>;

/** @internal */
export type KubernetesHostAliasConfig = v.InferOutput<typeof kubernetesHostAliasSchema>;

/** @internal */
export type KubernetesPodConfig = v.InferOutput<typeof kubernetesPodSchema>;

/** @internal */
export type KubernetesImagePullSecretCopyConfig = v.InferOutput<
	typeof kubernetesImagePullSecretCopySchema
>;

/** Server-only Kubernetes run-mode wiring. @public */
export interface LocalWorkerRunnerConfig {
	/** Command used by the best-effort local dev/test runner. @internal */
	command: string;
	/** Arguments passed to the local worker command. @internal */
	args: string[];
	/** Explicit acknowledgement that Docker processes inherit host Docker authority. @public */
	allow_host_docker?: boolean;
}

/** @internal */
export type KubernetesRunnerConfig = v.InferOutput<typeof kubernetesRunnerSchema>;

/** @internal */
export type WorkerRuntimeProfileCpuMemoryConfig = v.InferOutput<
	typeof workerRuntimeProfileCpuMemorySchema
>;

/** @internal */
export type DockerRegistryConfig = v.InferOutput<typeof dockerRegistrySchema>;

/** @internal */
export type WorkerRuntimeProfileResourcesConfig = v.InferOutput<
	typeof workerRuntimeProfileResourcesSchema
>;

/**
 * A reusable worker image selection authored only in leitwerk config.
 * Repository branch content must never select an image.
 * @internal
 */
export type WorkerRuntimeProfileConfig = v.InferOutput<typeof workerRuntimeProfileSchema>;

/** @internal */
export type CommitMessageTemplateConfig = v.InferOutput<typeof commitMessageTemplateSchema>;

/** @internal */
export type CommitMessageConfig = v.InferOutput<typeof commitMessageSchema>;

/**
 * Server-only internal TLS for worker → server IPC. The server presents a cert
 * with a SAN for the stable internal name; workers trust the signing CA handed
 * to them via {@link DockerRunnerConfig.server_ca_file} or
 * {@link KubernetesRunnerConfig.server_ca_file}. Public UI/API HTTPS is
 * terminated separately by a reverse proxy. Disabled by default so local and
 * parity runs stay on plain HTTP.
 * @internal
 */
export type InternalTlsConfig = v.InferOutput<typeof internalTlsSchema>;

/** @internal */
export type SessionTransferConfig = v.InferOutput<typeof sessionTransferSchema>;

/** @internal */
export type DevelopmentToolsConfig = v.InferOutput<typeof developmentToolsSchema>;

/** Server-owned config. `auth` and runner wiring are intentionally server-only and are not part of the worker ConfigSnapshot. @public */
export interface LeitwerkConfig extends ConfigSnapshot {
	/** @public */
	server: ServerConfigSnapshot;
	/** @public */
	storage: StorageConfigSnapshot;
	/** @internal */
	components: Record<string, ComponentConfigSnapshot>;
	/** @public */
	workers: WorkersConfigSnapshot;
	/** @internal */
	development_tools: DevelopmentToolsConfig;
	/** @public */
	process_configs?: Record<string, ProcessConfigSnapshot>;
	/** @internal */
	notifications: NotificationsConfigSnapshot;
	/** @internal */
	sandbox: SandboxConfigSnapshot;
	/** @public */
	extension_loading: ExtensionLoadingConfigSnapshot;
	/** Extension-owned config blocks, keyed by extension ID. @public */
	extensions: Record<string, unknown>;
	/** @internal */
	auth?: AuthConfig;
	/** Server-only Docker run-mode wiring; stripped from the worker snapshot. @internal */
	docker?: DockerRunnerConfig;
	/** Server-only credentials delivered exclusively through authenticated worker.start. @internal */
	docker_registries?: DockerRegistryConfig;
	/** Server-only Kubernetes run-mode wiring; stripped from the worker snapshot. @internal */
	kubernetes?: KubernetesRunnerConfig;
	/** Server-only best-effort local dev/test runner wiring; stripped from the worker snapshot. @public */
	local_worker?: LocalWorkerRunnerConfig;
	/** Reusable worker image selections; stripped from the worker snapshot. @internal */
	worker_runtime_profiles?: Record<string, WorkerRuntimeProfileConfig>;
	/** Server-only internal TLS for worker IPC; stripped from the worker snapshot. @internal */
	internal_tls?: InternalTlsConfig;
	/** Git repositories scanned for operator-managed skills. @internal */
	skill_repositories?: SkillRepositoryConfig[];
	/** Installed skill IDs included in new launches unless replaced by process defaults. @public */
	default_skills?: string[];
	/** Server-owned repository-aware commit-message generation rules. @internal */
	commit_messages?: CommitMessageConfig;
	/** Bounded archive and extraction ceilings for local session transfer. @internal */
	session_transfer?: SessionTransferConfig;
}
