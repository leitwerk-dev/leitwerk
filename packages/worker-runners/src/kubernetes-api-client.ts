import type { ImagePreloadApi } from "./kubernetes-image-preload-api.js";
import type {
	KubernetesConfigMapManifest,
	KubernetesDockerConfigJsonSecretManifest,
	KubernetesPersistentVolumeClaimManifest,
	KubernetesPodEventSummary,
	KubernetesPodManifest,
	KubernetesProcessNamespaceManifest,
} from "./kubernetes-manifests.js";
import type { VolumePoolApi } from "./kubernetes-volume-pool-api.js";
import type { WorkerExitInfo } from "./types.js";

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
export interface KubernetesApiClient {
	/** @internal */
	imagePreload?: ImagePreloadApi;
	/** @internal */
	volumePool?: VolumePoolApi;
	/** @internal */
	getPersistentVolumeClaim?(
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
	deletePersistentVolumeClaim(name: string, namespace: string): Promise<void>;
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
