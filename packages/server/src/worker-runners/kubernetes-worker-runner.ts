import { readFileSync } from "node:fs";
import {
	SESSION_TRANSFER_HELPER_ENTRY_PATH,
	SESSION_TRANSFER_HELPER_MOUNT_PATH,
} from "@leitwerk-dev/session-transfer";
import {
	createHelperProcessStateExporter,
	exportHelperEnvironment,
} from "./helper-process-state-exporter.js";
import type { KubernetesApiClient } from "./kubernetes-api-client.js";
import {
	createKubernetesImagePreload,
	type ImagePreparationEvent,
} from "./kubernetes-image-preload.js";
import {
	buildKubernetesDockerConfigJsonSecretManifest,
	buildKubernetesExportHelperPodManifest,
	buildKubernetesProcessNamespaceManifest,
	buildKubernetesProcessPvcManifest,
	buildKubernetesServerCaConfigMapManifest,
	buildKubernetesWorkerPodManifest,
	classifyKubernetesApiError,
	extractKubernetesFailureSnapshot,
	KUBERNETES_WORKER_SERVER_CA_CONFIG_MAP_KEY,
	KUBERNETES_WORKER_SERVER_CA_CONFIG_MAP_NAME,
	KUBERNETES_WORKER_SERVER_CA_MOUNT_PATH,
	type KubernetesDockerPodSpecOptions,
	type KubernetesPodSpecOptions,
	type KubernetesProcessVolumeSpec,
	kubernetesExportHelperPodName,
	kubernetesProcessNamespaceName,
	kubernetesProcessPvcName,
} from "./kubernetes-manifests.js";
import { createKubernetesPreparation } from "./kubernetes-preparation.js";
import { sampleKubernetesStartup, startupReceipt } from "./kubernetes-startup-sampler.js";
import { createKubernetesVolumePool } from "./kubernetes-volume-pool.js";
import { retireKubernetesProcessVolume } from "./kubernetes-volume-retirement.js";
import { UnitExitNotifier } from "./runner-utils.js";
import type {
	IsolatedStartWorkerInput,
	ProcessStateExporter,
	ProcessStateExportHelperRelayProvider,
	ProcessVolume,
	StopWorkerOptions,
	WorkerRunner,
	WorkerUnit,
	WorkerUnitDescriptor,
	WorkerUnitRef,
} from "./types.js";
import { WorkerStartDiagnosticError } from "./types.js";
import {
	managedExportHelperLabelSelector,
	managedProcessNamespaceLabelSelector,
	managedWorkerLabelSelector,
	parseWorkerUnitIdentity,
	WORKER_LABEL_COMPONENT,
	WORKER_LABEL_INSTANCE_ID,
	WORKER_LABEL_MANAGED_BY,
	WORKER_LABEL_MANAGED_BY_VALUE,
} from "./worker-labels.js";

async function runKubernetesPhase<T>(
	phase: import("@leitwerk-dev/domain").WorkerStartupFailurePhase,
	operation: () => Promise<T>,
	sensitiveValues: readonly string[] = [],
): Promise<T> {
	try {
		return await operation();
	} catch (error) {
		if (error instanceof WorkerStartDiagnosticError) throw error;
		const classified = classifyKubernetesApiError(error, phase, sensitiveValues);
		throw new WorkerStartDiagnosticError(classified.publicDiagnostic, error, {
			phase: classified.phase,
			exceptionClass: classified.exceptionClass,
			providerReason: classified.providerReason,
			retryable: classified.retryable,
		});
	}
}

/** @internal */
export interface KubernetesWorkerRunnerOptions {
	/** Enable CSI backing reclamation for explicit process deletion. @internal */
	reclaimOnClose?: boolean;
	imagePreload?: {
		/** @internal */
		images: string[];
		/** @internal */
		onEvent?: (event: ImagePreparationEvent) => void;
	};
	preProvision?: {
		/** @internal */
		count: number;
		/** @internal */
		onError?: (error?: unknown) => void;
	};
	client: KubernetesApiClient;
	/** Prefix used to derive one Kubernetes namespace per process instance. @internal */
	processNamespacePrefix: string;
	volume: KubernetesProcessVolumeSpec;
	/** Storage and Pod wiring for process definitions that require private Docker. @internal */
	docker?: KubernetesDockerPodSpecOptions & {
		/** @internal */
		processStorageClassName: string;
	};
	/** Maximum wait after deletion before replacement is rejected. @internal */
	podDisappearanceTimeoutMs?: number;
	podDisappearancePollIntervalMs?: number;
	/** Test seam for bounded disappearance polling. @internal */
	delay?: (ms: number) => Promise<void>;
	/** Server-local CA bundle copied into each process namespace for worker TLS trust. @internal */
	serverCaFile?: string;
	/** Namespace containing operator-managed source image-pull Secrets. @internal */
	serverNamespace?: string;
	/** Docker registry Secrets copied into every process namespace. @internal */
	imagePullSecretCopies?: Array<{
		/** @internal */
		sourceName: string;
		/** @internal */
		targetName: string;
	}>;
	pod?: Omit<KubernetesPodSpecOptions, "namespace">;
	/** Stable internal URL used by PVC export helpers. @internal */
	serverUrl?: string;
	/** Trusted image containing the bundled session-transfer helper entrypoint. @internal */
	exporterImage?: string;
	/** Pull policy for the trusted helper image. @internal */
	exporterImagePullPolicy?: string;
	/** Server-owned relay registry used by PVC export helpers. @internal */
	helperRelays?: ProcessStateExportHelperRelayProvider;
}

/** @internal */
export function createKubernetesWorkerRunner(options: KubernetesWorkerRunnerOptions): {
	/** @internal */
	runner: WorkerRunner<IsolatedStartWorkerInput>;
	/** @internal */
	volume: ProcessVolume;
	/** @internal */
	exporter: ProcessStateExporter;
	/** @internal */
	preparation?: ReturnType<typeof createKubernetesPreparation>;
} {
	if (!options.serverUrl || !options.exporterImage || !options.helperRelays) {
		throw new Error("Kubernetes transfer exporter is not configured");
	}
	const { client } = options;
	const exporterServerUrl = options.serverUrl;
	const exporterImage = options.exporterImage;
	const helperRelays = options.helperRelays;
	const serverCaFile = options.serverCaFile?.trim();
	const serverCaConfig = serverCaFile
		? {
				serverCaConfigMap: {
					name: KUBERNETES_WORKER_SERVER_CA_CONFIG_MAP_NAME,
					key: KUBERNETES_WORKER_SERVER_CA_CONFIG_MAP_KEY,
					mountPath: KUBERNETES_WORKER_SERVER_CA_MOUNT_PATH,
				},
			}
		: {};
	const namespaceForProcess = (instanceId: string) =>
		kubernetesProcessNamespaceName(instanceId, options.processNamespacePrefix);
	const delay =
		options.delay ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
	const podDisappearanceTimeoutMs = options.podDisappearanceTimeoutMs ?? 30_000;
	const podDisappearancePollIntervalMs = options.podDisappearancePollIntervalMs ?? 250;

	async function releaseVolume(
		instanceId: string,
		retirement: Pick<
			Parameters<typeof retireKubernetesProcessVolume>[0],
			"reason" | "reclaimBackingStorage"
		> = {},
	) {
		const name = kubernetesProcessPvcName(instanceId, options.volume.namePrefix);
		const namespace = namespaceForProcess(instanceId);
		return retireKubernetesProcessVolume({
			api: client,
			namespace,
			name,
			instanceId,
			signal: AbortSignal.timeout(30_000),
			...retirement,
		});
	}

	const samplers = new Map<string, ReturnType<typeof sampleKubernetesStartup>>();
	const volume: ProcessVolume = {
		async ensure(instanceId, requirements, observer) {
			const namespaceManifest = buildKubernetesProcessNamespaceManifest({
				instanceId,
				processNamespacePrefix: options.processNamespacePrefix,
				...(requirements?.docker && options.docker?.isolation
					? { extraLabels: { "pod-security.kubernetes.io/enforce": "privileged" } }
					: {}),
			});
			if (requirements?.docker && options.docker) {
				const existing = await runKubernetesPhase("storage_configuration", () =>
					client.getPersistentVolumeClaim(
						kubernetesProcessPvcName(instanceId, options.volume.namePrefix),
						namespaceManifest.metadata.name,
					),
				);
				if (existing && existing.storageClass !== options.docker.processStorageClassName) {
					const message =
						"Docker requires the configured block StorageClass; preserve and migrate the existing process volume before resuming";
					throw new WorkerStartDiagnosticError(message, new Error(message), {
						phase: "storage_configuration",
						exceptionClass: "Error",
						providerReason: "storage_class_mismatch",
						retryable: false,
					});
				}
			}
			await runKubernetesPhase("namespace_setup", () => client.ensureNamespace(namespaceManifest));
			const copySecrets = (options.imagePullSecretCopies ?? []).map((copy) =>
				runKubernetesPhase("image_pull_secret_sync", async () => {
					const dockerConfigJson = await client.getDockerConfigJsonSecret(
						copy.sourceName,
						options.serverNamespace ?? "leitwerk-system",
					);
					await client.ensureDockerConfigJsonSecret(
						buildKubernetesDockerConfigJsonSecretManifest({
							instanceId,
							namespace: namespaceManifest.metadata.name,
							name: copy.targetName,
							dockerConfigJson,
						}),
					);
				}),
			);
			const workerServiceAccount = options.pod?.workerServiceAccount?.trim();
			const manifest = buildKubernetesProcessPvcManifest({
				instanceId,
				namespace: namespaceManifest.metadata.name,
				volume: {
					...options.volume,
					size: requirements?.size ?? options.volume.size,
					...(requirements?.docker && options.docker
						? { storageClassName: options.docker.processStorageClassName }
						: {}),
				},
			});
			try {
				await Promise.all([
					...copySecrets,
					...(serverCaFile
						? [
								runKubernetesPhase("server_ca_sync", () =>
									client.ensureConfigMap(
										buildKubernetesServerCaConfigMapManifest({
											instanceId,
											namespace: namespaceManifest.metadata.name,
											caPem: readFileSync(serverCaFile, "utf8"),
										}),
									),
								),
							]
						: []),
					...(workerServiceAccount && workerServiceAccount !== "default"
						? [
								runKubernetesPhase("service_account_setup", () =>
									client.ensureServiceAccount(
										workerServiceAccount,
										namespaceManifest.metadata.name,
										{
											[WORKER_LABEL_MANAGED_BY]: WORKER_LABEL_MANAGED_BY_VALUE,
											[WORKER_LABEL_COMPONENT]: "worker-service-account",
											[WORKER_LABEL_INSTANCE_ID]: instanceId,
										},
									),
								),
							]
						: []),
					runKubernetesPhase("volume_provisioning", async () => {
						startupReceipt(observer, "pvc_requested", {
							storageClass: manifest.spec.storageClassName,
						});
						await client.ensurePersistentVolumeClaim(manifest);
						startupReceipt(observer, "pvc_acknowledged", {
							storageClass: manifest.spec.storageClassName,
						});
						if (observer?.observe) {
							samplers.get(instanceId)?.stop();
							samplers.set(
								instanceId,
								sampleKubernetesStartup(
									client,
									observer,
									manifest.metadata.namespace,
									manifest.metadata.name,
								),
							);
						}
					}),
				]);
			} catch (error) {
				samplers.get(instanceId)?.stop();
				samplers.delete(instanceId);
				throw error;
			}
			return {
				instanceId,
				id: manifest.metadata.name,
				mountPath: options.volume.mountPath,
				namespace: manifest.metadata.namespace,
			};
		},
		release: releaseVolume,
		async deleteProcessResources(instanceId) {
			samplers.get(instanceId)?.stop();
			samplers.delete(instanceId);
			await releaseVolume(instanceId, {
				reason: "process-deleted",
				reclaimBackingStorage: options.reclaimOnClose ? "process-deleted" : undefined,
			});
			await client.deleteNamespace(namespaceForProcess(instanceId));
		},
	};

	const exitNotifier = new UnitExitNotifier();
	const unsubscribers = new Map<string, () => void>();
	const disappearancePromises = new Map<string, Promise<void>>();
	const unitSensitiveValues = new Map<string, readonly string[]>();

	function unitKey(namespace: string, unitId: string): string {
		return `${namespace}/${unitId}`;
	}

	function deletePodAndWait(
		name: string,
		namespace: string,
		gracePeriodSeconds: number,
	): Promise<void> {
		const key = unitKey(namespace, name);
		const existing = disappearancePromises.get(key);
		if (existing) return existing;
		const operation = (async () => {
			const deadline = Date.now() + podDisappearanceTimeoutMs;
			const timeoutError = new Error(
				`Kubernetes worker Pod ${namespace}/${name} did not disappear within ${podDisappearanceTimeoutMs}ms; replacement was not started`,
			);
			const signal = AbortSignal.timeout(podDisappearanceTimeoutMs);
			try {
				await client.deletePod(name, namespace, { gracePeriodSeconds, signal });
				while (true) {
					signal.throwIfAborted();
					if (Date.now() >= deadline) throw timeoutError;
					const pod = await client.getPod(name, namespace, { signal });
					signal.throwIfAborted();
					if (Date.now() >= deadline) throw timeoutError;
					if (!pod) return;
					await delay(Math.min(podDisappearancePollIntervalMs, Math.max(0, deadline - Date.now())));
				}
			} catch (error) {
				if (signal.aborted) throw timeoutError;
				throw error;
			}
		})().finally(() => disappearancePromises.delete(key));
		disappearancePromises.set(key, operation);
		return operation;
	}

	function watchPod(
		unitId: string,
		namespace: string,
		sensitiveValues: readonly string[] = [],
	): void {
		const key = unitKey(namespace, unitId);
		if (unsubscribers.has(key)) return;
		const unsubscribe = client.onPodExit(
			unitId,
			namespace,
			(info) => {
				unitSensitiveValues.delete(key);
				exitNotifier.fireExit(key, info);
				unsubscribers.get(key)?.();
				unsubscribers.delete(key);
			},
			{ sensitiveValues },
		);
		unsubscribers.set(key, unsubscribe);
	}

	const runner: WorkerRunner<IsolatedStartWorkerInput> = {
		async start(input: IsolatedStartWorkerInput, observer): Promise<WorkerUnit> {
			observer?.report("preparing_runtime");
			if (input.docker && !options.docker) {
				const message =
					"Kubernetes Docker runtime is unavailable; configure kubernetes.docker completely";
				throw new WorkerStartDiagnosticError(message, new Error(message), {
					phase: "storage_configuration",
					exceptionClass: "Error",
					providerReason: "docker_runtime_unavailable",
					retryable: false,
				});
			}
			const sensitiveValues = Object.values(input.env);
			const processNamespace = input.volume.namespace ?? namespaceForProcess(input.instanceId);
			const manifest = buildKubernetesWorkerPodManifest(input, {
				namespace: processNamespace,
				...(options.pod ?? {}),
				...(input.docker && options.docker ? { docker: options.docker } : {}),
				...serverCaConfig,
			});
			observer?.report("allocating_runtime");
			try {
				startupReceipt(observer, "pod_requested", {
					image: input.image.reference,
					...input.resources,
				});
				await client.createPod(manifest);
				startupReceipt(observer, "pod_acknowledged");
				samplers.get(input.instanceId)?.attachPod({
					name: manifest.metadata.name,
					workerId: input.workerId,
					instanceId: input.instanceId,
				});
			} catch (error) {
				samplers.get(input.instanceId)?.stop();
				samplers.delete(input.instanceId);
				const classified = classifyKubernetesApiError(error, "pod_creation", sensitiveValues);
				throw new WorkerStartDiagnosticError(classified.publicDiagnostic, error, {
					phase: classified.phase,
					exceptionClass: classified.exceptionClass,
					providerReason: classified.providerReason,
					retryable: classified.retryable,
				});
			}
			observer?.report("starting_runtime");
			const ref: WorkerUnitRef = {
				instanceId: input.instanceId,
				workerId: input.workerId,
				unitId: manifest.metadata.name,
				namespace: manifest.metadata.namespace,
			};
			const resolvedNamespace = ref.namespace ?? processNamespace;
			unitSensitiveValues.set(unitKey(resolvedNamespace, ref.unitId), sensitiveValues);
			watchPod(ref.unitId, resolvedNamespace, sensitiveValues);
			return exitNotifier.wrapUnit(ref, unitKey(resolvedNamespace, ref.unitId), {
				replacementHandoff: "stop-before-replacement",
			});
		},
		async stop(ref: WorkerUnitRef, opts: StopWorkerOptions): Promise<void> {
			samplers.get(ref.instanceId)?.stop();
			samplers.delete(ref.instanceId);
			const namespace = ref.namespace ?? namespaceForProcess(ref.instanceId);
			try {
				await deletePodAndWait(ref.unitId, namespace, Math.max(0, Math.ceil(opts.graceMs / 1000)));
			} finally {
				unitSensitiveValues.delete(unitKey(namespace, ref.unitId));
			}
		},
		async inspectFailure(ref, inspectOptions) {
			const namespace = ref.namespace ?? namespaceForProcess(ref.instanceId);
			const pvcName = kubernetesProcessPvcName(ref.instanceId, options.volume.namePrefix);
			const signal = inspectOptions?.signal;
			const sensitiveValues = [
				...(unitSensitiveValues.get(unitKey(namespace, ref.unitId)) ?? []),
				...(inspectOptions?.sensitiveValues ?? []),
			];
			const [podResult, podEventsResult, pvcResult, pvcEventsResult] = await Promise.allSettled([
				client.getPodDiagnostics(ref.unitId, namespace, { signal }),
				client.listPodEvents(ref.unitId, namespace, { signal }),
				client.getPersistentVolumeClaim(pvcName, namespace, { signal }),
				client.listPvcEvents(pvcName, namespace, { signal }),
			]);
			return extractKubernetesFailureSnapshot({
				pod: podResult.status === "fulfilled" ? podResult.value : null,
				podEvents: podEventsResult.status === "fulfilled" ? podEventsResult.value : [],
				pvcPhase: pvcResult.status === "fulfilled" ? pvcResult.value?.phase : undefined,
				pvcEvents: pvcEventsResult.status === "fulfilled" ? pvcEventsResult.value : [],
				sensitiveValues,
			});
		},
		async list(): Promise<WorkerUnitDescriptor[]> {
			const namespaces = await client.listNamespaces(managedProcessNamespaceLabelSelector());
			const descriptors: WorkerUnitDescriptor[] = [];
			for (const namespace of namespaces) {
				if (!namespace.name.startsWith(options.processNamespacePrefix)) continue;
				const pods = await client.listPods(namespace.name, managedWorkerLabelSelector());
				for (const pod of pods) {
					const identity = parseWorkerUnitIdentity(pod.labels);
					if (!identity) continue;
					descriptors.push({
						instanceId: identity.instanceId,
						workerId: identity.workerId,
						unitId: pod.name,
						namespace: pod.namespace,
						observedState:
							pod.phase === "Failed" || pod.phase === "Succeeded"
								? "terminal"
								: pod.phase === "Pending"
									? "pending"
									: pod.phase === "Running"
										? "running"
										: "unknown",
					});
				}
			}
			return descriptors;
		},
		async adopt(descriptor: WorkerUnitDescriptor, observer): Promise<WorkerUnit> {
			const podNamespace = descriptor.namespace ?? namespaceForProcess(descriptor.instanceId);
			const pod = await client.getPod(descriptor.unitId, podNamespace);
			const identity = pod ? parseWorkerUnitIdentity(pod.labels) : null;
			if (
				!identity ||
				identity.instanceId !== descriptor.instanceId ||
				identity.workerId !== descriptor.workerId
			) {
				throw new Error(`Cannot adopt worker pod ${descriptor.unitId}: labels changed`);
			}
			if (!pod || pod.phase === "Failed" || pod.phase === "Succeeded") {
				throw new Error(`Cannot adopt worker pod ${descriptor.unitId}: not running`);
			}
			const ref: WorkerUnitRef = {
				instanceId: descriptor.instanceId,
				workerId: descriptor.workerId,
				unitId: descriptor.unitId,
				namespace: podNamespace,
			};
			if (observer?.observe && pod.pvcName) {
				samplers.get(descriptor.instanceId)?.stop();
				const sampler = sampleKubernetesStartup(client, observer, podNamespace, pod.pvcName);
				sampler.attachPod({ name: ref.unitId, workerId: ref.workerId, instanceId: ref.instanceId });
				samplers.set(descriptor.instanceId, sampler);
			}
			watchPod(ref.unitId, podNamespace);
			return exitNotifier.wrapUnit(ref, unitKey(podNamespace, ref.unitId), {
				replacementHandoff: "stop-before-replacement",
			});
		},
	};

	const exporter = createHelperProcessStateExporter({
		volume,
		helperRelays,
		async launch(input) {
			const namespace = input.volume.namespace ?? namespaceForProcess(input.instanceId);
			const podName = kubernetesExportHelperPodName(input.instanceId, input.exportId);
			const manifest = buildKubernetesExportHelperPodManifest(
				{
					instanceId: input.instanceId,
					exportId: input.exportId,
					image: exporterImage,
					command: ["node", SESSION_TRANSFER_HELPER_ENTRY_PATH],
					env: exportHelperEnvironment({
						serverUrl: exporterServerUrl,
						exportId: input.exportId,
						credential: input.credential,
					}),
					volume: { ...input.volume, mountPath: SESSION_TRANSFER_HELPER_MOUNT_PATH },
				},
				{
					namespace,
					...(options.pod ?? {}),
					imagePullPolicy: options.exporterImagePullPolicy,
					...serverCaConfig,
				},
			);
			await client.createPod(manifest);
			const exit = new Promise<{ exitCode: number | null; reason?: string }>((resolve) => {
				client.onPodExit(podName, namespace, (info) =>
					resolve({ exitCode: info.exitCode, reason: info.reason }),
				);
			});
			return {
				wait: () => exit,
				remove: () => client.deletePod(podName, namespace, { gracePeriodSeconds: 0 }),
			};
		},
		async reconcileHelpers() {
			const namespaces = await client.listNamespaces(managedProcessNamespaceLabelSelector());
			for (const namespace of namespaces) {
				const helpers = await client.listPods(namespace.name, managedExportHelperLabelSelector());
				await Promise.all(
					helpers.map((helper) =>
						client.deletePod(helper.name, helper.namespace, { gracePeriodSeconds: 0 }),
					),
				);
			}
		},
	});

	const preparationPullSecrets = (options.pod?.imagePullSecrets ?? []).map(
		(name) =>
			options.imagePullSecretCopies?.find((copy) => copy.targetName === name)?.sourceName ?? name,
	);
	let volumePool: ReturnType<typeof createKubernetesVolumePool> | undefined;
	if (options.preProvision) {
		if (!options.volume.storageClassName || !options.serverNamespace) {
			throw new Error("Volume pre-provisioning requires an API, namespace and StorageClass");
		}
		volumePool = createKubernetesVolumePool({
			api: client,
			namespace: options.serverNamespace,
			storageClassName: options.volume.storageClassName,
			size: options.volume.size,
			accessModes: options.volume.accessModes,
			...options.preProvision,
			image: exporterImage,
			imagePullPolicy: options.exporterImagePullPolicy,
			imagePullSecrets: preparationPullSecrets,
			nodeSelector: options.pod?.nodeSelector,
			tolerations: options.pod?.tolerations,
		});
	}
	let imagePreload: ReturnType<typeof createKubernetesImagePreload> | undefined;
	if (options.imagePreload) {
		if (!options.serverNamespace)
			throw new Error("Image preloading requires an API and server namespace");
		imagePreload = createKubernetesImagePreload({
			api: client,
			namespace: options.serverNamespace,
			...options.imagePreload,
			imagePullSecrets: preparationPullSecrets,
			nodeSelector: options.pod?.nodeSelector,
			additionalNodeSelectors: options.docker
				? [{ ...options.pod?.nodeSelector, ...options.docker.nodeSelector }]
				: undefined,
			tolerations: options.pod?.tolerations,
		});
	}
	const controllers = [volumePool, imagePreload].filter((value) => value !== undefined);
	const preparation = controllers.length ? createKubernetesPreparation(controllers) : undefined;
	return { runner, volume, exporter, preparation };
}
