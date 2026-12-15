import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { copiedUnknownRecordSchema as unknownRecordSchema } from "@leitwerk-dev/domain";
import { parseDurationMs } from "@leitwerk-dev/process-sdk";
import { modelPolicyIdentifiersSchema, modelRequirementsSchema } from "@leitwerk-dev/protocol";
import { DEFAULT_SESSION_TRANSFER_LIMITS } from "@leitwerk-dev/session-transfer";
import {
	dockerNetworkSchema,
	dockerRegistryCredentialSchema,
	ipAddressSchema as kubernetesHostAliasIpSchema,
} from "@leitwerk-dev/worker-protocol";
import { createDefu } from "defu";
import * as v from "valibot";
import { parse as parseYaml } from "yaml";
import { resolveApiTokenPolicy } from "../auth/api-token-policy.js";
import { policyErrors } from "../auth/oidc-evidence.js";
import { normalizeRepositoryLocator } from "../commit-message-policy.js";
import { resolveDockerRegistryCredentials } from "../docker-registry-credentials.js";
import { isValidStorageSize } from "../process-storage-size.js";
import { SAFE_SKILL_ID_PATTERN } from "../skills/skill-id.js";
import type {
	DockerRunnerConfig,
	KubernetesDockerConfig,
	KubernetesRunnerConfig,
	LeitwerkConfig,
	LocalWorkerRunnerConfig,
} from "./config-types.js";

const DEFAULT_SEARCH_PATHS = ["./leitwerk.yaml", "~/.leitwerk/leitwerk.yaml"];
const REDACTED_LOG_VALUE = "<redacted>";
const SENSITIVE_CONFIG_KEY_PATTERN =
	/(token|secret|password|passphrase|api[_-]?key|private[_-]?key|known[_-]?hosts|webhook)/i;

function parseHttpUrl(value: string): URL | null {
	try {
		const url = new URL(value);
		return url.protocol === "https:" || url.protocol === "http:" ? url : null;
	} catch {
		return null;
	}
}

function isValidHttpUrl(value: string): boolean {
	return parseHttpUrl(value) !== null;
}

function isLoopbackHostname(hostname: string): boolean {
	return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

/** @internal */
export function isLoopbackHttpUrl(value: string): boolean {
	const url = parseHttpUrl(value);
	return url?.protocol === "http:" && isLoopbackHostname(url.hostname);
}

/** @internal */
export function isHttpsOrLoopbackHttpUrl(value: string): boolean {
	const url = parseHttpUrl(value);
	return (
		url !== null &&
		(url.protocol === "https:" || (url.protocol === "http:" && isLoopbackHostname(url.hostname)))
	);
}

/** Normalize trusted sandbox selection before passing it to a worker runner. @internal */
export function resolveKubernetesDockerIsolation(docker: KubernetesDockerConfig | undefined): {
	isolation: KubernetesDockerConfig["isolation"];
	errors: string[];
} {
	const isolation = docker?.isolation ?? (docker?.gvisor ? "gvisor" : undefined);
	const errors: string[] = [];
	if (
		docker?.isolation !== undefined &&
		docker.gvisor !== undefined &&
		docker.gvisor !== (docker.isolation === "gvisor")
	) {
		errors.push("kubernetes.docker.gvisor conflicts with kubernetes.docker.isolation");
	}
	if (isolation !== undefined && docker?.host_users !== undefined) {
		errors.push("kubernetes.docker.host_users must be omitted for sandbox isolation");
	}
	return { isolation, errors };
}

function nonEmptyTrimmedString(message = "must be a non-empty string") {
	return v.pipe(
		v.string(),
		v.check((value) => value.trim() !== "", message),
	);
}

function isValidPositiveDuration(value: string): boolean {
	return parseDurationMs(value, -1) > 0;
}

const positiveDurationSchema = v.pipe(
	v.string(),
	v.check(isValidPositiveDuration, "must be a positive duration"),
);

const positiveSafeInteger = v.pipe(
	v.number(),
	v.integer(),
	v.minValue(1),
	v.maxValue(Number.MAX_SAFE_INTEGER),
);

function positiveSafeIntegerCheck(message = "must be a positive safe integer") {
	return v.pipe(
		v.number(),
		v.check((value) => Number.isSafeInteger(value) && value > 0, message),
	);
}

const httpUrlSchema = v.pipe(
	v.string(),
	v.check(isValidHttpUrl, "must be an absolute http(s) URL"),
);

const storageSizeSchema = v.pipe(
	v.string(),
	v.check(
		(value) => isValidStorageSize(value),
		"Must be a positive storage quantity (for example, 128Mi or 1Gi)",
	),
);

const kubernetesDnsLabelSchema = v.pipe(
	v.string(),
	v.check(
		(value) => value.trim() !== "" && /^(?!-)[a-z0-9-]{1,63}(?<!-)$/.test(value),
		"must be a safe DNS label",
	),
);

const kubernetesNamespacePrefixSchema = v.pipe(
	v.string(),
	v.check(
		(value) => value.trim() !== "" && /^(?!-)[a-z0-9-]+-$/.test(value) && value.length <= 40,
		"must contain only lowercase DNS-label characters and end with '-'",
	),
);

function isSafeKubernetesDnsSubdomain(value: string): boolean {
	return (
		value.length <= 253 &&
		/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/.test(value)
	);
}

const kubernetesDnsSubdomainSchema = v.pipe(
	v.string(),
	v.check(isSafeKubernetesDnsSubdomain, "must be a valid Kubernetes DNS subdomain name"),
);

const kubernetesHostnameSchema = v.pipe(
	v.string(),
	v.nonEmpty(),
	v.maxLength(253),
	v.regex(
		/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/u,
		"Expected a lowercase DNS hostname",
	),
);

const stringArraySchema = v.array(v.string());
const skillIdsSchema = v.array(
	v.pipe(v.string(), v.regex(SAFE_SKILL_ID_PATTERN, "Invalid skill ID")),
);
const modelTurnConfigSchema = v.object({
	model_profile: v.optional(v.string()),
	model_requirements: v.optional(modelRequirementsSchema),
});
const safeSkillIdSchema = v.pipe(v.string(), v.regex(SAFE_SKILL_ID_PATTERN));
const authNonEmptyString = v.pipe(v.string(), v.nonEmpty());

/** @internal */
export const oidcAccessPolicySchema = v.strictObject({
	mode: v.picklist(["all", "restricted"]),
	match: v.optional(v.picklist(["all", "any"])),
	users: v.optional(v.array(authNonEmptyString)),
	groups: v.optional(v.array(authNonEmptyString)),
	groups_claim: v.optional(authNonEmptyString),
	email_domains: v.optional(v.array(authNonEmptyString)),
});

/** @internal */
export const authOidcProviderSchema = v.object({
	id: authNonEmptyString,
	kind: v.literal("oidc"),
	issuer: authNonEmptyString,
	client_id: authNonEmptyString,
	client_secret: authNonEmptyString,
	redirect_uri: v.optional(authNonEmptyString),
	scopes: v.optional(v.pipe(stringArraySchema, v.nonEmpty())),
	identity_claim: v.optional(authNonEmptyString),
	access: v.optional(oidcAccessPolicySchema),
});

/** @internal */
export const authGithubProviderSchema = v.object({
	id: v.literal("github"),
	kind: v.literal("oauth2"),
	client_id: authNonEmptyString,
	client_secret: authNonEmptyString,
	organization: authNonEmptyString,
	collaborators: v.optional(
		v.strictObject({
			repository: v.pipe(v.string(), v.regex(/^(?!\.{1,2}$)[a-zA-Z0-9._-]{1,100}$/)),
			app_id: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
			installation_id: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
			private_key_file: v.pipe(v.string(), v.regex(/^\/\S/)),
			webhook_secret_file: v.pipe(v.string(), v.regex(/^\/\S/)),
		}),
	),
	redirect_uri: v.optional(authNonEmptyString),
});

/** @internal */
export const authProviderSchema = v.variant("kind", [
	authOidcProviderSchema,
	authGithubProviderSchema,
]);

/** @internal */
export const apiTokensSchema = v.strictObject({
	enabled: v.optional(v.boolean()),
	default_ttl: v.optional(v.string()),
	max_ttl: v.optional(v.string()),
	allow_no_expiry: v.optional(v.boolean()),
});

/** @internal */
export const authSessionSchema = v.object({
	cookie_name: v.optional(authNonEmptyString),
	ttl: v.optional(authNonEmptyString),
});

/** @internal */
export const authConfigSchema = v.pipe(
	v.object({
		api_tokens: v.optional(apiTokensSchema),
		enabled: v.optional(v.boolean()),
		session: v.optional(authSessionSchema),
		providers: v.optional(v.array(authProviderSchema)),
		allowlist: v.optional(stringArraySchema),
	}),
	v.rawCheck((ctx) => {
		if (!ctx.dataset.typed) return;
		const auth = ctx.dataset.value;
		try {
			resolveApiTokenPolicy(auth.api_tokens);
		} catch (error) {
			ctx.addIssue({
				message: error instanceof Error ? error.message : "Invalid auth.api_tokens configuration",
			});
		}
		for (const [index, provider] of (auth.providers ?? []).entries()) {
			if (
				provider.kind === "oauth2" &&
				provider.collaborators &&
				!/^[a-zA-Z0-9][a-zA-Z0-9-]*$/.test(provider.organization)
			) {
				ctx.addIssue({
					message: `auth.providers[${index}].organization must be a GitHub organization name`,
				});
			}
			if (provider.kind === "oidc" && provider.access) {
				for (const message of policyErrors(provider.access, auth.allowlist !== undefined)) {
					ctx.addIssue({ message: `auth.providers[${index}].access: ${message}` });
				}
			}
		}
		if (auth.enabled !== true) {
			return;
		}
		const providers = auth.providers ?? [];
		if (providers.length === 0) {
			ctx.addIssue({
				message:
					"auth.providers must include one authentication provider when auth.enabled is true",
			});
		}
		if (providers.length > 1) {
			ctx.addIssue({ message: "auth.providers currently supports exactly one provider" });
		}
		for (const [index, provider] of providers.entries()) {
			if (provider.kind === "oidc" && !isHttpsOrLoopbackHttpUrl(provider.issuer)) {
				ctx.addIssue({
					message: `auth.providers[${index}].issuer must be an absolute https URL, except for localhost`,
				});
			}
			if (provider.redirect_uri !== undefined && !isHttpsOrLoopbackHttpUrl(provider.redirect_uri)) {
				ctx.addIssue({
					message: `auth.providers[${index}].redirect_uri must be an absolute https URL, except for localhost`,
				});
			}
		}
		if (auth.session?.ttl !== undefined && !isValidPositiveDuration(auth.session.ttl)) {
			ctx.addIssue({ message: "auth.session.ttl must be a positive duration" });
		}
	}),
);

/** @internal */
export const skillRepositorySchema = v.strictObject({
	id: safeSkillIdSchema,
	label: v.optional(v.pipe(v.string(), v.nonEmpty())),
	url: v.pipe(v.string(), v.nonEmpty()),
	ref: v.pipe(v.string(), v.nonEmpty()),
	path: v.optional(v.pipe(v.string(), v.nonEmpty())),
});

/** @internal */
export const commitMessageTemplateSchema = v.strictObject({
	rules: v.pipe(v.string(), v.nonEmpty()),
	signoff: v.optional(v.boolean()),
});

/** @internal */
export const commitMessageSchema = v.pipe(
	v.strictObject({
		templates: v.record(v.string(), commitMessageTemplateSchema),
		default_template: v.optional(v.nullable(v.pipe(v.string(), v.nonEmpty()))),
		repositories: v.record(v.string(), v.pipe(v.string(), v.nonEmpty())),
	}),
	v.rawCheck((ctx) => {
		if (!ctx.dataset.typed) return;
		const section = ctx.dataset.value;
		const templateIds = new Set(Object.keys(section.templates));
		if (section.default_template && !templateIds.has(section.default_template)) {
			ctx.addIssue({
				message: `Unknown commit-message template '${section.default_template}' at commit_messages.default_template`,
			});
		}
		const normalized = new Map<string, string>();
		for (const [locator, templateId] of Object.entries(section.repositories)) {
			if (!templateIds.has(templateId)) {
				ctx.addIssue({
					message: `Unknown commit-message template '${templateId}' at commit_messages.repositories.${locator}`,
				});
			}
			const key = normalizeRepositoryLocator(locator);
			if (!key) {
				ctx.addIssue({ message: "commit_messages repository locators must be non-empty" });
				continue;
			}
			const prior = normalized.get(key);
			if (prior && prior !== templateId) {
				ctx.addIssue({
					message: `Conflicting commit-message mappings normalize to repository locator '${key}'`,
				});
			} else {
				normalized.set(key, templateId);
			}
		}
	}),
);

/** @internal */
export const sessionTransferSchema = v.strictObject({
	max_entries: v.pipe(v.number(), v.integer(), v.minValue(3), v.maxValue(Number.MAX_SAFE_INTEGER)),
	max_logical_bytes: positiveSafeInteger,
	max_compressed_bytes: positiveSafeInteger,
});

/** @internal */
export const developmentToolsSchema = v.object({
	install_timeout: positiveDurationSchema,
	local: v.object({ mise_command: nonEmptyTrimmedString() }),
});

/** @internal */
export const dockerProcessVolumeSchema = v.object({
	mode: v.picklist(["bind", "named_volume"]),
	host_root: v.string(),
	mount_path: v.string(),
});

/** @internal */
export const dockerPrivateDaemonSchema = v.strictObject({
	isolation: v.picklist(["privileged", "sysbox-runc"]),
});

/** @internal */
export const dockerRunnerSchema = v.object({
	socket: v.string(),
	network: v.string(),
	server_url: httpUrlSchema,
	server_ca_file: v.optional(v.string()),
	process_volume: dockerProcessVolumeSchema,
	private_daemon: v.optional(dockerPrivateDaemonSchema),
});

/** @internal */
export const kubernetesProcessVolumeSchema = v.object({
	reclaim_on_close: v.optional(v.boolean()),
	pre_provision: v.optional(
		v.strictObject({ count: v.pipe(v.number(), v.integer(), v.minValue(0)) }),
	),
	storage_class_name: v.optional(v.string()),
	size: storageSizeSchema,
	access_modes: v.pipe(stringArraySchema, v.minLength(1, "must not be empty")),
	mount_path: nonEmptyTrimmedString(),
});

/** @internal */
export const kubernetesDockerSchema = v.pipe(
	v.strictObject({
		worker_runtime_profile: v.optional(nonEmptyTrimmedString()),
		node_selector: v.optional(v.record(v.string(), v.string())),
		runtime_class_name: v.optional(kubernetesDnsSubdomainSchema),
		host_users: v.optional(v.boolean()),
		isolation: v.optional(v.picklist(["gvisor", "virtual-machine"])),
		gvisor: v.optional(v.boolean()),
		process_storage_class_name: v.optional(kubernetesDnsSubdomainSchema),
		network: v.optional(dockerNetworkSchema),
	}),
	v.rawCheck((ctx) => {
		if (!ctx.dataset.typed) return;
		for (const error of resolveKubernetesDockerIsolation(ctx.dataset.value).errors) {
			ctx.addIssue({ message: error });
		}
	}),
);

/** @internal */
export const kubernetesHostAliasSchema = v.strictObject({
	ip: kubernetesHostAliasIpSchema,
	hostnames: v.pipe(v.array(kubernetesHostnameSchema), v.nonEmpty()),
});

/** @internal */
export const kubernetesPodSchema = v.object({
	node_selector: v.optional(v.record(v.string(), v.string())),
	tolerations: v.optional(v.array(v.unknown())),
	annotations: v.optional(v.record(v.string(), v.string())),
	host_aliases: v.optional(v.array(kubernetesHostAliasSchema)),
});

/** @internal */
export const kubernetesImagePullSecretCopySchema = v.strictObject({
	source_name: v.pipe(v.string(), v.nonEmpty()),
	target_name: v.pipe(v.string(), v.nonEmpty()),
});

/** @internal */
export const kubernetesRunnerSchema = v.pipe(
	v.object({
		image_preload: v.optional(v.strictObject({ enabled: v.boolean() })),
		server_namespace: kubernetesDnsLabelSchema,
		process_namespace_prefix: kubernetesNamespacePrefixSchema,
		server_url: httpUrlSchema,
		server_ca_file: v.optional(v.string()),
		api_server_url: v.optional(v.string()),
		default_worker_runtime_profile: v.optional(v.string()),
		worker_service_account: v.optional(v.string()),
		process_volume: kubernetesProcessVolumeSchema,
		docker: v.optional(kubernetesDockerSchema),
		pod: v.optional(kubernetesPodSchema),
		image_pull_secrets: v.optional(stringArraySchema),
		image_pull_secret_copies: v.optional(v.array(kubernetesImagePullSecretCopySchema)),
	}),
	v.rawCheck((ctx) => {
		if (!ctx.dataset.typed) return;
		const k = ctx.dataset.value;
		if (
			k.server_namespace.trim() &&
			k.process_namespace_prefix.trim() &&
			k.server_namespace.startsWith(k.process_namespace_prefix)
		) {
			ctx.addIssue({
				message:
					"kubernetes.server_namespace must be dedicated and must not match the process namespace prefix",
			});
		}
		if (
			k.process_volume.pre_provision &&
			!isSafeKubernetesDnsSubdomain(k.process_volume.storage_class_name ?? "")
		) {
			ctx.addIssue({
				message: "kubernetes.process_volume.pre_provision requires an explicit storage_class_name",
			});
		}
	}),
);

/** @internal */
export const workerRuntimeProfileCpuMemorySchema = v.strictObject({
	cpu: v.optional(v.string()),
	memory: v.optional(v.string()),
});

/** @internal */
export const workerRuntimeProfileResourcesSchema = v.object({
	cpu: v.optional(v.string()),
	memory: v.optional(v.string()),
	requests: v.optional(workerRuntimeProfileCpuMemorySchema),
	limits: v.optional(v.object({ cpu: v.optional(v.string()), memory: v.optional(v.string()) })),
});

/** @internal */
export const workerRuntimeProfileSchema = v.object({
	image: nonEmptyTrimmedString(),
	image_pull_policy: v.optional(v.string()),
	resources: v.optional(workerRuntimeProfileResourcesSchema),
});

/** @internal */
export const dockerRegistrySchema = v.strictObject({
	profiles: v.record(v.string(), v.strictObject(dockerRegistryCredentialSchema.entries)),
	process_bindings: v.record(v.string(), v.array(v.pipe(v.string(), v.nonEmpty()))),
});

/** @internal */
export const internalTlsSchema = v.pipe(
	v.object({
		enabled: v.boolean(),
		cert_file: v.optional(v.string()),
		key_file: v.optional(v.string()),
		client_ca_file: v.optional(v.string()),
	}),
	v.rawCheck((ctx) => {
		if (!ctx.dataset.typed) return;
		const tls = ctx.dataset.value;
		if (!tls.enabled) return;
		if (typeof tls.cert_file !== "string" || tls.cert_file.trim() === "") {
			ctx.addIssue({
				message: "internal_tls.cert_file is required when internal_tls.enabled is true",
			});
		}
		if (typeof tls.key_file !== "string" || tls.key_file.trim() === "") {
			ctx.addIssue({
				message: "internal_tls.key_file is required when internal_tls.enabled is true",
			});
		}
		if (tls.client_ca_file?.trim()) {
			ctx.addIssue({
				message:
					"internal_tls.client_ca_file is not supported for worker IPC yet; workers do not receive client certificate/key material",
			});
		}
	}),
);

const skillRepositoriesSchema = v.pipe(
	v.array(skillRepositorySchema),
	v.rawCheck((ctx) => {
		if (!ctx.dataset.typed) return;
		const repositoryIds = new Set<string>();
		for (const repository of ctx.dataset.value) {
			if (repositoryIds.has(repository.id)) {
				ctx.addIssue({
					message: `Duplicate skill repository id '${repository.id}' at skill_repositories`,
				});
			}
			repositoryIds.add(repository.id);
		}
	}),
);

/** @public */
export interface ConfigLoadResult {
	ok: true;
	config: LeitwerkConfig;
	/** @internal */
	filePath: string;
}

/** @public */
export interface ConfigLoadError {
	ok: false;
	error: string;
}

function expandHome(p: string): string {
	if (p.startsWith("~/")) {
		const home = process.env.HOME ?? process.env.USERPROFILE ?? "";
		return resolve(home, p.slice(2));
	}
	return resolve(p);
}

function describeType(value: unknown): string {
	if (Array.isArray(value)) {
		return "array";
	}
	if (value === null) {
		return "null";
	}
	return typeof value;
}

const DEFAULT_LOCAL_WORKER_CONFIG: LocalWorkerRunnerConfig = {
	command: "node",
	args: ["@leitwerk-dev/worker/worker-entry"],
};

const DEFAULT_DOCKER_CONFIG: DockerRunnerConfig = {
	socket: "unix:///var/run/docker.sock",
	network: "leitwerk",
	server_url: "http://leitwerk-server:8080",
	process_volume: {
		mode: "bind",
		host_root: "/var/lib/leitwerk/processes",
		mount_path: "/state",
	},
};

const DEFAULT_KUBERNETES_CONFIG: KubernetesRunnerConfig = {
	server_namespace: "leitwerk-system",
	process_namespace_prefix: "leitwerk-process-",
	server_url: "http://leitwerk-server.leitwerk-system.svc.cluster.local:8080",
	default_worker_runtime_profile: "generic",
	worker_service_account: "leitwerk-worker",
	process_volume: {
		reclaim_on_close: false,
		size: "20Gi",
		access_modes: ["ReadWriteOnce"],
		mount_path: "/state",
	},
	pod: { node_selector: {}, tolerations: [], annotations: {}, host_aliases: [] },
	image_pull_secrets: [],
	image_pull_secret_copies: [],
};

function createBaseDefaultConfig(): LeitwerkConfig {
	return {
		skill_repositories: [],
		commit_messages: {
			templates: {},
			default_template: null,
			repositories: {},
		},
		session_transfer: {
			max_entries: DEFAULT_SESSION_TRANSFER_LIMITS.maxEntries,
			max_logical_bytes: DEFAULT_SESSION_TRANSFER_LIMITS.maxLogicalBytes,
			max_compressed_bytes: DEFAULT_SESSION_TRANSFER_LIMITS.maxCompressedBytes,
		},
		server: {
			host: "127.0.0.1",
			port: 8080,
			base_url: "http://127.0.0.1:8080",
			websocket: { heartbeat_interval: "10s", client_timeout: "30s", toast_ttl: "6s" },
		},
		storage: {
			sqlite_path: ":memory:",
			process_workspaces_dir: "/tmp/leitwerk/workspaces",
			tree_files_dir: "/tmp/leitwerk/trees",
		},
		components: {},
		development_tools: {
			install_timeout: "30m",
			local: { mise_command: "mise" },
		},
		workers: {
			runner: "docker",
			default_runtime_profile: "generic",
			max_parallel_processes: 8,
			startup_timeout: "30s",
			shutdown_grace_period: "15s",
			heartbeat_interval: "5s",
			turn_max_duration: "30m",
			turn_inactivity_timeout: "5m",
			turn_abort_grace_period: "5s",
			stale_heartbeat_timeout: "30s",
			resume_on_boot: true,
			idle_worker_ttl: "0s",
			session_snapshot_max_size_bytes: 128 * 1024 * 1024,
			log_worker_events_to_stdout: false,
			cleanup: {
				transient_ttl: "1h",
				completed_process_retention: "168h",
				error_process_retention: "720h",
			},
		},
		pi: {
			agent_dir: "~/.pi/leitwerk",
			model_profiles: [],
			default_model_profile: "",
			process_title_generation: {
				model_profile: null,
				retry: {
					max_attempts: 6,
					base_delay: "5s",
					max_delay: "5m",
				},
			},
			retry: {
				enabled: true,
				max_retries: 3,
				base_delay: "2s",
				provider: {
					timeout: null,
					max_retries: null,
					max_retry_delay: "60s",
				},
			},
		},
		process_configs: {},
		default_skills: [],
		notifications: {
			all: { enabled: false, type: "teams_webhook", url: "" },
			debug: { enabled: false, type: "teams_webhook", url: "" },
			squad: { enabled: false, type: "teams_webhook", routing_field: "", routes: {} },
		},
		sandbox: { enabled: false, profile: "" },
		extension_loading: {
			sources: [],
		},
		worker_runtime_profiles: {
			generic: { image: "ghcr.io/example/leitwerk-worker-generic:0.1.0" },
		},
		internal_tls: { enabled: false },
		extensions: {},
		auth: { enabled: false },
	};
}

const mergeConfigDefaults = createDefu((object, key, value) => {
	if (Array.isArray(object[key]) && Array.isArray(value)) {
		object[key] = value;
		return true;
	}
	return false;
});

function resolveConfiguredRunner(raw: Record<string, unknown>): string {
	const workers = raw.workers;
	if (workers && typeof workers === "object" && !Array.isArray(workers)) {
		const runner = (workers as Record<string, unknown>).runner;
		if (typeof runner === "string") {
			return runner;
		}
	}
	return "docker";
}

/** @internal */
export function applyConfigDefaults(raw: Record<string, unknown>): LeitwerkConfig {
	const runner = resolveConfiguredRunner(raw);
	const defaults = createBaseDefaultConfig();
	if (runner === "local" || raw.local_worker !== undefined) {
		defaults.local_worker = structuredClone(DEFAULT_LOCAL_WORKER_CONFIG);
	}
	if (runner === "docker" || raw.docker !== undefined) {
		defaults.docker = structuredClone(DEFAULT_DOCKER_CONFIG);
	}
	if (runner === "kubernetes" || raw.kubernetes !== undefined) {
		defaults.kubernetes = structuredClone(DEFAULT_KUBERNETES_CONFIG);
	}

	const merged = mergeConfigDefaults(structuredClone(raw), defaults) as unknown as LeitwerkConfig;
	if (Object.hasOwn(raw, "worker_runtime_profiles")) {
		merged.worker_runtime_profiles =
			raw.worker_runtime_profiles as LeitwerkConfig["worker_runtime_profiles"];
	}
	return merged;
}

/** @internal */
export function resolveConfigPath(explicitPath?: string): string | null {
	if (explicitPath) {
		const expanded = expandHome(explicitPath);
		return existsSync(expanded) ? expanded : null;
	}
	for (const candidate of DEFAULT_SEARCH_PATHS) {
		const expanded = expandHome(candidate);
		if (existsSync(expanded)) return expanded;
	}
	return null;
}

/** @internal */
export function loadConfigFromFile(filePath: string): ConfigLoadResult | ConfigLoadError {
	try {
		const raw = readFileSync(filePath, "utf-8");
		const parsedYaml = parseYaml(raw);
		const parsed = parsedYaml === null ? {} : parsedYaml;
		const parsedRecord = v.safeParse(unknownRecordSchema, parsed);
		if (!parsedRecord.success) {
			return {
				ok: false,
				error: `Config validation errors:\nExpected object at <root>, got ${describeType(parsed)}`,
			};
		}
		const config = applyConfigDefaults(parsedRecord.output);
		for (const [index, provider] of (config.auth?.providers ?? []).entries()) {
			if (provider.kind !== "oidc" || typeof provider.client_secret !== "string") continue;
			provider.client_secret = provider.client_secret.replace(
				/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g,
				(_placeholder, variable: string) => {
					const value = process.env[variable];
					if (!value)
						throw new Error(
							`auth.providers[${index}].client_secret: environment variable ${variable} is missing or empty`,
						);
					return value;
				},
			);
		}
		const errors = validateResolvedConfig(config as unknown as Record<string, unknown>);
		if (errors.length > 0) {
			return { ok: false, error: `Config validation errors:\n${errors.join("\n")}` };
		}
		return { ok: true, config, filePath };
	} catch (err) {
		return { ok: false, error: `Failed to load config from ${filePath}: ${err}` };
	}
}

/** @public */
export function loadConfig(explicitPath?: string): ConfigLoadResult | ConfigLoadError {
	const filePath = resolveConfigPath(explicitPath);
	if (!filePath) {
		return {
			ok: false,
			error:
				"Configuration file required: configure pi.default_model_profile and pi.model_profiles",
		};
	}
	return loadConfigFromFile(filePath);
}

function collectModelProfileReferenceErrors(config: LeitwerkConfig): string[] {
	const errors: string[] = [];
	const configuredModelProfileIds = new Set(
		config.pi.model_profiles
			.map((profile) => profile.id)
			.filter((profileId) => typeof profileId === "string" && profileId.trim() !== ""),
	);
	const titleModelProfile = config.pi.process_title_generation.model_profile;
	if (!configuredModelProfileIds.has(config.pi.default_model_profile)) {
		errors.push(
			`Unknown model profile '${config.pi.default_model_profile}' at pi.default_model_profile`,
		);
	}
	if (typeof titleModelProfile === "string" && !configuredModelProfileIds.has(titleModelProfile)) {
		errors.push(
			`Unknown model profile '${titleModelProfile}' at pi.process_title_generation.model_profile`,
		);
	}
	for (const [processId, processConfig] of Object.entries(config.process_configs ?? {})) {
		const processConfigPath = `process_configs.${processId}`;
		if (processConfig.allowed_model_profiles !== undefined) {
			for (const [index, profileId] of processConfig.allowed_model_profiles.entries()) {
				const allowedProfilePath = `${processConfigPath}.allowed_model_profiles[${index}]`;
				if (typeof profileId !== "string" || profileId.trim() === "") {
					continue;
				}
				if (!configuredModelProfileIds.has(profileId)) {
					errors.push(`Unknown model profile '${profileId}' at ${allowedProfilePath}`);
				}
			}
		}
	}
	return errors;
}

function collectWorkerRuntimeProfileErrors(config: LeitwerkConfig): string[] {
	// Local is intentionally best-effort and does not consume image/profile
	// selection. Keep Docker/Kubernetes as the contract-defining profile users.
	if (config.workers.runner === "local") {
		return [];
	}
	const errors: string[] = [];
	const profileIds = new Set(Object.keys(config.worker_runtime_profiles ?? {}));
	const checkReference = (value: string | undefined, path: string) => {
		if (typeof value !== "string" || value.trim() === "") {
			return;
		}
		if (!profileIds.has(value)) {
			errors.push(`Unknown worker runtime profile '${value}' at ${path}`);
		}
	};
	checkReference(config.workers.default_runtime_profile, "workers.default_runtime_profile");
	if (config.workers.runner === "kubernetes") {
		checkReference(
			config.kubernetes?.default_worker_runtime_profile,
			"kubernetes.default_worker_runtime_profile",
		);
		checkReference(
			config.kubernetes?.docker?.worker_runtime_profile,
			"kubernetes.docker.worker_runtime_profile",
		);
	}
	for (const [key, component] of Object.entries(config.components)) {
		checkReference(component.worker_runtime_profile, `components.${key}.worker_runtime_profile`);
	}
	for (const [processId, processConfig] of Object.entries(config.process_configs ?? {})) {
		checkReference(
			processConfig.worker_runtime_profile,
			`process_configs.${processId}.worker_runtime_profile`,
		);
	}
	return errors;
}

function collectProductionWorkerTransportSecurityErrors(input: {
	runner: "docker" | "kubernetes";
	serverUrl: string;
	serverCaFile?: string;
	internalTlsEnabled: boolean;
}): string[] {
	const parsed = parseHttpUrl(input.serverUrl);
	if (!parsed) {
		return [];
	}
	const prefix = input.runner;
	if (input.internalTlsEnabled) {
		const errors: string[] = [];
		if (parsed.protocol !== "https:") {
			errors.push(`${prefix}.server_url must use https when internal_tls.enabled is true`);
		}
		if (!input.serverCaFile?.trim()) {
			errors.push(
				`${prefix}.server_ca_file is required when internal_tls.enabled is true and workers.runner is '${input.runner}'`,
			);
		}
		return errors;
	}
	return parsed.protocol !== "http:"
		? [`${prefix}.server_url must use http when internal_tls.enabled is false`]
		: [];
}

function collectCrossSectionErrors(config: LeitwerkConfig): string[] {
	const errors: string[] = [];
	for (const processId of Object.keys(config.docker_registries?.process_bindings ?? {})) {
		try {
			resolveDockerRegistryCredentials(config, processId, true);
		} catch {
			errors.push(
				"docker_registries.process_bindings contains an unknown profile or duplicate registry",
			);
		}
	}
	errors.push(
		...collectModelProfileReferenceErrors(config),
		...collectWorkerRuntimeProfileErrors(config),
	);
	if (
		config.auth?.enabled === true &&
		(config.auth.providers?.length ?? 0) > 0 &&
		!isHttpsOrLoopbackHttpUrl(config.server.base_url)
	) {
		errors.push("server.base_url must use https when auth is enabled, except for localhost");
	}

	const runner = config.workers.runner;
	const internalTlsEnabled = config.internal_tls?.enabled === true;
	const runtimeProfiles = config.worker_runtime_profiles ?? {};
	if (runner === "local") {
		if (!config.local_worker) {
			errors.push("local_worker config block is required when workers.runner is 'local'");
		}
	} else if (runner === "docker") {
		if (!config.docker) {
			errors.push("docker config block is required when workers.runner is 'docker'");
		} else {
			if (Object.keys(runtimeProfiles).length === 0) {
				errors.push(
					"worker_runtime_profiles must include at least one profile when workers.runner is 'docker'",
				);
			}
			if (!config.workers.default_runtime_profile?.trim()) {
				errors.push("workers.default_runtime_profile is required when workers.runner is 'docker'");
			}
			errors.push(
				...collectProductionWorkerTransportSecurityErrors({
					runner: "docker",
					serverUrl: config.docker.server_url,
					serverCaFile: config.docker.server_ca_file,
					internalTlsEnabled,
				}),
			);
		}
	} else if (runner === "kubernetes") {
		const k = config.kubernetes;
		if (!k) {
			errors.push("kubernetes config block is required when workers.runner is 'kubernetes'");
		} else {
			errors.push(
				...collectProductionWorkerTransportSecurityErrors({
					runner: "kubernetes",
					serverUrl: k.server_url,
					serverCaFile: k.server_ca_file,
					internalTlsEnabled,
				}),
			);
			if (Object.keys(runtimeProfiles).length === 0) {
				errors.push(
					"worker_runtime_profiles must include at least one profile when workers.runner is 'kubernetes'",
				);
			}
			if (k.api_server_url !== undefined && !v.is(httpUrlSchema, k.api_server_url)) {
				errors.push("kubernetes.api_server_url must be an absolute http(s) URL");
			}
			if (k.image_preload?.enabled) {
				for (const [id, profile] of Object.entries(runtimeProfiles)) {
					if (!/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*@sha256:[0-9a-f]{64}$/.test(profile.image)) {
						errors.push(
							`worker_runtime_profiles.${id}.image must be digest-qualified when kubernetes.image_preload.enabled is true`,
						);
					}
				}
			}
			const defaultProfile =
				k.default_worker_runtime_profile ?? config.workers.default_runtime_profile;
			if (!defaultProfile?.trim()) {
				errors.push(
					"kubernetes.default_worker_runtime_profile or workers.default_runtime_profile is required when workers.runner is 'kubernetes'",
				);
			}
		}
	}

	return errors;
}

const configSchema = v.pipe(
	v.object({
		skill_repositories: v.optional(skillRepositoriesSchema),
		commit_messages: v.optional(commitMessageSchema),
		session_transfer: v.optional(sessionTransferSchema),
		server: v.object({
			host: v.string(),
			port: v.number(),
			base_url: httpUrlSchema,
			websocket: v.object({
				heartbeat_interval: v.string(),
				client_timeout: v.string(),
				toast_ttl: v.string(),
			}),
		}),
		storage: v.object({
			sqlite_path: v.string(),
			process_workspaces_dir: v.string(),
			tree_files_dir: v.string(),
		}),
		components: v.record(
			v.string(),
			v.object({
				repo: v.string(),
				default_branch: v.string(),
				worker_runtime_profile: v.optional(v.string()),
			}),
		),
		development_tools: developmentToolsSchema,
		workers: v.object({
			runner: v.optional(v.picklist(["docker", "kubernetes", "local"])),
			default_runtime_profile: v.optional(v.string()),
			max_parallel_processes: v.number(),
			startup_timeout: v.string(),
			shutdown_grace_period: v.string(),
			heartbeat_interval: v.string(),
			turn_max_duration: v.string(),
			turn_inactivity_timeout: v.string(),
			turn_abort_grace_period: v.string(),
			stale_heartbeat_timeout: v.string(),
			resume_on_boot: v.boolean(),
			idle_worker_ttl: v.string(),
			session_snapshot_max_size_bytes: v.optional(positiveSafeIntegerCheck()),
			log_worker_events_to_stdout: v.boolean(),
			cleanup: v.object({
				transient_ttl: v.string(),
				completed_process_retention: v.string(),
				error_process_retention: v.string(),
			}),
		}),
		local_worker: v.optional(
			v.object({
				command: nonEmptyTrimmedString(),
				args: stringArraySchema,
				allow_host_docker: v.optional(v.boolean()),
			}),
		),
		pi: v.object({
			agent_dir: v.string(),
			default_model_profile: nonEmptyTrimmedString("must be a non-empty model profile ID"),
			model_profiles: v.array(
				v.object({
					id: v.string(),
					provider: v.string(),
					model_id: v.string(),
					thinking_level: v.optional(v.string()),
					labels: v.optional(modelPolicyIdentifiersSchema),
					default: v.optional(v.boolean()),
					provider_options: v.optional(v.record(v.string(), v.string())),
				}),
			),
			system_prompt_template: v.optional(v.string()),
			process_title_generation: v.object({
				model_profile: v.nullable(
					nonEmptyTrimmedString("must be a non-empty string when specified"),
				),
				retry: v.object({
					max_attempts: v.pipe(v.number(), v.integer(), v.minValue(1)),
					base_delay: v.string(),
					max_delay: v.string(),
				}),
			}),
			retry: v.object({
				enabled: v.boolean(),
				max_retries: v.number(),
				base_delay: v.string(),
				provider: v.object({
					timeout: v.nullable(v.string()),
					max_retries: v.nullable(v.number()),
					max_retry_delay: v.string(),
				}),
			}),
		}),
		process_configs: v.optional(
			v.record(
				v.string(),
				v.object({
					default_skills: v.optional(skillIdsSchema),
					default_model_profile: v.optional(v.string()),
					model_requirements: v.optional(modelRequirementsSchema),
					allowed_model_profiles: v.optional(v.pipe(stringArraySchema, v.nonEmpty())),
					worker_runtime_profile: v.optional(v.string()),
					storage_size: v.optional(storageSizeSchema),
					pi: v.optional(
						v.object({
							system_prompt_template: v.optional(v.string()),
							append_system_prompt_template: v.optional(v.string()),
						}),
					),
					turn_configs: v.optional(v.record(v.string(), modelTurnConfigSchema)),
					watchers: v.optional(v.record(v.string(), v.unknown())),
				}),
			),
		),
		notifications: v.object({
			all: v.object({ enabled: v.boolean(), type: v.string(), url: v.string() }),
			debug: v.object({ enabled: v.boolean(), type: v.string(), url: v.string() }),
			squad: v.object({
				enabled: v.boolean(),
				type: v.string(),
				routing_field: v.string(),
				routes: v.record(v.string(), v.object({ url: v.string() })),
			}),
		}),
		sandbox: v.object({ enabled: v.boolean(), profile: v.string() }),
		extension_loading: v.object({
			sources: stringArraySchema,
		}),
		auth: v.optional(authConfigSchema),
		default_skills: v.optional(skillIdsSchema),
		docker_registries: v.optional(dockerRegistrySchema),
		docker: v.optional(dockerRunnerSchema),
		kubernetes: v.optional(kubernetesRunnerSchema),
		worker_runtime_profiles: v.optional(v.record(v.string(), workerRuntimeProfileSchema)),
		internal_tls: v.optional(internalTlsSchema),
		extensions: unknownRecordSchema,
	}),
	v.rawCheck((ctx) => {
		if (!ctx.dataset.typed) return;
		for (const message of collectCrossSectionErrors(ctx.dataset.value as LeitwerkConfig)) {
			ctx.addIssue({ message });
		}
	}),
);

function formatValibotPath(issue: v.BaseIssue<unknown>): string {
	if (!issue.path || issue.path.length === 0) {
		return "<root>";
	}
	let formatted = "";
	for (const item of issue.path) {
		const key = item.key;
		if (typeof key === "number") {
			formatted += `[${key}]`;
			continue;
		}
		if (formatted.length > 0) {
			formatted += ".";
		}
		formatted += String(key);
	}
	return formatted;
}

function formatConfigSchemaIssue(issue: v.BaseIssue<unknown>): string {
	const path = formatValibotPath(issue);
	if (issue.type === "raw_check") {
		return issue.message;
	}
	if (issue.type === "non_empty") {
		return `${path} must not be empty when specified`;
	}
	if (/^(must|is|requires) /.test(issue.message)) {
		return `${path} ${issue.message}`;
	}
	return `${path}: ${issue.message}`;
}

function hasOwnKey(value: unknown, key: string): boolean {
	return (
		typeof value === "object" &&
		value !== null &&
		!Array.isArray(value) &&
		Object.hasOwn(value, key)
	);
}

function collectLegacyConfigKeyErrors(config: Record<string, unknown>): string[] {
	const errors = Object.hasOwn(config, "skills")
		? ["skills was removed; configure Git sources through skill_repositories"]
		: [];
	const legacyKeys = [
		{
			section: "pi",
			key: "process_dir",
			message: "pi.process_dir was renamed to pi.agent_dir; move the configured value",
		},
		{
			section: "local_worker",
			key: "process_volume_root",
			message:
				"local_worker.process_volume_root was removed; remove the key because local workers use storage.process_workspaces_dir and storage.tree_files_dir directly",
		},
	] as const;
	errors.push(
		...legacyKeys
			.filter(({ section, key }) => hasOwnKey(config[section], key))
			.map(({ message }) => message),
	);
	if (hasOwnKey(config.docker, "dind")) {
		errors.push("docker.dind was removed; configure docker.private_daemon.isolation");
	}
	const profiles = config.worker_runtime_profiles;
	if (profiles && typeof profiles === "object" && !Array.isArray(profiles)) {
		for (const [id, profile] of Object.entries(profiles)) {
			if (hasOwnKey(profile, "dind")) {
				errors.push(
					`worker_runtime_profiles.${id}.dind was removed; declare runtime.docker in process code`,
				);
			}
		}
	}
	return errors;
}

/** Validate an already-defaulted config record in a single schema pass. @internal */
export function validateResolvedConfig(config: Record<string, unknown>): string[] {
	const legacyKeyErrors = collectLegacyConfigKeyErrors(config);
	if (legacyKeyErrors.length > 0) {
		return legacyKeyErrors;
	}
	const parsed = v.safeParse(configSchema, config, { abortEarly: false });
	if (parsed.success) {
		return [];
	}
	return parsed.issues.map(formatConfigSchemaIssue);
}

/** @internal */
export function validateConfig(raw: Record<string, unknown>): string[] {
	const config = applyConfigDefaults(raw);
	return validateResolvedConfig(config as unknown as Record<string, unknown>);
}

function shouldRedactForLogging(path: readonly string[], key: string): boolean {
	return (
		SENSITIVE_CONFIG_KEY_PATTERN.test(key) ||
		(key === "url" &&
			(path[0] === "notifications" || path.some((segment) => /webhook/i.test(segment))))
	);
}

/** @internal */
export function sanitizeConfigForLogging(value: unknown, path: readonly string[] = []): unknown {
	if (Array.isArray(value)) {
		return value.map((entry, index) => sanitizeConfigForLogging(entry, [...path, String(index)]));
	}
	const parsedRecord = v.safeParse(unknownRecordSchema, value);
	if (!parsedRecord.success) {
		return value;
	}

	const sanitized: Record<string, unknown> = {};
	for (const [key, entry] of Object.entries(parsedRecord.output)) {
		if (shouldRedactForLogging(path, key)) {
			sanitized[key] = entry === "" ? "" : REDACTED_LOG_VALUE;
			continue;
		}
		sanitized[key] = sanitizeConfigForLogging(entry, [...path, key]);
	}
	return sanitized;
}

/** @internal */
export interface RuntimeServerEnv {
	HOST?: string;
	PORT?: string;
	LEITWERK_BASE_URL?: string;
	LEITWERK_LOCAL_WORKER_COMMAND?: string;
	LEITWERK_LOCAL_WORKER_ARGS_JSON?: string;
}

/** @internal */
export interface ResolvedRuntimeServerConfig {
	host: string;
	port: number;
	baseUrl: string;
	config: LeitwerkConfig;
}

function resolveWorkerArgs(env: RuntimeServerEnv, config: LeitwerkConfig): string[] {
	const argsJson = env.LEITWERK_LOCAL_WORKER_ARGS_JSON;
	if (argsJson === undefined) {
		return config.local_worker?.args ?? [...DEFAULT_LOCAL_WORKER_CONFIG.args];
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(argsJson);
	} catch (error) {
		throw new Error(
			`LEITWERK_LOCAL_WORKER_ARGS_JSON must be a JSON string array: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	if (!Array.isArray(parsed) || !parsed.every((value) => typeof value === "string")) {
		throw new Error("LEITWERK_LOCAL_WORKER_ARGS_JSON must be a JSON string array");
	}
	return parsed;
}

/** Apply env overrides onto the resolved startup server config. @internal */
export function resolveRuntimeServerConfig(
	baseConfig: LeitwerkConfig,
	env: RuntimeServerEnv = process.env,
): ResolvedRuntimeServerConfig {
	const host = env.HOST ?? baseConfig.server.host;
	const port = env.PORT === undefined ? baseConfig.server.port : Number(env.PORT);
	const baseUrl = env.LEITWERK_BASE_URL ?? baseConfig.server.base_url;

	return {
		host,
		port,
		baseUrl,
		config: {
			...baseConfig,
			server: {
				...baseConfig.server,
				host,
				port,
				base_url: baseUrl,
			},
			...(baseConfig.local_worker || baseConfig.workers.runner === "local"
				? {
						local_worker: {
							...baseConfig.local_worker,
							command:
								env.LEITWERK_LOCAL_WORKER_COMMAND ??
								baseConfig.local_worker?.command ??
								DEFAULT_LOCAL_WORKER_CONFIG.command,
							args: resolveWorkerArgs(env, baseConfig),
						},
					}
				: {}),
		},
	};
}

/** Configuration template; set model_profiles and default_model_profile before startup. @public */
export function getDefaultConfig(): LeitwerkConfig {
	return {
		...createBaseDefaultConfig(),
		local_worker: structuredClone(DEFAULT_LOCAL_WORKER_CONFIG),
		docker: structuredClone(DEFAULT_DOCKER_CONFIG),
		kubernetes: structuredClone(DEFAULT_KUBERNETES_CONFIG),
	};
}
