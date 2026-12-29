import type {
	KubernetesConfigMapManifest,
	KubernetesDockerConfigJsonSecretManifest,
	KubernetesPersistentVolumeClaimManifest,
	KubernetesPodDiagnosticsSnapshot,
	KubernetesPodEventSummary,
	KubernetesPodManifest,
	KubernetesProcessNamespaceManifest,
} from "./kubernetes-manifests.js";
import type { WorkerExitInfo } from "./types.js";

/** Typed HTTP error thrown by the Kubernetes API client. @internal */
export class KubernetesApiError extends Error {
	readonly statusCode: number;
	readonly apiReason: string | null;
	readonly method: string;
	readonly path: string;

	/** @internal */
	constructor(args: {
		statusCode: number;
		apiReason: string | null;
		method: string;
		path: string;
		message: string;
		cause?: unknown;
	}) {
		super(args.message, args.cause !== undefined ? { cause: args.cause } : undefined);
		this.name = "KubernetesApiError";
		this.statusCode = args.statusCode;
		this.apiReason = args.apiReason;
		this.method = args.method;
		this.path = args.path;
	}
}

/** @internal */
export interface KubernetesObjectMetadata {
	name: string;
	namespace?: string;
	uid?: string;
	resourceVersion?: string;
	deletionTimestamp?: string;
	creationTimestamp?: string;
	labels?: Record<string, string>;
	annotations?: Record<string, string>;
	ownerReferences?: Array<{
		/** @internal */
		uid: string;
		/** @internal */
		[key: string]: unknown;
	}>;
}

/** @internal */
export interface KubernetesTerminationState {
	startedAt?: string;
	finishedAt?: string;
	exitCode?: number;
	reason?: string;
	signal?: number;
	message?: string;
}

/** @internal */
export interface KubernetesResourceSpec {
	volumeName?: string;
	storageClassName?: string;
	claimRef?: {
		/** @internal */
		uid?: string;
		/** @internal */
		name?: string;
		/** @internal */
		namespace?: string;
	};
	persistentVolumeReclaimPolicy?: string;
	unschedulable?: boolean;
	taints?: Array<{
		/** @internal */
		key: string;
		/** @internal */
		value?: string;
		/** @internal */
		effect: string;
	}>;
	nodeName?: string;
	volumes?: Array<{
		/** @internal */
		persistentVolumeClaim?: {
			/** @internal */
			claimName?: string;
		};
		/** @internal */
		[key: string]: unknown;
	}>;
	containers?: Array<{
		/** @internal */
		name?: string;
		/** @internal */
		image?: string;
		/** @internal */
		command?: string[];
		/** @internal */
		resources?: {
			/** @internal */
			requests?: {
				/** @internal */
				cpu?: string;
				/** @internal */
				memory?: string;
			};
			/** @internal */
			limits?: {
				/** @internal */
				cpu?: string;
				/** @internal */
				memory?: string;
			};
		};
		/** @internal */
		[key: string]: unknown;
	}>;
	/** @internal */
	[key: string]: unknown;
}

/** @internal */
export interface KubernetesContainerStatus {
	/** @internal */
	name?: string;
	/** @internal */
	imageID?: string;
	/** @internal */
	state?: {
		/** @internal */
		running?: {
			/** @internal */
			startedAt?: string;
		};
		/** @internal */
		waiting?: {
			/** @internal */
			reason?: string;
			/** @internal */
			message?: string;
		};
		/** @internal */
		terminated?: KubernetesTerminationState;
	};
	/** @internal */
	lastState?: {
		/** @internal */
		terminated?: KubernetesTerminationState;
	};
}

/** @internal */
export interface KubernetesResourceStatus {
	phase?: string;
	reason?: string;
	conditions?: Array<{
		/** @internal */
		type?: string;
		/** @internal */
		status?: string;
		/** @internal */
		reason?: string;
		/** @internal */
		message?: string;
		/** @internal */
		lastTransitionTime?: string;
	}>;
	initContainerStatuses?: KubernetesContainerStatus[];
	containerStatuses?: KubernetesContainerStatus[];
}

/** @internal */
export interface KubernetesResource {
	apiVersion?: string;
	kind?: string;
	metadata: KubernetesObjectMetadata;
	spec?: KubernetesResourceSpec;
	status?: KubernetesResourceStatus;
}

/** @internal */
export interface KubernetesStorageClass {
	apiVersion?: string;
	kind?: string;
	metadata: KubernetesObjectMetadata;
	provisioner: string;
	parameters?: Record<string, string>;
	reclaimPolicy?: string;
	mountOptions?: string[];
	allowVolumeExpansion?: boolean;
	volumeBindingMode?: string;
	allowedTopologies?: unknown[];
}

/** @internal */
export type KubernetesResourceKind =
	| "persistentvolumes"
	| "persistentvolumeclaims"
	| "pods"
	| "nodes"
	| "storageclasses";

/** Generic REST operations for server-owned preparation and volume retirement. @internal */
export interface KubernetesResourceApi {
	getResource<T extends KubernetesResource | KubernetesStorageClass = KubernetesResource>(
		kind: KubernetesResourceKind,
		namespace: string,
		name: string,
		signal: AbortSignal,
	): Promise<T | null>;
	listResources<T extends KubernetesResource | KubernetesStorageClass = KubernetesResource>(
		kind: KubernetesResourceKind,
		namespace: string,
		labelSelector: string,
		signal: AbortSignal,
	): Promise<T[]>;
	createResource(
		kind: KubernetesResourceKind,
		namespace: string,
		object: KubernetesResource | KubernetesStorageClass,
		signal: AbortSignal,
	): Promise<void>;
	deleteResource(
		kind: KubernetesResourceKind,
		namespace: string,
		object: {
			/** @internal */
			metadata: Pick<KubernetesObjectMetadata, "name" | "uid">;
		},
		signal: AbortSignal,
		gracePeriodSeconds?: number,
	): Promise<void>;
	patchPersistentVolume(
		volume: KubernetesResource,
		operations: Array<Record<string, unknown>>,
		signal: AbortSignal,
	): Promise<void>;
}

/** @internal */
export interface KubernetesPodSummary {
	uid?: string;
	createdAt?: string;
	scheduledAt?: string;
	containerStartedAt?: string;
	node?: string;
	imageId?: string;
	pvcName?: string;
	resources?: {
		/** @internal */
		cpu?: string;
		/** @internal */
		memory?: string;
	};
	name: string;
	namespace: string;
	labels: Record<string, string>;
	phase?: string;
}

/** @internal */
export interface KubernetesNamespaceSummary {
	name: string;
	labels: Record<string, string>;
}

/** @internal */
export interface KubernetesPodDiagnosticOptions {
	sensitiveValues?: readonly string[];
}

/** @internal */
export interface KubernetesApiRequestOptions {
	signal?: AbortSignal;
}

/** @internal */
export interface KubernetesPvcSummary {
	uid?: string;
	phase?: string;
	storageClass?: string;
}
/** @internal */
export interface KubernetesApiClient extends KubernetesResourceApi {
	getPersistentVolumeClaim(
		name: string,
		namespace: string,
		options?: KubernetesApiRequestOptions,
	): Promise<KubernetesPvcSummary | null>;
	ensureNamespace(manifest: KubernetesProcessNamespaceManifest): Promise<void>;
	deleteNamespace(name: string): Promise<void>;
	listNamespaces(labels: Record<string, string>): Promise<KubernetesNamespaceSummary[]>;
	ensureServiceAccount(
		name: string,
		namespace: string,
		labels: Record<string, string>,
	): Promise<void>;
	ensureConfigMap(manifest: KubernetesConfigMapManifest): Promise<void>;
	getDockerConfigJsonSecret(name: string, namespace: string): Promise<string>;
	ensureDockerConfigJsonSecret(manifest: KubernetesDockerConfigJsonSecretManifest): Promise<void>;
	ensurePersistentVolumeClaim(manifest: KubernetesPersistentVolumeClaimManifest): Promise<void>;
	createPod(manifest: KubernetesPodManifest): Promise<void>;
	deletePod(
		name: string,
		namespace: string,
		options: KubernetesApiRequestOptions & {
			/** @internal */
			gracePeriodSeconds: number;
		},
	): Promise<void>;
	getPod(
		name: string,
		namespace: string,
		options?: KubernetesApiRequestOptions,
	): Promise<KubernetesPodSummary | null>;
	/** Secret-free allowlisted Pod status snapshot; never includes spec env/envFrom. @internal */
	getPodDiagnostics(
		name: string,
		namespace: string,
		options?: KubernetesApiRequestOptions,
	): Promise<KubernetesPodDiagnosticsSnapshot | null>;
	listPodEvents(
		name: string,
		namespace: string,
		options?: KubernetesApiRequestOptions,
	): Promise<KubernetesPodEventSummary[]>;
	listPvcEvents(
		name: string,
		namespace: string,
		options?: KubernetesApiRequestOptions,
	): Promise<KubernetesPodEventSummary[]>;
	listPods(namespace: string, labels: Record<string, string>): Promise<KubernetesPodSummary[]>;
	onPodExit(
		name: string,
		namespace: string,
		listener: (info: WorkerExitInfo) => void,
		options?: KubernetesPodDiagnosticOptions,
	): () => void;
}
