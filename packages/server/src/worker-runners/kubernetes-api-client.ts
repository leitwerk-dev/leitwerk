import type {
	KubernetesConfigMapManifest,
	KubernetesDockerConfigJsonSecretManifest,
	KubernetesPersistentVolumeClaimManifest,
	KubernetesPodEventSummary,
	KubernetesPodManifest,
	KubernetesProcessNamespaceManifest,
} from "./kubernetes-manifests.js";
import type { WorkerExitInfo } from "./types.js";

/** @internal */
export interface KubernetesObjectMetadata {
	/** @internal */
	name: string;
	/** @internal */
	namespace?: string;
	/** @internal */
	uid?: string;
	/** @internal */
	resourceVersion?: string;
	/** @internal */
	deletionTimestamp?: string;
	/** @internal */
	creationTimestamp?: string;
	/** @internal */
	labels?: Record<string, string>;
	/** @internal */
	annotations?: Record<string, string>;
	/** @internal */
	ownerReferences?: Array<{
		/** @internal */
		uid: string;
		/** @internal */
		[key: string]: unknown;
	}>;
}

/** @internal */
export interface KubernetesTerminationState {
	/** @internal */
	startedAt?: string;
	/** @internal */
	finishedAt?: string;
	/** @internal */
	exitCode?: number;
	/** @internal */
	reason?: string;
	/** @internal */
	signal?: number;
	/** @internal */
	message?: string;
}

/** @internal */
export interface KubernetesResourceSpec {
	/** @internal */
	volumeName?: string;
	/** @internal */
	storageClassName?: string;
	/** @internal */
	claimRef?: {
		/** @internal */
		uid?: string;
		/** @internal */
		name?: string;
		/** @internal */
		namespace?: string;
	};
	/** @internal */
	persistentVolumeReclaimPolicy?: string;
	/** @internal */
	unschedulable?: boolean;
	/** @internal */
	taints?: Array<{
		/** @internal */
		key: string;
		/** @internal */
		value?: string;
		/** @internal */
		effect: string;
	}>;
	/** @internal */
	nodeName?: string;
	/** @internal */
	volumes?: Array<{
		/** @internal */
		persistentVolumeClaim?: {
			/** @internal */
			claimName?: string;
		};
		/** @internal */
		[key: string]: unknown;
	}>;
	/** @internal */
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
export interface KubernetesResourceStatus {
	/** @internal */
	phase?: string;
	/** @internal */
	reason?: string;
	/** @internal */
	conditions?: Array<{
		/** @internal */
		type?: string;
		/** @internal */
		status?: string;
		/** @internal */
		reason?: string;
		/** @internal */
		lastTransitionTime?: string;
	}>;
	/** @internal */
	containerStatuses?: Array<{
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
			};
			/** @internal */
			terminated?: KubernetesTerminationState;
		};
		/** @internal */
		lastState?: {
			/** @internal */
			terminated?: KubernetesTerminationState;
		};
	}>;
}

/** @internal */
export interface KubernetesResource {
	/** @internal */
	apiVersion?: string;
	/** @internal */
	kind?: string;
	/** @internal */
	metadata: KubernetesObjectMetadata;
	/** @internal */
	spec?: KubernetesResourceSpec;
	/** @internal */
	status?: KubernetesResourceStatus;
}

/** @internal */
export interface KubernetesStorageClass {
	/** @internal */
	apiVersion?: string;
	/** @internal */
	kind?: string;
	/** @internal */
	metadata: KubernetesObjectMetadata;
	/** @internal */
	provisioner: string;
	/** @internal */
	parameters?: Record<string, string>;
	/** @internal */
	reclaimPolicy?: string;
	/** @internal */
	mountOptions?: string[];
	/** @internal */
	allowVolumeExpansion?: boolean;
	/** @internal */
	volumeBindingMode?: string;
	/** @internal */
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
	/** @internal */
	getResource<T extends KubernetesResource | KubernetesStorageClass = KubernetesResource>(
		kind: KubernetesResourceKind,
		namespace: string,
		name: string,
		signal: AbortSignal,
	): Promise<T | null>;
	/** @internal */
	listResources<T extends KubernetesResource | KubernetesStorageClass = KubernetesResource>(
		kind: KubernetesResourceKind,
		namespace: string,
		labelSelector: string,
		signal: AbortSignal,
	): Promise<T[]>;
	/** @internal */
	createResource(
		kind: KubernetesResourceKind,
		namespace: string,
		object: KubernetesResource | KubernetesStorageClass,
		signal: AbortSignal,
	): Promise<void>;
	/** @internal */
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
	/** @internal */
	patchPersistentVolume(
		volume: KubernetesResource,
		operations: Array<Record<string, unknown>>,
		signal: AbortSignal,
	): Promise<void>;
}

/** @internal */
export interface KubernetesPodSummary {
	/** @internal */
	uid?: string;
	/** @internal */
	createdAt?: string;
	/** @internal */
	scheduledAt?: string;
	/** @internal */
	containerStartedAt?: string;
	/** @internal */
	node?: string;
	/** @internal */
	imageId?: string;
	/** @internal */
	pvcName?: string;
	/** @internal */
	resources?: {
		/** @internal */
		cpu?: string;
		/** @internal */
		memory?: string;
	};
	/** @internal */
	name: string;
	/** @internal */
	namespace: string;
	/** @internal */
	labels: Record<string, string>;
	/** @internal */
	phase?: string;
}

/** @internal */
export interface KubernetesNamespaceSummary {
	/** @internal */
	name: string;
	/** @internal */
	labels: Record<string, string>;
}

/** @internal */
export interface KubernetesPodDiagnosticOptions {
	/** @internal */
	sensitiveValues?: readonly string[];
}

/** @internal */
export interface KubernetesApiRequestOptions {
	/** @internal */
	signal?: AbortSignal;
}

/** @internal */
export interface KubernetesPvcSummary {
	/** @internal */
	uid?: string;
	/** @internal */
	phase?: string;
	/** @internal */
	storageClass?: string;
}
/** @internal */
export interface KubernetesApiClient extends KubernetesResourceApi {
	/** @internal */
	getPersistentVolumeClaim(
		name: string,
		namespace: string,
		options?: KubernetesApiRequestOptions,
	): Promise<KubernetesPvcSummary | null>;
	/** @internal */
	ensureNamespace(manifest: KubernetesProcessNamespaceManifest): Promise<void>;
	/** @internal */
	deleteNamespace(name: string): Promise<void>;
	/** @internal */
	listNamespaces(labels: Record<string, string>): Promise<KubernetesNamespaceSummary[]>;
	/** @internal */
	ensureServiceAccount(
		name: string,
		namespace: string,
		labels: Record<string, string>,
	): Promise<void>;
	/** @internal */
	ensureConfigMap(manifest: KubernetesConfigMapManifest): Promise<void>;
	/** @internal */
	getDockerConfigJsonSecret(name: string, namespace: string): Promise<string>;
	/** @internal */
	ensureDockerConfigJsonSecret(manifest: KubernetesDockerConfigJsonSecretManifest): Promise<void>;
	/** @internal */
	ensurePersistentVolumeClaim(manifest: KubernetesPersistentVolumeClaimManifest): Promise<void>;
	/** @internal */
	createPod(manifest: KubernetesPodManifest): Promise<void>;
	/** @internal */
	deletePod(
		name: string,
		namespace: string,
		options: KubernetesApiRequestOptions & {
			/** @internal */
			gracePeriodSeconds: number;
		},
	): Promise<void>;
	/** @internal */
	getPod(
		name: string,
		namespace: string,
		options?: KubernetesApiRequestOptions,
	): Promise<KubernetesPodSummary | null>;
	/** @internal */
	listPodEvents(
		name: string,
		namespace: string,
		options?: KubernetesApiRequestOptions,
	): Promise<KubernetesPodEventSummary[]>;
	/** @internal */
	listPods(namespace: string, labels: Record<string, string>): Promise<KubernetesPodSummary[]>;
	/** @internal */
	onPodExit(
		name: string,
		namespace: string,
		listener: (info: WorkerExitInfo) => void,
		options?: KubernetesPodDiagnosticOptions,
	): () => void;
}
