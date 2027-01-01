import type {
	KubernetesApiClient,
	KubernetesApiRequestOptions,
	KubernetesNamespaceSummary,
	KubernetesObjectMetadata,
	KubernetesPodDiagnosticOptions,
	KubernetesPodSummary,
	KubernetesPvcSummary,
	KubernetesResource,
	KubernetesResourceKind,
	KubernetesStorageClass,
} from "./kubernetes-api-client.js";
import {
	type KubernetesConfigMapManifest,
	type KubernetesDockerConfigJsonSecretManifest,
	type KubernetesPersistentVolumeClaimManifest,
	type KubernetesPodDiagnosticsSnapshot,
	type KubernetesPodEventSummary,
	type KubernetesPodManifest,
	type KubernetesProcessNamespaceManifest,
	mapKubernetesPodExit,
} from "./kubernetes-manifests.js";
import type { WorkerExitInfo } from "./types.js";

function labelsMatch(actual: Record<string, string>, selector: Record<string, string>): boolean {
	return Object.entries(selector).every(([key, value]) => actual[key] === value);
}

function selectorMatches(labels: Record<string, string> | undefined, selector: string): boolean {
	if (!selector) return true;
	const parsed = Object.fromEntries(selector.split(",").map((entry) => entry.split("=", 2)));
	return labelsMatch(labels ?? {}, parsed);
}

/** @internal */
export class FakeKubernetesApiClient implements KubernetesApiClient {
	private uidCounter = 0;
	readonly namespaces = new Map<string, KubernetesProcessNamespaceManifest>();
	readonly configMaps = new Map<string, KubernetesConfigMapManifest>();
	readonly secrets = new Map<string, KubernetesDockerConfigJsonSecretManifest>();
	readonly pvcs = new Map<
		string,
		KubernetesPersistentVolumeClaimManifest & {
			metadata: KubernetesPersistentVolumeClaimManifest["metadata"] & { uid?: string };
			phase?: string;
		}
	>();
	readonly persistentVolumes = new Map<string, KubernetesResource>();
	readonly storageClasses = new Map<string, KubernetesStorageClass>();
	readonly nodes = new Map<string, KubernetesResource>();
	readonly pods = new Map<
		string,
		KubernetesPodManifest & {
			phase?: string;
			status?: KubernetesPodDiagnosticsSnapshot;
		}
	>();
	readonly deletedNamespaces: string[] = [];
	readonly deletedPods: Array<{
		name: string;
		namespace: string;
		gracePeriodSeconds: number;
	}> = [];
	readonly deletedPvcs: Array<{
		name: string;
		namespace: string;
	}> = [];
	private readonly listeners = new Map<string, Array<(info: WorkerExitInfo) => void>>();
	private readonly podEvents = new Map<string, KubernetesPodEventSummary[]>();
	private readonly pvcEvents = new Map<string, KubernetesPodEventSummary[]>();

	async ensureNamespace(manifest: KubernetesProcessNamespaceManifest): Promise<void> {
		this.namespaces.set(manifest.metadata.name, structuredClone(manifest));
	}

	async deleteNamespace(name: string): Promise<void> {
		this.deletedNamespaces.push(name);
		this.namespaces.delete(name);
		for (const resources of [this.configMaps, this.secrets, this.pvcs, this.pods]) {
			for (const resourceKey of resources.keys()) {
				if (resourceKey.startsWith(`${name}/`)) resources.delete(resourceKey);
			}
		}
	}

	async listNamespaces(labels: Record<string, string>): Promise<KubernetesNamespaceSummary[]> {
		const summaries: KubernetesNamespaceSummary[] = [];
		for (const namespace of this.namespaces.values()) {
			if (!labelsMatch(namespace.metadata.labels, labels)) continue;
			summaries.push({
				name: namespace.metadata.name,
				labels: { ...namespace.metadata.labels },
			});
		}
		return summaries;
	}

	async ensureServiceAccount(
		_name: string,
		_namespace: string,
		_labels: Record<string, string>,
	): Promise<void> {
		// The fake client does not model ServiceAccount objects separately; ensure is idempotent.
	}

	async ensureConfigMap(manifest: KubernetesConfigMapManifest): Promise<void> {
		this.configMaps.set(
			key(manifest.metadata.namespace, manifest.metadata.name),
			structuredClone(manifest),
		);
	}

	async getDockerConfigJsonSecret(name: string, namespace: string): Promise<string> {
		const secret = this.secrets.get(key(namespace, name));
		if (!secret) throw new Error(`Kubernetes image-pull Secret ${namespace}/${name} was not found`);
		return secret.data[".dockerconfigjson"];
	}

	async ensureDockerConfigJsonSecret(
		manifest: KubernetesDockerConfigJsonSecretManifest,
	): Promise<void> {
		this.secrets.set(
			key(manifest.metadata.namespace, manifest.metadata.name),
			structuredClone(manifest),
		);
	}

	private resourceStore(
		kind: KubernetesResourceKind,
	): Map<string, KubernetesResource | KubernetesStorageClass> {
		switch (kind) {
			case "persistentvolumeclaims":
				return this.pvcs as unknown as Map<string, KubernetesResource>;
			case "persistentvolumes":
				return this.persistentVolumes;
			case "pods":
				return this.pods as unknown as Map<string, KubernetesResource>;
			case "nodes":
				return this.nodes;
			case "storageclasses":
				return this.storageClasses;
		}
	}

	async getResource<T extends KubernetesResource | KubernetesStorageClass = KubernetesResource>(
		kind: KubernetesResourceKind,
		namespace: string,
		name: string,
		signal: AbortSignal,
	): Promise<T | null> {
		signal.throwIfAborted();
		const entry = this.resourceStore(kind).get(
			kind === "storageclasses" || kind === "persistentvolumes" || kind === "nodes"
				? name
				: key(namespace, name),
		);
		return entry ? (structuredClone(entry) as T) : null;
	}

	async listResources<T extends KubernetesResource | KubernetesStorageClass = KubernetesResource>(
		kind: KubernetesResourceKind,
		namespace: string,
		labelSelector: string,
		signal: AbortSignal,
	): Promise<T[]> {
		signal.throwIfAborted();
		const items: T[] = [];
		for (const item of this.resourceStore(kind).values()) {
			if (namespace && item.metadata.namespace !== namespace) continue;
			if (!selectorMatches(item.metadata.labels, labelSelector)) continue;
			items.push(structuredClone(item) as T);
		}
		return items;
	}

	async createResource(
		kind: KubernetesResourceKind,
		namespace: string,
		object: KubernetesResource | KubernetesStorageClass,
		signal: AbortSignal,
	): Promise<void> {
		signal.throwIfAborted();
		const k =
			kind === "storageclasses" || kind === "persistentvolumes" || kind === "nodes"
				? object.metadata.name
				: key(namespace, object.metadata.name);
		this.resourceStore(kind).set(
			k,
			structuredClone({
				...object,
				metadata: {
					...object.metadata,
					uid: object.metadata.uid ?? `fake-uid-${++this.uidCounter}`,
				},
			}),
		);
	}

	async deleteResource(
		kind: KubernetesResourceKind,
		namespace: string,
		object: { metadata: Pick<KubernetesObjectMetadata, "name" | "uid"> },
		signal: AbortSignal,
	): Promise<void> {
		signal.throwIfAborted();
		if (!object.metadata.uid) throw new Error(`${kind} resource identity is missing`);
		const k =
			kind === "storageclasses" || kind === "persistentvolumes" || kind === "nodes"
				? object.metadata.name
				: key(namespace, object.metadata.name);
		this.resourceStore(kind).delete(k);
		if (kind === "persistentvolumeclaims") {
			this.deletedPvcs.push({ name: object.metadata.name, namespace });
		}
	}

	async patchPersistentVolume(
		volume: KubernetesResource,
		operations: Array<Record<string, unknown>>,
		signal: AbortSignal,
	): Promise<void> {
		signal.throwIfAborted();
		if (!volume.metadata.uid || !volume.metadata.resourceVersion) {
			throw new Error("PV identity is missing");
		}
		const current = this.persistentVolumes.get(volume.metadata.name);
		if (!current) throw new Error(`PersistentVolume ${volume.metadata.name} not found`);
		for (const op of operations) {
			if (op.op === "add" || op.op === "replace") {
				const parts = String(op.path).slice(1).split("/");
				const field = parts.pop() ?? "";
				let target = current as unknown as Record<string, unknown>;
				for (const part of parts) {
					target[part] ??= {};
					target = target[part] as Record<string, unknown>;
				}
				target[field] = structuredClone(op.value);
			}
		}
	}

	async getPersistentVolumeClaim(
		name: string,
		namespace: string,
	): Promise<KubernetesPvcSummary | null> {
		const pvc = this.pvcs.get(`${namespace}/${name}`);
		return pvc
			? { uid: pvc.metadata.uid, phase: pvc.phase, storageClass: pvc.spec.storageClassName }
			: null;
	}

	async ensurePersistentVolumeClaim(
		manifest: KubernetesPersistentVolumeClaimManifest,
	): Promise<void> {
		const pvcKey = key(manifest.metadata.namespace, manifest.metadata.name);
		if (!this.pvcs.has(pvcKey)) {
			const cloned = structuredClone(manifest);
			this.pvcs.set(pvcKey, {
				...cloned,
				metadata: { ...cloned.metadata, uid: `pvc-uid-${++this.uidCounter}` },
			});
		}
	}

	async createPod(manifest: KubernetesPodManifest): Promise<void> {
		this.pods.set(key(manifest.metadata.namespace, manifest.metadata.name), {
			...structuredClone(manifest),
			phase: "Running",
		});
	}

	async deletePod(
		name: string,
		namespace: string,
		options: KubernetesApiRequestOptions & {
			gracePeriodSeconds: number;
		},
	): Promise<void> {
		options.signal?.throwIfAborted();
		this.deletedPods.push({ name, namespace, gracePeriodSeconds: options.gracePeriodSeconds });
		this.pods.delete(key(namespace, name));
		this.emit(name, namespace, { exitCode: 0, signal: null, reason: "Deleted" });
	}

	async getPod(
		name: string,
		namespace: string,
		options?: KubernetesApiRequestOptions,
	): Promise<KubernetesPodSummary | null> {
		options?.signal?.throwIfAborted();
		const pod = this.pods.get(key(namespace, name));
		return pod
			? {
					name: pod.metadata.name,
					namespace: pod.metadata.namespace,
					labels: { ...pod.metadata.labels },
					phase: pod.phase,
				}
			: null;
	}

	async getPodDiagnostics(
		name: string,
		namespace: string,
		options?: KubernetesApiRequestOptions,
	): Promise<KubernetesPodDiagnosticsSnapshot | null> {
		options?.signal?.throwIfAborted();
		const pod = this.pods.get(key(namespace, name));
		if (!pod) return null;
		return {
			...(pod.status ? structuredClone(pod.status) : {}),
			phase: pod.status?.phase ?? pod.phase,
		};
	}

	async listPodEvents(
		name: string,
		namespace: string,
		options?: KubernetesApiRequestOptions,
	): Promise<KubernetesPodEventSummary[]> {
		options?.signal?.throwIfAborted();
		return (this.podEvents.get(key(namespace, name)) ?? []).map((event) => ({ ...event }));
	}

	async listPvcEvents(
		name: string,
		namespace: string,
		options?: KubernetesApiRequestOptions,
	): Promise<KubernetesPodEventSummary[]> {
		options?.signal?.throwIfAborted();
		return (this.pvcEvents.get(key(namespace, name)) ?? []).map((event) => ({ ...event }));
	}

	async listPods(
		namespace: string,
		labels: Record<string, string>,
	): Promise<KubernetesPodSummary[]> {
		const summaries: KubernetesPodSummary[] = [];
		for (const pod of this.pods.values()) {
			if (pod.metadata.namespace !== namespace) continue;
			if (!labelsMatch(pod.metadata.labels, labels)) continue;
			summaries.push({
				name: pod.metadata.name,
				namespace: pod.metadata.namespace,
				labels: { ...pod.metadata.labels },
				phase: pod.phase,
			});
		}
		return summaries;
	}

	onPodExit(
		name: string,
		namespace: string,
		listener: (info: WorkerExitInfo) => void,
		_options?: KubernetesPodDiagnosticOptions,
	): () => void {
		const k = key(namespace, name);
		const listeners = this.listeners.get(k) ?? [];
		listeners.push(listener);
		this.listeners.set(k, listeners);
		return () => {
			const existing = this.listeners.get(k) ?? [];
			this.listeners.set(
				k,
				existing.filter((entry) => entry !== listener),
			);
		};
	}

	recordPodEvent(name: string, namespace: string, event: KubernetesPodEventSummary): void {
		const k = key(namespace, name);
		const events = this.podEvents.get(k) ?? [];
		events.push({ ...event });
		this.podEvents.set(k, events);
	}

	recordPvcEvent(name: string, namespace: string, event: KubernetesPodEventSummary): void {
		const k = key(namespace, name);
		const events = this.pvcEvents.get(k) ?? [];
		events.push({ ...event });
		this.pvcEvents.set(k, events);
	}

	setPodDiagnostics(
		name: string,
		namespace: string,
		status: KubernetesPodDiagnosticsSnapshot,
	): void {
		const pod = this.pods.get(key(namespace, name));
		if (pod) {
			pod.status = structuredClone(status);
			if (status.phase) pod.phase = status.phase;
		}
	}

	setPvcPhase(name: string, namespace: string, phase: string): void {
		const pvc = this.pvcs.get(key(namespace, name));
		if (pvc) pvc.phase = phase;
	}

	simulatePodFailure(name: string, namespace: string, info: WorkerExitInfo): void {
		const pod = this.pods.get(key(namespace, name));
		if (pod) pod.phase = "Failed";
		const events = this.podEvents.get(key(namespace, name));
		this.emit(
			name,
			namespace,
			mapKubernetesPodExit({
				phase: "Failed",
				reason: info.reason,
				exitCode: info.exitCode,
				signal: info.signal,
				oomKilled: info.oomKilled,
				events,
				pod: pod?.status,
			}),
		);
	}

	private emit(name: string, namespace: string, info: WorkerExitInfo): void {
		const k = key(namespace, name);
		const listeners = this.listeners.get(k) ?? [];
		this.listeners.delete(k);
		for (const listener of listeners) listener(info);
	}
}

function key(namespace: string, name: string): string {
	return `${namespace}/${name}`;
}
