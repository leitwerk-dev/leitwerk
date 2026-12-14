import { createHash, randomUUID } from "node:crypto";
import type {
	KubernetesResource,
	KubernetesResourceApi,
	KubernetesStorageClass,
} from "./kubernetes-api-client.js";
import { buildPreparationPodSpec, createPreparationController } from "./kubernetes-preparation.js";
import {
	WORKER_LABEL_COMPONENT,
	WORKER_LABEL_MANAGED_BY,
	WORKER_LABEL_MANAGED_BY_VALUE,
} from "./worker-labels.js";

export const POOL_LABEL = "leitwerk.dev/volume-pool";
const CLAIM_UID = "leitwerk.dev/preparation-claim-uid";
const CLAIM_NAME = "leitwerk.dev/preparation-claim-name";
const POLICY = "leitwerk.dev/original-reclaim-policy";
const TARGET_CLASS = "leitwerk.dev/target-storage-class";
const STATE = "leitwerk.dev/volume-pool-state";
const SIZE = "leitwerk.dev/preparation-size";
const MODES = "leitwerk.dev/preparation-access-modes";

/** @internal */
export interface VolumePoolOptions {
	/** @internal */
	api: KubernetesResourceApi;
	/** @internal */
	namespace: string;
	/** @internal */
	count: number;
	/** @internal */
	storageClassName: string;
	/** @internal */
	size: string;
	/** @internal */
	accessModes: string[];
	/** @internal */
	image: string;
	/** @internal */
	imagePullPolicy?: string;
	/** @internal */
	imagePullSecrets?: string[];
	/** @internal */
	nodeSelector?: Record<string, string>;
	/** @internal */
	tolerations?: unknown[];
	/** @internal */
	onError?: (error?: unknown) => void;
	/** Clock seam; Kubernetes creation times survive controller restarts. @internal */
	now?: () => number;
}

/** Only the staging claim's UID authorizes rebinding; process claims are never recycled. @internal */
export function createKubernetesVolumePool(options: VolumePoolOptions) {
	const { api, namespace } = options;
	if (!Number.isSafeInteger(options.count) || options.count < 0)
		throw new Error("Invalid volume pool count");
	const poolId = createHash("sha256")
		.update(`${namespace}/${options.storageClassName}`)
		.digest("hex")
		.slice(0, 16);
	const selector = `${POOL_LABEL}=${poolId}`;
	const labels = {
		[WORKER_LABEL_MANAGED_BY]: WORKER_LABEL_MANAGED_BY_VALUE,
		[POOL_LABEL]: poolId,
		[WORKER_LABEL_COMPONENT]: "volume-preparation",
	};

	function preparationPod(claim: KubernetesResource): KubernetesResource {
		return {
			apiVersion: "v1",
			kind: "Pod",
			metadata: {
				name: claim.metadata.name,
				namespace,
				labels,
				ownerReferences: [
					{
						apiVersion: "v1",
						kind: "PersistentVolumeClaim",
						name: claim.metadata.name,
						uid: claim.metadata.uid ?? "",
					},
				],
			},
			spec: {
				...buildPreparationPodSpec(options, [{ name: "volume", mountPath: "/volume" }]),
				activeDeadlineSeconds: 900,
				volumes: [{ name: "volume", persistentVolumeClaim: { claimName: claim.metadata.name } }],
			},
		};
	}

	async function advanceVolume(pv: KubernetesResource, signal: AbortSignal): Promise<boolean> {
		const annotations = pv.metadata.annotations ?? {};
		const uid = annotations[CLAIM_UID];
		const name = annotations[CLAIM_NAME];
		const policy = annotations[POLICY];
		if (!uid || !name || !["Delete", "Retain"].includes(policy))
			throw new Error("Invalid prepared-volume ownership");
		if (pv.metadata.deletionTimestamp) return false;
		const claim = pv.spec?.claimRef;
		if (claim && claim.uid !== uid) {
			// A process has consumed this PV, including if it was already released again.
			const remainingLabels = { ...pv.metadata.labels };
			delete remainingLabels[POOL_LABEL];
			await api.patchPersistentVolume(
				pv,
				[
					{ op: "add", path: "/spec/persistentVolumeReclaimPolicy", value: policy },
					{ op: "add", path: "/metadata/labels", value: remainingLabels },
				],
				signal,
			);
			return false;
		}
		if (claim) {
			if (pv.spec?.persistentVolumeReclaimPolicy !== "Retain")
				throw new Error("Staging PV must be retained before release");
			const pod = await api.getResource("pods", namespace, name, signal);
			if (pod) {
				if (
					pod.metadata.labels?.[POOL_LABEL] !== poolId ||
					!pod.metadata.ownerReferences?.some((owner) => owner.uid === uid)
				)
					throw new Error("Preparation Pod ownership mismatch");
				await api.deleteResource("pods", namespace, pod, signal, 1);
				return true;
			}
			const pvc = await api.getResource("persistentvolumeclaims", namespace, name, signal);
			if (pvc) {
				if (pvc.metadata.uid !== uid) throw new Error("Preparation PVC ownership mismatch");
				await api.deleteResource("persistentvolumeclaims", namespace, pvc, signal, 1);
				return true;
			}
			if (pv.status?.phase === "Released") {
				await api.patchPersistentVolume(
					pv,
					[
						{ op: "test", path: "/spec/claimRef/uid", value: uid },
						{ op: "remove", path: "/spec/claimRef" },
					],
					signal,
				);
			}
			return true;
		}
		// Never restore Delete while the old Released status remains: a provisioner could reclaim it.
		if (pv.status?.phase === "Available" && annotations[STATE] !== "ready") {
			const stagingClass = await api.getResource<KubernetesStorageClass>(
				"storageclasses",
				"",
				name,
				signal,
			);
			if (stagingClass) {
				if (stagingClass.metadata.labels?.[POOL_LABEL] !== poolId)
					throw new Error("Staging StorageClass ownership mismatch");
				await api.deleteResource("storageclasses", "", stagingClass, signal);
				return true;
			}
			const targetClass = annotations[TARGET_CLASS];
			if (!targetClass) throw new Error("Target StorageClass is missing");
			await api.patchPersistentVolume(
				pv,
				[
					{ op: "add", path: "/spec/persistentVolumeReclaimPolicy", value: policy },
					{ op: "add", path: "/spec/storageClassName", value: targetClass },
					{ op: "add", path: "/metadata/annotations", value: { ...annotations, [STATE]: "ready" } },
				],
				signal,
			);
		}
		return (
			annotations[STATE] !== "ready" ||
			(annotations[SIZE] === options.size &&
				annotations[MODES] === JSON.stringify(options.accessModes))
		);
	}

	/** @internal */
	async function reconcile(signal: AbortSignal) {
		const volumes = await api.listResources("persistentvolumes", "", selector, signal);
		const classes = await api.listResources<KubernetesStorageClass>(
			"storageclasses",
			"",
			selector,
			signal,
		);
		const active = new Set<string>(classes.map((value) => value.metadata.name));
		for (const pv of volumes) {
			if (await advanceVolume(pv, signal)) active.add(pv.metadata.annotations?.[CLAIM_NAME] ?? "");
		}
		const failures: string[] = [];
		const claims = await api.listResources("persistentvolumeclaims", namespace, selector, signal);
		for (const claim of claims) {
			active.add(claim.metadata.name);
			if (!claim.metadata.uid || claim.spec?.storageClassName !== claim.metadata.name)
				throw new Error("Invalid staging PVC identity");
			if (
				claim.metadata.deletionTimestamp ||
				volumes.some((pv) => pv.metadata.annotations?.[CLAIM_UID] === claim.metadata.uid)
			)
				continue;
			const pod = await api.getResource("pods", namespace, claim.metadata.name, signal);
			if (!pod) {
				await api.createResource("pods", namespace, preparationPod(claim), signal);
				continue;
			}
			if (
				pod.metadata.labels?.[POOL_LABEL] !== poolId ||
				!pod.metadata.ownerReferences?.some((owner) => owner.uid === claim.metadata.uid)
			)
				throw new Error("Preparation Pod ownership mismatch");
			const created = Date.parse(claim.metadata.creationTimestamp ?? "");
			const ageSeconds = Number.isFinite(created)
				? Math.max(0, Math.floor(((options.now?.() ?? Date.now()) - created) / 1_000))
				: undefined;
			if (
				pod.status?.phase === "Failed" ||
				(pod.status?.phase !== "Succeeded" && ageSeconds !== undefined && ageSeconds >= 900)
			) {
				// Keep the failed receipt and reservation across restarts. An operator retries
				// the same PVC by deleting its Pod only after fixing storage; never allocate
				// another volume to work around replica scheduling or attach failures.
				failures.push(
					`${namespace}/${pod.metadata.name}: age=${ageSeconds ?? "unknown"}s phase=${pod.status?.phase ?? "unknown"} reason=${pod.status?.reason ?? pod.status?.conditions?.find((condition) => condition.status === "False")?.reason ?? "inspect Pod events and CSI/Longhorn scheduling conditions"}`,
				);
				continue;
			}
			if (pod.status?.phase !== "Succeeded" || !claim.spec?.volumeName) continue;
			const pv = await api.getResource("persistentvolumes", "", claim.spec.volumeName, signal);
			if (
				!pv ||
				pv.spec?.claimRef?.uid !== claim.metadata.uid ||
				pv.metadata.ownerReferences?.length ||
				pv.metadata.deletionTimestamp
			)
				throw new Error("Cannot safely retain staging volume");
			if (pv.metadata.labels?.[POOL_LABEL]) throw new Error("PV already belongs to a pool");
			const policy = pv.spec?.persistentVolumeReclaimPolicy;
			if (!policy || !["Delete", "Retain"].includes(policy))
				throw new Error("Unsupported reclaim policy");
			await api.patchPersistentVolume(
				pv,
				[
					{
						op: "add",
						path: "/metadata/labels",
						value: { ...pv.metadata.labels, [POOL_LABEL]: poolId },
					},
					{
						op: "add",
						path: "/metadata/annotations",
						value: {
							...pv.metadata.annotations,
							[CLAIM_UID]: claim.metadata.uid,
							[CLAIM_NAME]: claim.metadata.name,
							[POLICY]: policy,
							[STATE]: "preparing",
							"leitwerk.dev/preparation-pod-uid": pod.metadata.uid ?? "",
							"leitwerk.dev/preparation-image": options.image,
							"leitwerk.dev/preparation-completed-at": new Date(
								options.now?.() ?? Date.now(),
							).toISOString(),
							[TARGET_CLASS]: options.storageClassName,
							[SIZE]: claim.metadata.annotations?.[SIZE],
							[MODES]: claim.metadata.annotations?.[MODES],
						},
					},
					{ op: "add", path: "/spec/persistentVolumeReclaimPolicy", value: "Retain" },
				],
				signal,
			);
		}
		for (const stagingClass of classes) {
			const name = stagingClass.metadata.name;
			if (
				stagingClass.metadata.deletionTimestamp ||
				claims.some((claim) => claim.metadata.name === name) ||
				volumes.some((pv) => pv.metadata.annotations?.[CLAIM_NAME] === name)
			)
				continue;
			await api.createResource(
				"persistentvolumeclaims",
				namespace,
				{
					apiVersion: "v1",
					kind: "PersistentVolumeClaim",
					metadata: {
						name,
						namespace,
						labels,
						annotations: {
							[SIZE]: stagingClass.metadata.annotations?.[SIZE] ?? "",
							[MODES]: stagingClass.metadata.annotations?.[MODES] ?? "",
						},
					},
					spec: {
						storageClassName: name,
						accessModes: JSON.parse(stagingClass.metadata.annotations?.[MODES] ?? "null"),
						volumeMode: "Filesystem",
						resources: {
							requests: {
								storage: stagingClass.metadata.annotations?.[SIZE],
							},
						},
					},
				},
				signal,
			);
		}
		if (active.size < options.count) {
			const source = await api.getResource<KubernetesStorageClass>(
				"storageclasses",
				"",
				options.storageClassName,
				signal,
			);
			if (!source || ["kubernetes.io/no-provisioner", "manual"].includes(source.provisioner))
				throw new Error("Volume pre-provisioning requires a dynamic StorageClass");
			for (let i = active.size; i < options.count; i++) {
				signal.throwIfAborted();
				// A unique staging class prevents preparation PVCs from consuming the ready pool.
				await api.createResource(
					"storageclasses",
					"",
					{
						apiVersion: "storage.k8s.io/v1",
						kind: "StorageClass",
						metadata: {
							name: `lw-volume-${randomUUID()}`,
							labels,
							annotations: {
								...Object.fromEntries(
									Object.entries(source.metadata.annotations ?? {}).filter(
										([key]) =>
											![
												"storageclass.kubernetes.io/is-default-class",
												"storageclass.beta.kubernetes.io/is-default-class",
												"kubectl.kubernetes.io/last-applied-configuration",
											].includes(key),
									),
								),
								[SIZE]: options.size,
								[MODES]: JSON.stringify(options.accessModes),
							},
						},
						provisioner: source.provisioner,
						parameters: source.parameters,
						reclaimPolicy: source.reclaimPolicy,
						mountOptions: source.mountOptions,
						allowVolumeExpansion: source.allowVolumeExpansion,
						volumeBindingMode: source.volumeBindingMode,
						allowedTopologies: source.allowedTopologies,
					},
					signal,
				);
			}
		}
		if (failures.length) throw new Error(`Volume pool preparation blocked: ${failures.join("; ")}`);
	}

	return {
		/** @internal */
		poolId,
		/** @internal */
		reconcile,
		...createPreparationController(reconcile, 2_000, options.onError, 30_000),
	};
}
