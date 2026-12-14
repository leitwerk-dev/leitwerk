import type { KubernetesResourceApi } from "./kubernetes-api-client.js";
import { POOL_LABEL } from "./kubernetes-volume-pool.js";
import type { ProcessVolumeReclamation } from "./types.js";
import {
	WORKER_LABEL_COMPONENT,
	WORKER_LABEL_INSTANCE_ID,
	WORKER_LABEL_MANAGED_BY,
	WORKER_LABEL_MANAGED_BY_VALUE,
} from "./worker-labels.js";

/** Persist ownership and any terminal disposal authorization before PVC deletion. @internal */
export async function retireKubernetesProcessVolume(input: {
	/** @internal */
	api: KubernetesResourceApi;
	/** @internal */
	namespace: string;
	/** @internal */
	name: string;
	/** @internal */
	instanceId: string;
	/** @internal */
	signal: AbortSignal;
	/** @internal */
	reason?: "retention-expired" | "process-deleted";
	/** @internal */
	reclaimBackingStorage?: ProcessVolumeReclamation | "process-deleted";
}): Promise<void> {
	const { api, namespace, name, instanceId, signal } = input;
	const reclamation = input.reclaimBackingStorage;
	if (
		typeof reclamation === "object" &&
		(!["completed", "aborted"].includes(reclamation.lifecycleStatus) ||
			!Number.isFinite(Date.parse(reclamation.closedAt)) ||
			Date.parse(reclamation.closedAt) > Date.now())
	)
		throw new Error("Backing-storage reclamation requires a closed terminal process");
	if (reclamation === "process-deleted" && input.reason !== "process-deleted")
		throw new Error("Explicit storage deletion requires a process deletion request");
	const pvc = await api.getResource("persistentvolumeclaims", namespace, name, signal);
	if (!pvc) return;
	const labels = pvc.metadata.labels;
	if (
		!pvc.metadata.uid ||
		labels?.[WORKER_LABEL_MANAGED_BY] !== WORKER_LABEL_MANAGED_BY_VALUE ||
		labels[WORKER_LABEL_COMPONENT] !== "process-volume" ||
		labels[WORKER_LABEL_INSTANCE_ID] !== instanceId ||
		pvc.metadata.ownerReferences?.length
	)
		throw new Error("Cannot retire a foreign or ambiguous process PVC");
	if (reclamation && !pvc.spec?.volumeName)
		throw new Error(
			"PVC is still provisioning; preserve its identity until the backing PV can be audited",
		);
	const pods = await api.listResources("pods", namespace, "", signal);
	for (const pod of pods) {
		if (["Succeeded", "Failed"].includes(pod.status?.phase ?? "")) continue;
		if (!pod.spec || (pod.spec.volumes !== undefined && !Array.isArray(pod.spec.volumes)))
			throw new Error("Cannot verify volume references for a live Pod");
		if (pod.spec.volumes?.some((volume) => volume.persistentVolumeClaim?.claimName === name))
			throw new Error("Cannot retire a process volume referenced by a live Pod");
	}
	if (pvc.spec?.volumeName) {
		const pv = await api.getResource("persistentvolumes", "", pvc.spec.volumeName, signal);
		if (
			!pv ||
			(pv.metadata.labels?.[WORKER_LABEL_MANAGED_BY] !== undefined &&
				pv.metadata.labels[WORKER_LABEL_MANAGED_BY] !== WORKER_LABEL_MANAGED_BY_VALUE) ||
			(pv.metadata.labels?.[WORKER_LABEL_INSTANCE_ID] !== undefined &&
				pv.metadata.labels[WORKER_LABEL_INSTANCE_ID] !== instanceId) ||
			pv.metadata.ownerReferences?.length ||
			pv.metadata.deletionTimestamp ||
			pv.spec?.claimRef?.uid !== pvc.metadata.uid ||
			pv.spec?.claimRef?.name !== name ||
			pv.spec?.claimRef?.namespace !== namespace
		)
			throw new Error("Cannot retire a volume with ambiguous claim ownership");
		const csi = pv.spec?.csi as { driver?: string; volumeHandle?: string } | undefined;
		if (
			reclamation &&
			(!csi?.driver ||
				!csi.volumeHandle ||
				pv.metadata.annotations?.["pv.kubernetes.io/provisioned-by"] !== csi.driver ||
				!["Retain", "Delete"].includes(pv.spec?.persistentVolumeReclaimPolicy ?? ""))
		)
			throw new Error(
				"Backing-storage reclamation requires an owned dynamically provisioned CSI volume",
			);
		const volumeLabels: Record<string, string> = {
			...pv.metadata.labels,
			[WORKER_LABEL_MANAGED_BY]: WORKER_LABEL_MANAGED_BY_VALUE,
			[WORKER_LABEL_COMPONENT]: "process-volume",
			[WORKER_LABEL_INSTANCE_ID]: instanceId,
			...(reclamation ? { "leitwerk.dev/reclamation": "terminal" } : {}),
		};
		// End pool ownership atomically: a stale pool reconciler must not restore
		// Retain after a fast process closes. Both writers use resourceVersion tests.
		delete volumeLabels[POOL_LABEL];
		await api.patchPersistentVolume(
			pv,
			[
				{
					op: "add",
					path: "/metadata/labels",
					value: volumeLabels,
				},
				{
					op: "add",
					path: "/metadata/annotations",
					value: {
						...pv.metadata.annotations,
						"leitwerk.dev/retirement": JSON.stringify({
							instanceId,
							namespace,
							claimName: name,
							claimUid: pvc.metadata.uid,
							volumeUid: pv.metadata.uid,
							reason: input.reason ?? "retention-expired",
							...(reclamation
								? {
										reclamation:
											typeof reclamation === "object"
												? { policy: "terminal-process", ...reclamation }
												: { policy: "process-deletion" },
									}
								: {}),
						}),
					},
				},
				// Arm CSI reclamation before deleting the claim. A crash after this
				// patch is safe: retry either repeats it or CSI completes independently.
				...(reclamation
					? [{ op: "add", path: "/spec/persistentVolumeReclaimPolicy", value: "Delete" }]
					: []),
			],
			signal,
		);
	}
	await api.deleteResource("persistentvolumeclaims", namespace, pvc, signal, 1);
}
