import path from "node:path";
import type {
	KubernetesConditionDiagnostic,
	KubernetesContainerStateDiagnostic,
	KubernetesEventDiagnostic,
	WorkerStartupFailurePhase,
} from "@leitwerk-dev/domain";
import type { DockerNetworkConfig } from "@leitwerk-dev/worker-protocol";
import type {
	IsolatedStartWorkerInput,
	VolumeRef,
	WorkerExitInfo,
	WorkerRuntimeFailureSnapshot,
} from "./types.js";
import {
	buildExportHelperLabels,
	buildProcessResourceLabels,
	buildWorkerUnitLabels,
	PROCESS_IMAGE_PULL_SECRET_COMPONENT_VALUE,
	PROCESS_NAMESPACE_COMPONENT_VALUE,
	PROCESS_SERVER_CA_COMPONENT_VALUE,
	PROCESS_VOLUME_COMPONENT_VALUE,
} from "./worker-labels.js";

/** @internal */
export interface KubernetesProcessVolumeSpec {
	storageClassName?: string;
	size: string;
	accessModes: string[];
	mountPath: string;
	namePrefix?: string;
}

/** @internal */
export interface KubernetesProcessNamespaceManifest {
	apiVersion: "v1";
	kind: "Namespace";
	metadata: {
		/** @internal */
		name: string;
		/** @internal */
		labels: Record<string, string>;
	};
}

/** @internal */
export interface KubernetesWorkerServerCaConfigMapSpec {
	name: string;
	key: string;
	mountPath: string;
}

/** @internal */
export interface KubernetesDockerPodSpecOptions {
	/** Docker-only keys override the global Pod selector. @internal */
	nodeSelector?: Record<string, string>;
	runtimeClassName: string;
	hostUsers?: boolean;
	isolation?: "gvisor" | "virtual-machine";
	network?: DockerNetworkConfig;
}

/** @internal */
export interface KubernetesPodSpecOptions {
	namespace: string;
	workerServiceAccount?: string;
	imagePullSecrets?: string[];
	imagePullPolicy?: string;
	nodeSelector?: Record<string, string>;
	annotations?: Record<string, string>;
	tolerations?: unknown[];
	hostAliases?: Array<{
		/** @internal */
		ip: string;
		/** @internal */
		hostnames: string[];
	}>;
	serverCaConfigMap?: KubernetesWorkerServerCaConfigMapSpec;
	/** Trusted operator wiring used only when the process declares runtime.docker. @internal */
	docker?: KubernetesDockerPodSpecOptions;
}

/** @internal */
interface NamespacedManifest<Kind extends string> {
	apiVersion: "v1";
	kind: Kind;
	metadata: {
		/** @internal */
		name: string;
		/** @internal */
		namespace: string;
		/** @internal */
		labels: Record<string, string>;
	};
}

/** @internal */
export interface KubernetesPersistentVolumeClaimManifest
	extends NamespacedManifest<"PersistentVolumeClaim"> {
	spec: {
		/** @internal */
		accessModes: string[];
		/** @internal */
		resources: {
			/** @internal */
			requests: {
				/** @internal */
				storage: string;
			};
		};
		/** @internal */
		storageClassName?: string;
	};
}

/** @internal */
export interface KubernetesConfigMapManifest extends NamespacedManifest<"ConfigMap"> {
	data: Record<string, string>;
}

/** @internal */
export interface KubernetesDockerConfigJsonSecretManifest extends NamespacedManifest<"Secret"> {
	type: "kubernetes.io/dockerconfigjson";
	data: {
		/** @internal */
		".dockerconfigjson": string;
	};
}

/** @internal */
export interface KubernetesPodEventSummary {
	series?: {
		/** @internal */
		count?: number;
		/** @internal */
		lastObservedTime?: string;
	};
	objectUid?: string;
	fieldPath?: string;
	firstTimestamp?: string;
	eventTime?: string;
	type?: string;
	reason?: string;
	message?: string;
	count?: number;
	lastTimestamp?: string;
}

/** @internal */
export interface KubernetesPodManifest extends NamespacedManifest<"Pod"> {
	/** @internal */
	metadata: NamespacedManifest<"Pod">["metadata"] & {
		/** @internal */
		annotations?: Record<string, string>;
	};
	spec: {
		/** @internal */
		restartPolicy: "Never";
		/** @internal */
		runtimeClassName?: string;
		/** @internal */
		hostUsers?: boolean;
		/** @internal */
		serviceAccountName?: string;
		/** @internal */
		nodeSelector?: KubernetesPodSpecOptions["nodeSelector"];
		/** @internal */
		tolerations?: KubernetesPodSpecOptions["tolerations"];
		/** @internal */
		hostAliases?: KubernetesPodSpecOptions["hostAliases"];
		/** @internal */
		imagePullSecrets?: Array<{
			/** @internal */
			name: string;
		}>;
		/** @internal */
		automountServiceAccountToken?: boolean;
		/** @internal */
		containers: Array<{
			/** @internal */
			name: string;
			/** @internal */
			securityContext?: {
				/** @internal */
				privileged: false;
				/** @internal */
				capabilities: {
					/** @internal */
					add: string[];
				};
			};
			/** @internal */
			image: string;
			/** @internal */
			command?: string[];
			/** @internal */
			imagePullPolicy?: string;
			/** @internal */
			env: Array<{
				/** @internal */
				name: string;
				/** @internal */
				value: string;
			}>;
			/** @internal */
			volumeMounts: Array<{
				/** @internal */
				name: string;
				/** @internal */
				mountPath: string;
				/** @internal */
				readOnly?: boolean;
				/** @internal */
				subPath?: string;
			}>;
			/** @internal */
			resources?: {
				/** @internal */
				requests?: Record<string, string>;
				/** @internal */
				limits?: Record<string, string>;
			};
		}>;
		/** @internal */
		volumes: Array<
			| {
					/** @internal */
					name: string;
					/** @internal */
					persistentVolumeClaim: {
						/** @internal */
						claimName: string;
					};
			  }
			| {
					/** @internal */
					name: string;
					/** @internal */
					configMap: {
						/** @internal */
						name: string;
						/** @internal */
						items: Array<{
							/** @internal */
							key: string;
							/** @internal */
							path: string;
						}>;
					};
			  }
		>;
	};
}

const DNS_LABEL_MAX = 63;
const WORKER_VOLUME_NAME = "process-state";
const WORKER_SERVER_CA_VOLUME_NAME = "server-ca";
export const KUBERNETES_WORKER_SERVER_CA_CONFIG_MAP_NAME = "leitwerk-server-ca";
export const KUBERNETES_WORKER_SERVER_CA_CONFIG_MAP_KEY = "server-ca.pem";
export const KUBERNETES_WORKER_SERVER_CA_MOUNT_PATH = "/leitwerk/server-ca";
export const KUBERNETES_WORKER_SERVER_CA_CERT_PATH = `${KUBERNETES_WORKER_SERVER_CA_MOUNT_PATH}/${KUBERNETES_WORKER_SERVER_CA_CONFIG_MAP_KEY}`;

function safeKubernetesDnsName(value: string, maxLen = DNS_LABEL_MAX): string {
	const cleaned = sanitizeKubernetesNameSegment(value);
	const trimmed = cleaned.slice(0, maxLen).replace(/-+$/g, "");
	return trimmed.length > 0 ? trimmed : "x";
}

/** @internal */
export function sanitizeKubernetesNameSegment(value: string): string {
	const cleaned = value
		.toLowerCase()
		.replace(/[^a-z0-9-]/g, "-")
		.replace(/^-+|-+$/g, "");
	return cleaned.length > 0 ? cleaned : "x";
}

/** @internal */
export function kubernetesWorkerPodName(instanceId: string, workerId: string): string {
	return safeKubernetesDnsName(
		`leitwerk-worker-${sanitizeKubernetesNameSegment(instanceId)}-${sanitizeKubernetesNameSegment(workerId)}`,
	);
}

/** @internal */
export function kubernetesExportHelperPodName(instanceId: string, exportId: string): string {
	const exportSegment = sanitizeKubernetesNameSegment(exportId);
	const suffix = `-${exportSegment}`;
	const instancePrefix = safeKubernetesDnsName(
		`leitwerk-export-${sanitizeKubernetesNameSegment(instanceId)}`,
		Math.max(1, DNS_LABEL_MAX - suffix.length),
	);
	// Keep the random export id at the end of the name. Truncating the full
	// prefix would otherwise make long instance ids produce colliding helper
	// names for different exports.
	return safeKubernetesDnsName(`${instancePrefix}${suffix}`);
}

/** @internal */
export function kubernetesProcessPvcName(
	instanceId: string,
	namePrefix = "leitwerk-process-",
): string {
	return safeKubernetesDnsName(`${namePrefix}${sanitizeKubernetesNameSegment(instanceId)}`);
}

/** @internal */
export function kubernetesProcessNamespaceName(
	instanceId: string,
	processNamespacePrefix = "leitwerk-process-",
): string {
	return safeKubernetesDnsName(
		`${processNamespacePrefix}${sanitizeKubernetesNameSegment(instanceId)}`,
	);
}

/** @internal */
export function buildKubernetesProcessNamespaceManifest(args: {
	/** @internal */
	instanceId: string;
	/** @internal */
	processNamespacePrefix?: string;
	/** @internal */
	extraLabels?: Record<string, string>;
}): KubernetesProcessNamespaceManifest {
	return {
		apiVersion: "v1",
		kind: "Namespace",
		metadata: {
			name: kubernetesProcessNamespaceName(args.instanceId, args.processNamespacePrefix),
			labels: buildProcessResourceLabels(
				{ instanceId: args.instanceId, component: PROCESS_NAMESPACE_COMPONENT_VALUE },
				args.extraLabels,
			),
		},
	};
}

function processResourceMetadata(
	args: { instanceId: string; namespace: string; extraLabels?: Record<string, string> },
	name: string,
	component: Parameters<typeof buildProcessResourceLabels>[0]["component"],
): NamespacedManifest<string>["metadata"] {
	return {
		name,
		namespace: args.namespace,
		labels: buildProcessResourceLabels(
			{ instanceId: args.instanceId, component },
			args.extraLabels,
		),
	};
}

/** @internal */
export function buildKubernetesProcessPvcManifest(args: {
	/** @internal */
	instanceId: string;
	/** @internal */
	namespace: string;
	/** @internal */
	volume: KubernetesProcessVolumeSpec;
	/** @internal */
	extraLabels?: Record<string, string>;
}): KubernetesPersistentVolumeClaimManifest {
	const spec: KubernetesPersistentVolumeClaimManifest["spec"] = {
		accessModes: [...args.volume.accessModes],
		resources: { requests: { storage: args.volume.size } },
	};
	if (args.volume.storageClassName?.trim()) {
		spec.storageClassName = args.volume.storageClassName;
	}
	return {
		apiVersion: "v1",
		kind: "PersistentVolumeClaim",
		metadata: processResourceMetadata(
			args,
			kubernetesProcessPvcName(args.instanceId, args.volume.namePrefix),
			PROCESS_VOLUME_COMPONENT_VALUE,
		),
		spec,
	};
}

export function buildKubernetesServerCaConfigMapManifest(args: {
	instanceId: string;
	namespace: string;
	caPem: string;
	name?: string;
	key?: string;
	extraLabels?: Record<string, string>;
}): KubernetesConfigMapManifest {
	return {
		apiVersion: "v1",
		kind: "ConfigMap",
		metadata: processResourceMetadata(
			args,
			args.name ?? KUBERNETES_WORKER_SERVER_CA_CONFIG_MAP_NAME,
			PROCESS_SERVER_CA_COMPONENT_VALUE,
		),
		data: { [args.key ?? KUBERNETES_WORKER_SERVER_CA_CONFIG_MAP_KEY]: args.caPem },
	};
}

export function buildKubernetesDockerConfigJsonSecretManifest(args: {
	instanceId: string;
	namespace: string;
	name: string;
	dockerConfigJson: string;
	extraLabels?: Record<string, string>;
}): KubernetesDockerConfigJsonSecretManifest {
	return {
		apiVersion: "v1",
		kind: "Secret",
		metadata: processResourceMetadata(args, args.name, PROCESS_IMAGE_PULL_SECRET_COMPONENT_VALUE),
		type: "kubernetes.io/dockerconfigjson",
		data: { ".dockerconfigjson": args.dockerConfigJson },
	};
}

function envList(env: Record<string, string>): Array<{ name: string; value: string }> {
	return Object.entries(env)
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([name, value]) => ({ name, value }));
}

function resources(
	input: IsolatedStartWorkerInput,
): KubernetesPodManifest["spec"]["containers"][number]["resources"] {
	const result: NonNullable<ReturnType<typeof resources>> = {};
	for (const [kind, values] of [
		["limits", { cpu: input.resources?.cpu, memory: input.resources?.memory }],
		["requests", input.resourceRequests],
	] as const) {
		const entries = Object.entries(values ?? {}).filter(([, value]) => value);
		if (entries.length) result[kind] = Object.fromEntries(entries);
	}
	return Object.keys(result).length ? result : undefined;
}

function podManifest(
	name: string,
	volume: VolumeRef,
	labels: Record<string, string>,
	options: KubernetesPodSpecOptions,
	container: KubernetesPodManifest["spec"]["containers"][number],
	spec: Partial<KubernetesPodManifest["spec"]> = {},
): KubernetesPodManifest {
	return {
		apiVersion: "v1",
		kind: "Pod",
		metadata: {
			name,
			namespace: volume.namespace ?? options.namespace,
			labels,
			...(options.annotations && Object.keys(options.annotations).length > 0
				? { annotations: { ...options.annotations } }
				: {}),
		},
		spec: {
			restartPolicy: "Never",
			...(options.workerServiceAccount?.trim()
				? { serviceAccountName: options.workerServiceAccount }
				: {}),
			...(options.imagePullSecrets?.length
				? { imagePullSecrets: options.imagePullSecrets.map((name) => ({ name })) }
				: {}),
			...(options.nodeSelector && Object.keys(options.nodeSelector).length > 0
				? { nodeSelector: { ...options.nodeSelector } }
				: {}),
			...(options.tolerations?.length ? { tolerations: [...options.tolerations] } : {}),
			...(options.hostAliases?.length
				? {
						hostAliases: options.hostAliases.map(({ ip, hostnames }) => ({
							ip,
							hostnames: [...hostnames],
						})),
					}
				: {}),
			...spec,
			containers: [container],
			volumes: processStateVolumes(volume.id, options.serverCaConfigMap),
		},
	};
}

function processStateVolumes(
	claimName: string,
	ca: KubernetesWorkerServerCaConfigMapSpec | undefined,
): KubernetesPodManifest["spec"]["volumes"] {
	return [
		{ name: WORKER_VOLUME_NAME, persistentVolumeClaim: { claimName } },
		...(ca
			? [
					{
						name: WORKER_SERVER_CA_VOLUME_NAME,
						configMap: { name: ca.name, items: [{ key: ca.key, path: ca.key }] },
					},
				]
			: []),
	];
}

function processStateContainerConfig(
	env: Record<string, string>,
	mountPath: string,
	exportOnly: boolean,
	ca: KubernetesWorkerServerCaConfigMapSpec | undefined,
): Pick<KubernetesPodManifest["spec"]["containers"][number], "env" | "volumeMounts"> {
	return {
		env: envList(ca ? { ...env, NODE_EXTRA_CA_CERTS: `${ca.mountPath}/${ca.key}` } : env),
		volumeMounts: [
			...(exportOnly
				? ["workspace", "tree"].map((subPath) => ({
						name: WORKER_VOLUME_NAME,
						mountPath: path.posix.join(mountPath, subPath),
						subPath,
						readOnly: true,
					}))
				: [{ name: WORKER_VOLUME_NAME, mountPath }]),
			...(ca
				? [{ name: WORKER_SERVER_CA_VOLUME_NAME, mountPath: ca.mountPath, readOnly: true }]
				: []),
		],
	};
}

/** @internal */
export function buildKubernetesExportHelperPodManifest(
	input: {
		/** @internal */
		instanceId: string;
		/** @internal */
		exportId: string;
		/** @internal */
		image: string;
		/** @internal */
		command: string[];
		/** @internal */
		env: Record<string, string>;
		/** @internal */
		volume: VolumeRef;
	},
	options: KubernetesPodSpecOptions,
): KubernetesPodManifest {
	return podManifest(
		kubernetesExportHelperPodName(input.instanceId, input.exportId),
		input.volume,
		buildExportHelperLabels({ instanceId: input.instanceId, exportId: input.exportId }),
		options,
		{
			name: "session-export-helper",
			image: input.image,
			command: [...input.command],
			...processStateContainerConfig(
				input.env,
				input.volume.mountPath,
				true,
				options.serverCaConfigMap,
			),
			...(options.imagePullPolicy ? { imagePullPolicy: options.imagePullPolicy } : {}),
		},
		{ automountServiceAccountToken: false },
	);
}

/** @internal */
export function buildKubernetesWorkerPodManifest(
	input: IsolatedStartWorkerInput,
	options: KubernetesPodSpecOptions,
): KubernetesPodManifest {
	const volume = input.volume;
	const labels = buildWorkerUnitLabels({
		instanceId: input.instanceId,
		workerId: input.workerId,
		serverEpoch: input.serverEpoch,
	});
	const containerResources = resources(input);
	const ca = options.serverCaConfigMap;
	const dockerEnv = { ...input.env };
	delete dockerEnv.LEITWERK_DOCKER_GVISOR;
	delete dockerEnv.LEITWERK_DOCKER_ISOLATION;
	const trustedDockerEnv = input.docker
		? {
				...dockerEnv,
				DOCKER_HOST: "unix:///var/run/docker.sock",
				LEITWERK_PRIVATE_DOCKER: "1",
				...(options.docker?.isolation === "gvisor" ? { LEITWERK_DOCKER_GVISOR: "1" } : {}),
				...(options.docker?.isolation === "virtual-machine"
					? { LEITWERK_DOCKER_ISOLATION: "virtual-machine" }
					: {}),
				LEITWERK_PROCESS_VOLUME_MOUNT_PATH: volume.mountPath,
				...(options.docker?.network
					? { LEITWERK_DOCKER_NETWORK: JSON.stringify(options.docker.network) }
					: {}),
			}
		: dockerEnv;
	const container: KubernetesPodManifest["spec"]["containers"][number] = {
		name: "worker",
		...(input.docker && options.docker?.isolation
			? {
					securityContext: {
						privileged: false as const,
						// Docker opens nonroot child namespace handles within the VM guest.
						capabilities: {
							add:
								options.docker?.isolation === "virtual-machine"
									? ["SYS_ADMIN", "NET_ADMIN", "SYS_PTRACE"]
									: ["SYS_ADMIN", "NET_ADMIN"],
						},
					},
				}
			: {}),
		image: input.image.reference,
		...processStateContainerConfig(trustedDockerEnv, volume.mountPath, false, ca),
		...(options.imagePullPolicy ? { imagePullPolicy: options.imagePullPolicy } : {}),
		...(containerResources ? { resources: containerResources } : {}),
	};
	return podManifest(
		kubernetesWorkerPodName(input.instanceId, input.workerId),
		volume,
		labels,
		options,
		container,
		input.docker && options.docker
			? {
					runtimeClassName: options.docker.runtimeClassName,
					...(options.docker.nodeSelector
						? { nodeSelector: { ...options.nodeSelector, ...options.docker.nodeSelector } }
						: {}),
					...(options.docker.isolation ? {} : { hostUsers: options.docker.hostUsers }),
					...(options.docker.isolation === "virtual-machine"
						? { automountServiceAccountToken: false }
						: {}),
				}
			: {},
	);
}

const KUBERNETES_DIAGNOSTIC_MAX_LENGTH = 2_048;
/** @internal */
export const KUBERNETES_FIELD_MAX_LENGTH = 512;
/** @internal */
export const KUBERNETES_MAX_CONDITIONS = 8;
/** @internal */
export const KUBERNETES_MAX_CONTAINER_STATES = 8;
/** @internal */
export const KUBERNETES_MAX_EVENTS = 6;

const PERSISTENT_KUBERNETES_HTTP_STATUSES = new Set([400, 401, 403, 404, 422]);
const PERSISTENT_KUBERNETES_API_REASONS = new Set([
	"BadRequest",
	"Unauthorized",
	"Forbidden",
	"NotFound",
	"Invalid",
]);
const TRANSIENT_KUBERNETES_HTTP_STATUSES = new Set([408, 429]);
const TRANSIENT_NODE_ERROR_CODES = new Set([
	"ETIMEDOUT",
	"ECONNREFUSED",
	"ECONNRESET",
	"EHOSTUNREACH",
	"ENETUNREACH",
	"ENOTFOUND",
	"EAI_AGAIN",
	"EPIPE",
]);
const PERSISTENT_CONTAINER_REASONS = new Set([
	"InvalidImageName",
	"CreateContainerConfigError",
	"CreateContainerError",
	"RunContainerError",
	"ErrImageNeverPull",
	"OOMKilled",
]);
const PERSISTENT_IMAGE_PULL_MESSAGE_PATTERNS = [
	/\bunauthorized\b/i,
	/\bauthentication required\b/i,
	/\bmanifest unknown\b/i,
	/\bnot found\b/i,
	/\bpull access denied\b/i,
	/\baccess denied\b/i,
	/\bforbidden\b/i,
	/\binvalid reference format\b/i,
	/\brepository does not exist\b/i,
	/\bbad credentials\b/i,
	/\bno basic auth credentials\b/i,
];
const TRANSIENT_IMAGE_PULL_MESSAGE_PATTERNS = [
	/\btimeout\b/i,
	/\btimed out\b/i,
	/\bdeadline exceeded\b/i,
	/\bconnection reset\b/i,
	/\bconnection refused\b/i,
	/\btoo many requests\b/i,
	/\brate limit/i,
	/\btoomanyrequests\b/i,
	/(?:HTTP(?:\s+status)?|status(?:\s+code)?)\s*:?\s*5\d\d\b/i,
	/\b50[0234]\s+(?:Internal Server Error|Bad Gateway|Service Unavailable|Gateway Timeout)\b/i,
	/\binternal server error\b/i,
	/\bservice unavailable\b/i,
	/\bbad gateway\b/i,
	/\bgateway timeout\b/i,
	/\btemporary failure\b/i,
	/\btls handshake timeout\b/i,
	/\bi\/o timeout\b/i,
];
const VOLUME_EVENT_REASONS = new Set([
	"FailedProvisioning",
	"ProvisioningFailed",
	"ExternalProvisioning",
	"WaitForFirstConsumer",
	"FailedBinding",
	"FailedAttachVolume",
	"FailedMount",
	"VolumeResizeFailed",
]);
const VOLUME_ATTACH_REASONS = new Set(["FailedAttachVolume", "FailedMount"]);
const PERSISTENT_PROVISIONING_MESSAGE_PATTERNS = [
	/\bnot found\b/i,
	/\bexceeded quota\b/i,
	/\bforbidden\b/i,
	/\bpermission denied\b/i,
];
const IMAGE_PULL_REASONS = new Set([
	"ImagePullBackOff",
	"ErrImagePull",
	"ErrImageNeverPull",
	"InvalidImageName",
	"Failed",
]);

/** Allowlisted Pod status snapshot free of spec env/envFrom or Secret data. @internal */
export interface KubernetesPodContainerStatusSnapshot {
	name?: string;
	state?: {
		running?: { startedAt?: string };
		waiting?: { reason?: string; message?: string };
		terminated?: {
			exitCode?: number;
			reason?: string;
			signal?: number;
			message?: string;
		};
	};
	lastState?: {
		terminated?: {
			exitCode?: number;
			reason?: string;
			signal?: number;
			message?: string;
		};
	};
}

/** Allowlisted Pod status snapshot free of spec env/envFrom or Secret data. @internal */
export interface KubernetesPodDiagnosticsSnapshot {
	phase?: string;
	reason?: string;
	conditions?: Array<{
		type?: string;
		status?: string;
		reason?: string;
		message?: string;
		lastTransitionTime?: string;
	}>;
	initContainerStatuses?: KubernetesPodContainerStatusSnapshot[];
	containerStatuses?: KubernetesPodContainerStatusSnapshot[];
}

function boundedField(
	value: string | undefined,
	sensitiveValues: readonly string[],
): string | undefined {
	const trimmed = value?.trim();
	if (!trimmed) return undefined;
	const redacted = redactKubernetesDiagnostic(trimmed, sensitiveValues);
	return redacted.length <= KUBERNETES_FIELD_MAX_LENGTH
		? redacted
		: `${redacted.slice(0, KUBERNETES_FIELD_MAX_LENGTH - 1)}…`;
}

/** @internal */
export function sanitizeExceptionClass(error: unknown): string | null {
	if (!error || typeof error !== "object") return null;
	const ctorName =
		"name" in error && typeof error.name === "string" && error.name.trim()
			? error.name.trim()
			: error.constructor?.name;
	if (!ctorName || ctorName === "Object") return null;
	const sanitized = ctorName.replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 80);
	return sanitized.length > 0 ? sanitized : null;
}

function isPersistentImagePullMessage(message: string | undefined): boolean {
	if (!message) return false;
	if (PERSISTENT_IMAGE_PULL_MESSAGE_PATTERNS.some((pattern) => pattern.test(message))) {
		return !TRANSIENT_IMAGE_PULL_MESSAGE_PATTERNS.some((pattern) => pattern.test(message));
	}
	return false;
}

/** @internal */
export function classifyKubernetesApiError(
	error: unknown,
	defaultPhase: WorkerStartupFailurePhase,
	sensitiveValues: readonly string[] = [],
): {
	phase: WorkerStartupFailurePhase;
	exceptionClass: string | null;
	providerReason: string | null;
	retryable: boolean;
	publicDiagnostic: string;
} {
	const exceptionClass = sanitizeExceptionClass(error);
	const rawMessage = error instanceof Error ? error.message : String(error ?? "unknown error");
	const publicDiagnostic = boundedKubernetesDiagnostic(rawMessage, sensitiveValues);
	const statusCode =
		error &&
		typeof error === "object" &&
		"statusCode" in error &&
		typeof error.statusCode === "number"
			? error.statusCode
			: undefined;
	const apiReason =
		error &&
		typeof error === "object" &&
		"apiReason" in error &&
		typeof error.apiReason === "string"
			? error.apiReason.trim() || null
			: null;
	const code =
		error && typeof error === "object" && "code" in error && typeof error.code === "string"
			? error.code.trim()
			: undefined;

	if (statusCode !== undefined) {
		if (
			PERSISTENT_KUBERNETES_HTTP_STATUSES.has(statusCode) ||
			(apiReason !== null && PERSISTENT_KUBERNETES_API_REASONS.has(apiReason))
		) {
			return {
				phase: defaultPhase,
				exceptionClass,
				providerReason: apiReason ?? `HTTP_${statusCode}`,
				retryable: false,
				publicDiagnostic,
			};
		}
		if (TRANSIENT_KUBERNETES_HTTP_STATUSES.has(statusCode) || statusCode >= 500) {
			return {
				phase: defaultPhase,
				exceptionClass,
				providerReason: apiReason ?? `HTTP_${statusCode}`,
				retryable: true,
				publicDiagnostic,
			};
		}
	}

	if (code === "ENOENT" || code === "EACCES" || code === "EISDIR") {
		return {
			phase: defaultPhase,
			exceptionClass,
			providerReason: code,
			retryable: false,
			publicDiagnostic,
		};
	}

	if (code && TRANSIENT_NODE_ERROR_CODES.has(code)) {
		return {
			phase: defaultPhase,
			exceptionClass,
			providerReason: code,
			retryable: true,
			publicDiagnostic,
		};
	}

	if (exceptionClass === "AbortError" || exceptionClass === "TimeoutError") {
		return {
			phase: defaultPhase,
			exceptionClass,
			providerReason: exceptionClass,
			retryable: true,
			publicDiagnostic,
		};
	}

	// Well-known persistent configuration errors thrown before/during Pod creation.
	if (
		/image-pull Secret .* (was not found|must have type|is missing \.dockerconfigjson)/i.test(
			rawMessage,
		)
	) {
		return {
			phase: defaultPhase,
			exceptionClass,
			providerReason: "invalid_image_pull_secret",
			retryable: false,
			publicDiagnostic,
		};
	}
	if (/Docker requires the configured block StorageClass/i.test(rawMessage)) {
		return {
			phase: "storage_configuration",
			exceptionClass,
			providerReason: "storage_class_mismatch",
			retryable: false,
			publicDiagnostic,
		};
	}
	if (/Kubernetes Docker runtime is unavailable/i.test(rawMessage)) {
		return {
			phase: "storage_configuration",
			exceptionClass,
			providerReason: "docker_runtime_unavailable",
			retryable: false,
			publicDiagnostic,
		};
	}

	return {
		phase: defaultPhase,
		exceptionClass,
		providerReason: apiReason ?? code ?? null,
		retryable: false,
		publicDiagnostic,
	};
}

function extractConditionDiagnostics(
	conditions: KubernetesPodDiagnosticsSnapshot["conditions"],
	sensitiveValues: readonly string[],
): KubernetesConditionDiagnostic[] {
	if (!Array.isArray(conditions)) return [];
	const result: KubernetesConditionDiagnostic[] = [];
	for (const condition of conditions) {
		if (!condition?.type || !condition?.status) continue;
		const reason = boundedField(condition.reason, sensitiveValues);
		const message = boundedField(condition.message, sensitiveValues);
		result.push({
			type: boundedField(condition.type, sensitiveValues) ?? condition.type,
			status: boundedField(condition.status, sensitiveValues) ?? condition.status,
			...(reason ? { reason } : {}),
			...(message ? { message } : {}),
			...(condition.lastTransitionTime ? { lastTransitionTime: condition.lastTransitionTime } : {}),
		});
		if (result.length >= KUBERNETES_MAX_CONDITIONS) break;
	}
	return result;
}

function extractContainerStateDiagnostics(
	pod: KubernetesPodDiagnosticsSnapshot | null | undefined,
	sensitiveValues: readonly string[],
): KubernetesContainerStateDiagnostic[] {
	if (!pod) return [];
	const statuses = [...(pod.initContainerStatuses ?? []), ...(pod.containerStatuses ?? [])];
	const result: KubernetesContainerStateDiagnostic[] = [];
	for (const status of statuses) {
		const containerName = boundedField(status.name, sensitiveValues) ?? "container";
		const waiting = status.state?.waiting;
		if (waiting) {
			const reason = boundedField(waiting.reason, sensitiveValues);
			const message = boundedField(waiting.message, sensitiveValues);
			result.push({
				containerName,
				state: "waiting",
				...(reason ? { reason } : {}),
				...(message ? { message } : {}),
			});
		} else {
			const terminated = status.state?.terminated ?? status.lastState?.terminated;
			if (terminated) {
				const reason = boundedField(terminated.reason, sensitiveValues);
				const message = boundedField(terminated.message, sensitiveValues);
				result.push({
					containerName,
					state: "terminated",
					...(reason ? { reason } : {}),
					...(message ? { message } : {}),
					exitCode: terminated.exitCode ?? null,
				});
			}
		}
		if (result.length >= KUBERNETES_MAX_CONTAINER_STATES) break;
	}
	return result;
}

function extractStructuredEvents(
	podEvents: readonly KubernetesPodEventSummary[] | undefined,
	pvcEvents: readonly KubernetesPodEventSummary[] | undefined,
	sensitiveValues: readonly string[],
	maxEvents = KUBERNETES_MAX_EVENTS,
): KubernetesEventDiagnostic[] {
	const tagged: Array<{
		event: KubernetesPodEventSummary;
		involvedKind: "Pod" | "PersistentVolumeClaim";
		timestamp: number;
		warning: boolean;
		reason: string;
		message?: string;
		identity: string;
		lastObservedAt?: string;
	}> = [];
	for (const [involvedKind, list] of [
		["Pod", podEvents ?? []],
		["PersistentVolumeClaim", pvcEvents ?? []],
	] as const) {
		for (const event of list) {
			const reason = boundedField(event.reason, sensitiveValues);
			if (!reason) continue;
			const message = boundedField(event.message, sensitiveValues);
			const rawLastObserved =
				event.series?.lastObservedTime ??
				event.lastTimestamp ??
				event.eventTime ??
				event.firstTimestamp;
			const timestamp = podEventTimestamp(event);
			const identity = JSON.stringify([involvedKind, event.type?.trim(), reason, message]);
			tagged.push({
				event,
				involvedKind,
				timestamp,
				warning: event.type?.trim() === "Warning",
				reason,
				message,
				identity,
				lastObservedAt: rawLastObserved,
			});
		}
	}
	tagged.sort((left, right) => {
		if (left.timestamp !== right.timestamp) return left.timestamp > right.timestamp ? -1 : 1;
		if (left.warning !== right.warning) return left.warning ? -1 : 1;
		return left.reason.localeCompare(right.reason);
	});
	const seen = new Set<string>();
	const result: KubernetesEventDiagnostic[] = [];
	for (const entry of tagged) {
		if (seen.has(entry.identity)) continue;
		seen.add(entry.identity);
		const count = entry.event.series?.count ?? entry.event.count;
		const type = boundedField(entry.event.type, sensitiveValues);
		result.push({
			...(type ? { type } : {}),
			reason: entry.reason,
			...(entry.message ? { message: entry.message } : {}),
			...(count !== undefined && count > 0 ? { count } : {}),
			involvedKind: entry.involvedKind,
			...(entry.lastObservedAt ? { lastObservedAt: entry.lastObservedAt } : {}),
		});
		if (result.length >= maxEvents) break;
	}
	return result;
}

function selectEventToPreserve(
	events: readonly KubernetesEventDiagnostic[],
	providerReason: string | null,
	phase: WorkerStartupFailurePhase,
): KubernetesEventDiagnostic | undefined {
	if (phase === "image_pull") {
		const persistentPull = events.find(
			(event) =>
				event.involvedKind === "Pod" &&
				event.type === "Warning" &&
				IMAGE_PULL_REASONS.has(event.reason) &&
				(event.reason === "InvalidImageName" ||
					event.reason === "ErrImageNeverPull" ||
					isPersistentImagePullMessage(event.message)),
		);
		if (persistentPull) return persistentPull;
	}
	if (!providerReason) return undefined;
	return events.find((event) => event.reason === providerReason);
}

function capKubernetesEvents(
	events: readonly KubernetesEventDiagnostic[],
	providerReason: string | null,
	phase: WorkerStartupFailurePhase,
	decidingEvent?: KubernetesEventDiagnostic,
): KubernetesEventDiagnostic[] {
	if (events.length <= KUBERNETES_MAX_EVENTS) return [...events];
	const retained = events.slice(0, KUBERNETES_MAX_EVENTS);
	const mustKeep = decidingEvent ?? selectEventToPreserve(events, providerReason, phase);
	if (mustKeep && !retained.includes(mustKeep)) {
		retained[retained.length - 1] = mustKeep;
	}
	return retained;
}

function isResolvedHistoricalWarning(event: KubernetesEventDiagnostic): boolean {
	if (event.involvedKind === "PersistentVolumeClaim") return true;
	if (
		IMAGE_PULL_REASONS.has(event.reason) &&
		(event.reason !== "Failed" || /pull|image/i.test(event.message ?? ""))
	) {
		return true;
	}
	if (VOLUME_ATTACH_REASONS.has(event.reason)) return true;
	if (event.reason === "FailedScheduling") return true;
	return false;
}

/** @internal */
export function classifyKubernetesPodFailure(args: {
	pod?: KubernetesPodDiagnosticsSnapshot | null;
	pvcPhase?: string;
	events?: readonly KubernetesEventDiagnostic[];
	containerStates?: readonly KubernetesContainerStateDiagnostic[];
	podConditions?: readonly KubernetesConditionDiagnostic[];
	defaultPhase?: WorkerStartupFailurePhase;
}): {
	phase: WorkerStartupFailurePhase;
	providerReason: string | null;
	retryable: boolean;
	decidingEvent?: KubernetesEventDiagnostic;
} {
	const containerStates = args.containerStates ?? [];
	const podConditions = args.podConditions ?? [];
	const events = args.events ?? [];
	const containersRunning =
		args.pod?.phase === "Running" ||
		(Array.isArray(args.pod?.containerStatuses) &&
			args.pod.containerStatuses.length > 0 &&
			args.pod.containerStatuses.every((s) => Boolean(s.state?.running)));
	const podScheduled = podConditions.some((c) => c.type === "PodScheduled" && c.status === "True");

	// 1. Explicit container waiting/terminated failures take highest precedence.
	// Prefer persistent reasons across all containers over transient ones.
	let transientContainerFailure: {
		phase: WorkerStartupFailurePhase;
		providerReason: string | null;
		retryable: boolean;
		decidingEvent?: KubernetesEventDiagnostic;
	} | null = null;
	const podPullEvents = events.filter(
		(e) =>
			e.involvedKind === "Pod" &&
			(e.reason === "Failed" || e.reason === "ImagePullBackOff" || e.reason === "ErrImagePull"),
	);
	for (const state of containerStates) {
		const reason = state.reason;
		if (!reason) continue;
		if (reason === "ImagePullBackOff" || reason === "ErrImagePull") {
			const persistentPullEvent = podPullEvents.find((event) =>
				isPersistentImagePullMessage(event.message),
			);
			const hasPersistentMessage =
				isPersistentImagePullMessage(state.message) || persistentPullEvent !== undefined;
			const candidate = {
				phase: "image_pull" as const,
				providerReason: reason,
				retryable: !hasPersistentMessage,
				...(persistentPullEvent ? { decidingEvent: persistentPullEvent } : {}),
			};
			if (!candidate.retryable) {
				return candidate;
			}
			transientContainerFailure ??= candidate;
			continue;
		}
		if (PERSISTENT_CONTAINER_REASONS.has(reason)) {
			return {
				phase:
					reason === "InvalidImageName" || reason === "ErrImageNeverPull"
						? "image_pull"
						: "container_start",
				providerReason: reason,
				retryable: false,
			};
		}
		if (reason === "CrashLoopBackOff") {
			return {
				phase: "container_start",
				providerReason: reason,
				retryable: false,
			};
		}
		if (reason === "ContainerCreating") {
			// Fall through to PVC/volume/event analysis for root cause.
		}
	}
	if (transientContainerFailure) {
		return transientContainerFailure;
	}

	// 2. Pod warning events for image pull or volume attach/mount.
	if (!containersRunning) {
		const podImagePullEvents = events.filter(
			(e) =>
				e.involvedKind === "Pod" &&
				e.type === "Warning" &&
				IMAGE_PULL_REASONS.has(e.reason) &&
				(e.reason !== "Failed" || /pull|image/i.test(e.message ?? "")),
		);
		if (podImagePullEvents.length > 0) {
			const persistentEvent = podImagePullEvents.find(
				(e) =>
					e.reason === "InvalidImageName" ||
					e.reason === "ErrImageNeverPull" ||
					isPersistentImagePullMessage(e.message),
			);
			const chosen = persistentEvent ?? podImagePullEvents[0];
			return {
				phase: "image_pull",
				providerReason: chosen.reason,
				retryable: !persistentEvent,
				decidingEvent: chosen,
			};
		}

		const attachEvent = events.find(
			(e) => e.type === "Warning" && VOLUME_ATTACH_REASONS.has(e.reason),
		);
		if (attachEvent) {
			return {
				phase: "volume_attachment",
				providerReason: attachEvent.reason,
				retryable: true,
				decidingEvent: attachEvent,
			};
		}
	}

	// 3. PVC provisioning state or events (ignore historical warnings once the PVC is Bound).
	if (args.pvcPhase !== "Bound") {
		const pvcWarnings = events.filter(
			(e) =>
				e.involvedKind === "PersistentVolumeClaim" &&
				e.type === "Warning" &&
				VOLUME_EVENT_REASONS.has(e.reason),
		);
		if (pvcWarnings.length > 0) {
			const persistentPvcWarning = pvcWarnings.find(
				(e) =>
					e.reason === "ProvisioningFailed" &&
					PERSISTENT_PROVISIONING_MESSAGE_PATTERNS.some((pattern) => pattern.test(e.message ?? "")),
			);
			const chosen = persistentPvcWarning ?? pvcWarnings[0];
			return {
				phase: "volume_provisioning",
				providerReason: chosen.reason,
				retryable: !persistentPvcWarning,
				decidingEvent: chosen,
			};
		}
	}
	if (args.pvcPhase === "Pending" || args.pvcPhase === "Lost") {
		const podVolumeWarning = events.find(
			(e) => e.type === "Warning" && VOLUME_EVENT_REASONS.has(e.reason),
		);
		return {
			phase: "volume_provisioning",
			providerReason: podVolumeWarning?.reason ?? `PVC_${args.pvcPhase}`,
			retryable: args.pvcPhase === "Pending",
			...(podVolumeWarning ? { decidingEvent: podVolumeWarning } : {}),
		};
	}

	// 4. Scheduling condition or FailedScheduling event.
	const unschedulable = podConditions.find(
		(condition) => condition.type === "PodScheduled" && condition.status === "False",
	);
	if (unschedulable) {
		return {
			phase: "scheduling",
			providerReason: unschedulable.reason ?? "Unschedulable",
			retryable: true,
		};
	}
	if (!podScheduled && !containersRunning) {
		const schedulingEvent = events.find(
			(e) => e.involvedKind === "Pod" && e.type === "Warning" && e.reason === "FailedScheduling",
		);
		if (schedulingEvent) {
			return {
				phase: "scheduling",
				providerReason: schedulingEvent.reason,
				retryable: true,
				decidingEvent: schedulingEvent,
			};
		}
	}

	// 5. Waiting ContainerCreating without more specific event -> container_start / transient.
	if (
		containerStates.some(
			(state) => state.state === "waiting" && state.reason === "ContainerCreating",
		)
	) {
		return {
			phase: "container_start",
			providerReason: "ContainerCreating",
			retryable: true,
		};
	}

	// 6. Pod-level termination reason.
	if (args.pod?.reason) {
		const persistent =
			args.pod.reason === "OOMKilled" || PERSISTENT_CONTAINER_REASONS.has(args.pod.reason);
		return {
			phase: args.defaultPhase ?? "container_start",
			providerReason: args.pod.reason,
			retryable: !persistent,
		};
	}

	// 7. Pending Pod with no specific failure reason/event is still waiting on scheduling.
	if (args.pod?.phase === "Pending") {
		return {
			phase: args.defaultPhase ?? "scheduling",
			providerReason: null,
			retryable: true,
		};
	}

	return {
		phase: args.defaultPhase ?? "unknown",
		providerReason: null,
		retryable: false,
	};
}

/** @internal */
export function formatKubernetesFailureSummary(snapshot: {
	phase?: WorkerStartupFailurePhase;
	providerReason?: string | null;
	podPhase?: string;
	pvcPhase?: string;
	podConditions?: readonly KubernetesConditionDiagnostic[];
	containerStates?: readonly KubernetesContainerStateDiagnostic[];
	kubernetesEvents?: readonly KubernetesEventDiagnostic[];
	sensitiveValues?: readonly string[];
}): string {
	const parts: string[] = [];
	if (snapshot.providerReason) parts.push(snapshot.providerReason);
	const firstBadContainer = snapshot.containerStates?.find(
		(state) => state.reason || state.message,
	);
	if (firstBadContainer) {
		const detail = [
			`${firstBadContainer.containerName} ${firstBadContainer.state}`,
			firstBadContainer.reason,
			firstBadContainer.exitCode !== undefined && firstBadContainer.exitCode !== null
				? `exitCode=${firstBadContainer.exitCode}`
				: undefined,
			firstBadContainer.message,
		]
			.filter(Boolean)
			.join(": ");
		if (detail) parts.push(detail);
	}
	const unschedulable = snapshot.podConditions?.find(
		(condition) => condition.status === "False" && (condition.reason || condition.message),
	);
	if (unschedulable) {
		parts.push(
			[unschedulable.type, unschedulable.reason, unschedulable.message].filter(Boolean).join(": "),
		);
	}
	if (snapshot.pvcPhase && snapshot.pvcPhase !== "Bound") {
		parts.push(`PVC ${snapshot.pvcPhase}`);
	}
	const ignoreResolvedWarnings = snapshot.podPhase === "Running" && !snapshot.providerReason;
	const topWarning =
		snapshot.kubernetesEvents?.find(
			(event) =>
				event.type === "Warning" &&
				event.involvedKind !== "PersistentVolumeClaim" &&
				!(ignoreResolvedWarnings && isResolvedHistoricalWarning(event)),
		) ??
		(!ignoreResolvedWarnings && snapshot.pvcPhase !== "Bound"
			? snapshot.kubernetesEvents?.find((event) => event.type === "Warning")
			: undefined);
	if (topWarning) {
		const countSuffix = topWarning.count && topWarning.count > 1 ? ` x${topWarning.count}` : "";
		const prefix = topWarning.involvedKind === "PersistentVolumeClaim" ? "PVC " : "";
		parts.push(
			`${prefix}${topWarning.reason}${countSuffix}${topWarning.message ? `: ${topWarning.message}` : ""}`,
		);
	}
	if (parts.length === 0 && snapshot.podPhase) {
		parts.push(`Pod ${snapshot.podPhase}`);
	}
	const summary = parts.join(" — ");
	return summary
		? boundedKubernetesDiagnostic(summary, snapshot.sensitiveValues)
		: `Worker startup failed during ${snapshot.phase ?? "unknown"}`;
}

/** @internal */
export function extractKubernetesFailureSnapshot(args: {
	pod?: KubernetesPodDiagnosticsSnapshot | null;
	pvcPhase?: string;
	podEvents?: readonly KubernetesPodEventSummary[];
	pvcEvents?: readonly KubernetesPodEventSummary[];
	sensitiveValues?: readonly string[];
	defaultPhase?: WorkerStartupFailurePhase;
}): WorkerRuntimeFailureSnapshot | null {
	const sensitiveValues = args.sensitiveValues ?? [];
	const podConditions = extractConditionDiagnostics(args.pod?.conditions, sensitiveValues);
	const containerStates = extractContainerStateDiagnostics(args.pod, sensitiveValues);
	const allEvents = extractStructuredEvents(
		args.podEvents,
		args.pvcEvents,
		sensitiveValues,
		Number.POSITIVE_INFINITY,
	);
	const podPhase = boundedField(args.pod?.phase, sensitiveValues);
	const pvcPhase = boundedField(args.pvcPhase, sensitiveValues);

	if (
		!podPhase &&
		!pvcPhase &&
		podConditions.length === 0 &&
		containerStates.length === 0 &&
		allEvents.length === 0 &&
		!args.pod?.reason
	) {
		return null;
	}

	const classified = classifyKubernetesPodFailure({
		pod: args.pod,
		pvcPhase,
		events: allEvents,
		containerStates,
		podConditions,
		defaultPhase: args.defaultPhase,
	});
	const kubernetesEvents = capKubernetesEvents(
		allEvents,
		classified.providerReason,
		classified.phase,
		classified.decidingEvent,
	);
	const summary = formatKubernetesFailureSummary({
		phase: classified.phase,
		providerReason: classified.providerReason,
		podPhase,
		pvcPhase,
		podConditions,
		containerStates,
		kubernetesEvents,
		sensitiveValues,
	});
	return {
		phase: classified.phase,
		providerReason: classified.providerReason,
		retryable: classified.retryable,
		summary,
		...(podPhase ? { podPhase } : {}),
		...(podConditions.length > 0 ? { podConditions } : {}),
		...(containerStates.length > 0 ? { containerStates } : {}),
		...(pvcPhase ? { pvcPhase } : {}),
		...(kubernetesEvents.length > 0 ? { kubernetesEvents } : {}),
	};
}

export function redactKubernetesDiagnostic(
	value: string,
	sensitiveValues: readonly string[] = [],
): string {
	let redacted = value;
	for (const sensitiveValue of sensitiveValues) {
		if (sensitiveValue.length >= 8) redacted = redacted.replaceAll(sensitiveValue, "<redacted>");
	}
	redacted = redacted.replace(/\b(Bearer)\s+(?!<redacted>)\S+/gi, "$1 <redacted>");
	redacted = redacted.replace(
		/\b(LEITWERK_WORKER_(?:CONNECT|SNAPSHOT)_TOKEN)=(?!<redacted>)\S+/g,
		"$1=<redacted>",
	);
	return redacted;
}

/** @internal */
export function boundedKubernetesDiagnostic(
	value: string,
	sensitiveValues: readonly string[] = [],
): string {
	const redacted = redactKubernetesDiagnostic(value, sensitiveValues);
	return redacted.length <= KUBERNETES_DIAGNOSTIC_MAX_LENGTH
		? redacted
		: `${redacted.slice(0, KUBERNETES_DIAGNOSTIC_MAX_LENGTH - 1)}…`;
}

function formatPodEvent(
	event: KubernetesPodEventSummary,
	sensitiveValues: readonly string[],
): string | null {
	const pieces: string[] = [];
	if (event.type?.trim()) pieces.push(event.type.trim());
	if (event.reason?.trim()) pieces.push(event.reason.trim());
	const count = event.series?.count ?? event.count;
	if (count !== undefined && count > 1) pieces.push(`x${count}`);
	const prefix = pieces.join(" ");
	const message = event.message?.trim();
	if (!prefix && !message) return null;
	return boundedKubernetesDiagnostic(
		message ? `${prefix ? `${prefix}: ` : ""}${message}` : prefix,
		sensitiveValues,
	);
}

function podEventTimestamp(event: KubernetesPodEventSummary): number {
	for (const value of [
		event.series?.lastObservedTime,
		event.lastTimestamp,
		event.eventTime,
		event.firstTimestamp,
	]) {
		if (!value) continue;
		const timestamp = Date.parse(value);
		if (Number.isFinite(timestamp)) return timestamp;
	}
	return Number.NEGATIVE_INFINITY;
}

/** @internal */
export function formatKubernetesPodDiagnostics(
	events: readonly KubernetesPodEventSummary[] | undefined,
	limit = 3,
	sensitiveValues: readonly string[] = [],
): string | undefined {
	const candidates = (events ?? []).map((event) => ({
		formatted: formatPodEvent(event, sensitiveValues),
		timestamp: podEventTimestamp(event),
		warning: event.type?.trim() === "Warning",
		identity: redactKubernetesDiagnostic(
			JSON.stringify([event.type?.trim(), event.reason?.trim(), event.message?.trim()]),
			sensitiveValues,
		),
	}));
	// API list order is not chronological. Keep recent phase context, using warnings only for ties.
	candidates.sort((left, right) => {
		if (left.timestamp !== right.timestamp) return left.timestamp > right.timestamp ? -1 : 1;
		if (left.warning !== right.warning) return left.warning ? -1 : 1;
		const leftText = left.formatted ?? "";
		const rightText = right.formatted ?? "";
		return leftText < rightText ? -1 : leftText > rightText ? 1 : 0;
	});
	const seen = new Set<string>();
	const formatted = candidates
		.filter((candidate) => {
			if (candidate.formatted === null || seen.has(candidate.identity)) return false;
			seen.add(candidate.identity);
			return true;
		})
		.map((candidate) => candidate.formatted)
		.slice(0, limit);
	return formatted.length > 0
		? boundedKubernetesDiagnostic(`Kubernetes events: ${formatted.join(" | ")}`, sensitiveValues)
		: undefined;
}

/** @internal */
export function mapKubernetesPodExit(args: {
	/** @internal */
	phase?: string;
	/** @internal */
	reason?: string;
	/** @internal */
	exitCode?: number | null;
	/** @internal */
	signal?: string | null;
	/** @internal */
	oomKilled?: boolean;
	/** @internal */
	terminationMessage?: string;
	/** @internal */
	events?: readonly KubernetesPodEventSummary[];
	/** @internal */
	sensitiveValues?: readonly string[];
	/** @internal */
	pod?: KubernetesPodDiagnosticsSnapshot | null;
	/** @internal */
	pvcPhase?: string;
	/** @internal */
	pvcEvents?: readonly KubernetesPodEventSummary[];
}): WorkerExitInfo {
	const sensitiveValues = args.sensitiveValues ?? [];
	const baseReason = args.reason ?? args.phase;
	const startupDiagnostic = args.terminationMessage?.trim()
		? `Runtime startup: ${boundedKubernetesDiagnostic(args.terminationMessage.trim(), sensitiveValues)}`
		: undefined;
	const diagnostics = formatKubernetesPodDiagnostics(args.events, 3, sensitiveValues);
	const reason = boundedKubernetesDiagnostic(
		[baseReason, startupDiagnostic, diagnostics].filter(Boolean).join("; "),
		sensitiveValues,
	);
	const runtimeDiagnostic =
		args.pod || args.pvcPhase || args.pvcEvents?.length
			? (extractKubernetesFailureSnapshot({
					pod: args.pod,
					pvcPhase: args.pvcPhase,
					podEvents: args.events,
					pvcEvents: args.pvcEvents,
					sensitiveValues,
				}) ?? undefined)
			: undefined;
	return {
		exitCode: args.exitCode ?? null,
		signal: args.signal ?? null,
		...(args.oomKilled !== undefined ? { oomKilled: args.oomKilled } : {}),
		...(reason ? { reason } : {}),
		...(runtimeDiagnostic ? { runtimeDiagnostic } : {}),
	};
}
