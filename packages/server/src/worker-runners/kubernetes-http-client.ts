import { readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { text as readText } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";
import { URL } from "node:url";
import {
	type KubernetesApiClient,
	KubernetesApiError,
	type KubernetesApiRequestOptions,
	type KubernetesContainerStatus,
	type KubernetesNamespaceSummary,
	type KubernetesObjectMetadata,
	type KubernetesPodSummary,
	type KubernetesResource,
} from "./kubernetes-api-client.js";
import {
	boundedKubernetesDiagnostic,
	type KubernetesConfigMapManifest,
	type KubernetesDockerConfigJsonSecretManifest,
	type KubernetesPersistentVolumeClaimManifest,
	type KubernetesPodContainerStatusSnapshot,
	type KubernetesPodDiagnosticsSnapshot,
	type KubernetesPodEventSummary,
	type KubernetesPodManifest,
	type KubernetesProcessNamespaceManifest,
	mapKubernetesPodExit,
} from "./kubernetes-manifests.js";
import type { WorkerExitInfo } from "./types.js";

const IN_CLUSTER_TOKEN_PATH = "/var/run/secrets/kubernetes.io/serviceaccount/token";
const IN_CLUSTER_CA_PATH = "/var/run/secrets/kubernetes.io/serviceaccount/ca.crt";
const DEFAULT_IN_CLUSTER_API = "https://kubernetes.default.svc";
const TRANSIENT_PLAIN_BAD_REQUEST_MAX_ATTEMPTS = 3;
const TRANSIENT_PLAIN_BAD_REQUEST_BACKOFF_MS = 25;
const PREPARATION_REQUEST_TIMEOUT_MS = 10_000;

function resourcePath(namespace: string, resource: string, name?: string): string {
	const suffix = name === undefined ? "" : `/${encodeURIComponent(name)}`;
	if (resource === "storageclasses") return `/apis/storage.k8s.io/v1/storageclasses${suffix}`;
	return `/api/v1/${namespace ? `namespaces/${encodeURIComponent(namespace)}/` : ""}${resource}${suffix}`;
}

function parseApiError(
	text: string,
	sensitiveValues: readonly string[] = [],
): { apiReason: string | null; summary: string } {
	let summary = text.trim();
	let apiReason: string | null = null;
	try {
		const parsed = JSON.parse(summary) as { reason?: unknown; message?: unknown };
		if (typeof parsed.reason === "string" && parsed.reason.trim() !== "") {
			apiReason = parsed.reason.trim();
		}
		summary = [parsed.reason, parsed.message]
			.filter((value): value is string => typeof value === "string" && value.trim() !== "")
			.join(": ");
	} catch {
		// Plain-text API errors are already summaries.
	}
	return {
		apiReason,
		summary: summary ? boundedKubernetesDiagnostic(summary, sensitiveValues) : "no diagnostic",
	};
}

function allowlistContainerStatus(
	status: KubernetesContainerStatus,
): KubernetesPodContainerStatusSnapshot {
	const result: KubernetesPodContainerStatusSnapshot = {};
	if (status.name) result.name = status.name;
	if (status.state) {
		result.state = {};
		if (status.state.running) {
			result.state.running = {
				...(status.state.running.startedAt ? { startedAt: status.state.running.startedAt } : {}),
			};
		}
		if (status.state.waiting) {
			result.state.waiting = {
				...(status.state.waiting.reason ? { reason: status.state.waiting.reason } : {}),
				...(status.state.waiting.message ? { message: status.state.waiting.message } : {}),
			};
		}
		if (status.state.terminated) {
			result.state.terminated = {
				...(status.state.terminated.exitCode !== undefined
					? { exitCode: status.state.terminated.exitCode }
					: {}),
				...(status.state.terminated.reason ? { reason: status.state.terminated.reason } : {}),
				...(status.state.terminated.signal !== undefined
					? { signal: status.state.terminated.signal }
					: {}),
				...(status.state.terminated.message ? { message: status.state.terminated.message } : {}),
			};
		}
	}
	if (status.lastState?.terminated) {
		result.lastState = {
			terminated: {
				...(status.lastState.terminated.exitCode !== undefined
					? { exitCode: status.lastState.terminated.exitCode }
					: {}),
				...(status.lastState.terminated.reason
					? { reason: status.lastState.terminated.reason }
					: {}),
				...(status.lastState.terminated.signal !== undefined
					? { signal: status.lastState.terminated.signal }
					: {}),
				...(status.lastState.terminated.message
					? { message: status.lastState.terminated.message }
					: {}),
			},
		};
	}
	return result;
}

function podDiagnosticsSnapshot(
	item: KubernetesApiObject | null,
): KubernetesPodDiagnosticsSnapshot | null {
	const status = item?.status;
	if (!status) return null;
	return {
		...(status.phase ? { phase: status.phase } : {}),
		...(status.reason ? { reason: status.reason } : {}),
		...(Array.isArray(status.conditions)
			? {
					conditions: status.conditions.map((condition) => ({
						...(condition.type ? { type: condition.type } : {}),
						...(condition.status ? { status: condition.status } : {}),
						...(condition.reason ? { reason: condition.reason } : {}),
						...(condition.message ? { message: condition.message } : {}),
						...(condition.lastTransitionTime
							? { lastTransitionTime: condition.lastTransitionTime }
							: {}),
					})),
				}
			: {}),
		...(Array.isArray(status.initContainerStatuses)
			? { initContainerStatuses: status.initContainerStatuses.map(allowlistContainerStatus) }
			: {}),
		...(Array.isArray(status.containerStatuses)
			? { containerStatuses: status.containerStatuses.map(allowlistContainerStatus) }
			: {}),
	};
}

function boundedSignal(signal: AbortSignal): AbortSignal {
	return AbortSignal.any([signal, AbortSignal.timeout(PREPARATION_REQUEST_TIMEOUT_MS)]);
}

interface KubernetesListResponse<T> {
	metadata?: { continue?: string };
	items?: T[];
}

interface KubernetesApiObject extends Partial<KubernetesResource> {
	series?: KubernetesPodEventSummary["series"];
	involvedObject?: { uid?: string; fieldPath?: string };
	firstTimestamp?: string;
	eventTime?: string;
	type?: string;
	reason?: string;
	message?: string;
	count?: number;
	lastTimestamp?: string;
	data?: Record<string, string>;
}

/** @internal */
export interface KubernetesHttpApiClientOptions {
	apiServerUrl?: string;
	bearerToken?: string;
	caFile?: string;
	pollIntervalMs?: number;
}

/** @internal */
export function createInClusterKubernetesApiClient(
	options: KubernetesHttpApiClientOptions = {},
): KubernetesApiClient {
	const token = options.bearerToken ?? readFileSync(IN_CLUSTER_TOKEN_PATH, "utf8").trim();
	const ca = readFileSync(options.caFile ?? IN_CLUSTER_CA_PATH);
	return createKubernetesHttpApiClient({
		apiServerUrl: options.apiServerUrl ?? DEFAULT_IN_CLUSTER_API,
		bearerToken: token,
		ca,
		pollIntervalMs: options.pollIntervalMs,
	});
}

/** @internal */
export function createKubernetesHttpApiClient(options: {
	/** @internal */
	apiServerUrl: string;
	/** @internal */
	bearerToken?: string;
	/** @internal */
	ca?: Buffer;
	/** @internal */
	pollIntervalMs?: number;
}): KubernetesApiClient {
	const baseUrl = new URL(options.apiServerUrl);
	const pollIntervalMs = options.pollIntervalMs ?? 2_000;

	async function request<T>(input: {
		method: string;
		path: string;
		body?: unknown;
		contentType?: string;
		ok?: readonly number[];
		signal?: AbortSignal;
	}): Promise<{ status: number; body: T | null; text: string }> {
		const url = new URL(input.path, baseUrl);
		const serialized = input.body === undefined ? undefined : JSON.stringify(input.body);
		const headers: Record<string, string> = {
			Accept: "application/json",
			...(serialized !== undefined
				? {
						"Content-Type": input.contentType ?? "application/json",
						"Content-Length": String(Buffer.byteLength(serialized)),
					}
				: {}),
			...(options.bearerToken ? { Authorization: `Bearer ${options.bearerToken}` } : {}),
		};
		const transport = url.protocol === "http:" ? http : https;
		let response: { statusCode: number; text: string };
		for (let attempt = 1; ; attempt += 1) {
			input.signal?.throwIfAborted();
			response = await new Promise<{ statusCode: number; text: string }>((resolve, reject) => {
				const req = transport.request(
					url,
					{
						method: input.method,
						headers,
						signal: input.signal,
						...(url.protocol === "https:" && options.ca ? { ca: options.ca } : {}),
					},
					(res) => {
						readText(res).then(
							(text) => resolve({ statusCode: res.statusCode ?? 0, text }),
							reject,
						);
					},
				);
				req.on("error", reject);
				if (serialized !== undefined) req.write(serialized);
				req.end();
			});
			const retryableMethod = input.method === "GET" || input.method === "DELETE";
			const transientPlainBadRequest =
				response.statusCode === 400 && response.text.trim() === "400 Bad Request";
			if (
				!retryableMethod ||
				!transientPlainBadRequest ||
				attempt >= TRANSIENT_PLAIN_BAD_REQUEST_MAX_ATTEMPTS
			) {
				break;
			}
			await sleep(TRANSIENT_PLAIN_BAD_REQUEST_BACKOFF_MS * attempt, undefined, {
				signal: input.signal,
			});
		}
		const ok = input.ok ?? [200, 201, 202];
		if (!ok.includes(response.statusCode)) {
			const sensitiveValues = options.bearerToken ? [options.bearerToken] : [];
			const parsed = parseApiError(response.text, sensitiveValues);
			throw new KubernetesApiError({
				statusCode: response.statusCode,
				apiReason: parsed.apiReason,
				method: input.method,
				path: input.path,
				message: boundedKubernetesDiagnostic(
					`Kubernetes API ${input.method} ${input.path} failed with HTTP ${response.statusCode}: ${parsed.summary}`,
					sensitiveValues,
				),
			});
		}
		const text = response.text.trim();
		return {
			status: response.statusCode,
			text: response.text,
			body: text.length > 0 ? (JSON.parse(text) as T) : null,
		};
	}

	function readObject(path: string, signal?: AbortSignal) {
		return request<KubernetesApiObject>({ method: "GET", path, ok: [200, 404], signal });
	}

	async function listPaginated<T>(
		path: string,
		params: Record<string, string>,
		signal?: AbortSignal,
	): Promise<T[]> {
		const items: T[] = [];
		let cursor = "";
		do {
			const query = new URLSearchParams({ ...params, limit: "100" });
			if (cursor) query.set("continue", cursor);
			const response = await request<KubernetesListResponse<T>>({
				method: "GET",
				path: `${path}?${query}`,
				signal: signal && boundedSignal(signal),
			});
			if (!Array.isArray(response.body?.items)) throw new Error("Invalid Kubernetes list response");
			items.push(...response.body.items);
			cursor = response.body.metadata?.continue ?? "";
		} while (cursor);
		return items;
	}

	async function exists(path: string): Promise<KubernetesApiObject | null> {
		const result = await readObject(path);
		return result.status === 404 ? null : result.body;
	}

	/** Idempotent create-or-patch for K8s resources. */
	async function upsertResource(input: {
		path: string;
		createPath: string;
		createBody: unknown;
		patchBody: unknown;
	}): Promise<void> {
		const existing = await exists(input.path);
		if (!existing) {
			await request({ method: "POST", path: input.createPath, body: input.createBody });
		} else {
			await request({
				method: "PATCH",
				path: input.path,
				contentType: "application/merge-patch+json",
				body: input.patchBody,
			});
		}
	}

	function labelSelector(labels: Record<string, string>): string {
		return Object.entries(labels)
			.map(([key, value]) => `${key}=${value}`)
			.join(",");
	}

	function namespaceSummary(item: KubernetesApiObject): KubernetesNamespaceSummary | null {
		const name = item.metadata?.name;
		if (!name) return null;
		return { name, labels: { ...(item.metadata?.labels ?? {}) } };
	}

	function podSummary(item: KubernetesApiObject): KubernetesPodSummary | null {
		const name = item.metadata?.name;
		const namespace = item.metadata?.namespace;
		if (!name || !namespace) return null;
		const worker = item.status?.containerStatuses?.find((container) => container.name === "worker");
		return {
			name,
			namespace,
			labels: { ...(item.metadata?.labels ?? {}) },
			uid: item.metadata?.uid,
			createdAt: item.metadata?.creationTimestamp,
			scheduledAt: item.status?.conditions?.find(
				(c) => c.type === "PodScheduled" && c.status === "True",
			)?.lastTransitionTime,
			containerStartedAt: worker?.state?.running?.startedAt ?? worker?.state?.terminated?.startedAt,
			imageId: worker?.imageID,
			node: item.spec?.nodeName,
			pvcName: item.spec?.volumes?.find((v) => v.persistentVolumeClaim)?.persistentVolumeClaim
				?.claimName,
			resources: item.spec?.containers?.find((c) => c.name === "worker")?.resources?.limits,
			phase: item.status?.phase,
		};
	}

	async function listEventsForObject(
		kind: "Pod" | "PersistentVolumeClaim",
		name: string,
		namespace: string,
		options?: KubernetesApiRequestOptions,
	): Promise<KubernetesPodEventSummary[]> {
		const items = await listPaginated<KubernetesApiObject>(
			resourcePath(namespace, "events"),
			{ fieldSelector: `involvedObject.kind=${kind},involvedObject.name=${name}` },
			options?.signal,
		);
		return items.map((event) => ({
			type: event.type,
			reason: event.reason,
			message: event.message,
			count: event.count,
			series: event.series,
			lastTimestamp: event.lastTimestamp,
			firstTimestamp: event.firstTimestamp,
			eventTime: event.eventTime,
			objectUid: event.involvedObject?.uid,
			fieldPath: event.involvedObject?.fieldPath,
		}));
	}

	function listPodEvents(
		name: string,
		namespace: string,
		options?: KubernetesApiRequestOptions,
	): Promise<KubernetesPodEventSummary[]> {
		return listEventsForObject("Pod", name, namespace, options);
	}

	function listPvcEvents(
		name: string,
		namespace: string,
		options?: KubernetesApiRequestOptions,
	): Promise<KubernetesPodEventSummary[]> {
		return listEventsForObject("PersistentVolumeClaim", name, namespace, options);
	}

	function podExitInfo(
		item: KubernetesApiObject | null,
		events?: KubernetesPodEventSummary[],
		sensitiveValues: readonly string[] = [],
	): WorkerExitInfo {
		if (!item) {
			return mapKubernetesPodExit({
				reason: "Deleted",
				exitCode: 0,
				signal: null,
				events,
				sensitiveValues,
			});
		}
		const statusWithTermination = item.status?.containerStatuses?.find(
			(s) => s.state?.terminated || s.lastState?.terminated,
		);
		const status =
			statusWithTermination?.state?.terminated ?? statusWithTermination?.lastState?.terminated;
		return mapKubernetesPodExit({
			phase: item.status?.phase,
			reason: status?.reason ?? item.status?.reason,
			exitCode: status?.exitCode,
			signal: status?.signal ? `SIG${status.signal}` : null,
			oomKilled: status?.reason === "OOMKilled",
			terminationMessage: status?.message,
			events,
			sensitiveValues,
			pod: podDiagnosticsSnapshot(item),
		});
	}

	return {
		async getResource(kind, namespace, name, signal) {
			const response = await request<KubernetesApiObject>({
				method: "GET",
				path: resourcePath(namespace, kind, name),
				ok: [200, 404],
				signal: boundedSignal(signal),
			});
			return response.status === 404 ? null : (response.body as never);
		},
		listResources: (kind, namespace, selector, signal) =>
			listPaginated(
				resourcePath(namespace, kind),
				selector ? { labelSelector: selector } : {},
				signal,
			),
		async createResource(kind, namespace, object, signal) {
			await request({
				method: "POST",
				path: resourcePath(namespace, kind),
				body: object,
				ok: [201, 409],
				signal: boundedSignal(signal),
			});
		},
		async deleteResource(
			kind,
			namespace,
			object: { metadata: Pick<KubernetesObjectMetadata, "name" | "uid"> },
			signal,
			gracePeriodSeconds?: number,
		) {
			if (!object.metadata.uid) throw new Error(`${kind} resource identity is missing`);
			await request({
				method: "DELETE",
				path: resourcePath(namespace, kind, object.metadata.name),
				body: {
					apiVersion: "v1",
					kind: "DeleteOptions",
					preconditions: { uid: object.metadata.uid },
					...(gracePeriodSeconds === undefined ? {} : { gracePeriodSeconds }),
				},
				ok: [200, 202, 404],
				signal: boundedSignal(signal),
			});
		},
		async patchPersistentVolume(volume, operations, signal) {
			if (!volume.metadata.uid || !volume.metadata.resourceVersion) {
				throw new Error("PV identity is missing");
			}
			await request({
				method: "PATCH",
				path: resourcePath("", "persistentvolumes", volume.metadata.name),
				contentType: "application/json-patch+json",
				body: [
					{ op: "test", path: "/metadata/uid", value: volume.metadata.uid },
					{ op: "test", path: "/metadata/resourceVersion", value: volume.metadata.resourceVersion },
					...operations,
				],
				signal: boundedSignal(signal),
			});
		},
		async ensureNamespace(manifest: KubernetesProcessNamespaceManifest): Promise<void> {
			const name = manifest.metadata.name;
			await upsertResource({
				path: `/api/v1/namespaces/${encodeURIComponent(name)}`,
				createPath: "/api/v1/namespaces",
				createBody: manifest,
				patchBody: { metadata: { labels: manifest.metadata.labels } },
			});
		},
		async deleteNamespace(name: string): Promise<void> {
			await request({
				method: "DELETE",
				path: `/api/v1/namespaces/${encodeURIComponent(name)}`,
				ok: [200, 202, 404],
			});
		},
		async listNamespaces(labels: Record<string, string>): Promise<KubernetesNamespaceSummary[]> {
			const items = await listPaginated<KubernetesApiObject>("/api/v1/namespaces", {
				labelSelector: labelSelector(labels),
			});
			return items.map(namespaceSummary).filter((item) => item !== null);
		},
		async ensureServiceAccount(name, namespace, labels): Promise<void> {
			await upsertResource({
				path: resourcePath(namespace, "serviceaccounts", name),
				createPath: resourcePath(namespace, "serviceaccounts"),
				createBody: {
					apiVersion: "v1",
					kind: "ServiceAccount",
					metadata: { name, namespace, labels },
					automountServiceAccountToken: false,
				},
				patchBody: { metadata: { labels } },
			});
		},
		async ensureConfigMap(manifest: KubernetesConfigMapManifest): Promise<void> {
			const { name, namespace } = manifest.metadata;
			await upsertResource({
				path: resourcePath(namespace, "configmaps", name),
				createPath: resourcePath(namespace, "configmaps"),
				createBody: manifest,
				patchBody: { metadata: { labels: manifest.metadata.labels }, data: manifest.data },
			});
		},
		async getDockerConfigJsonSecret(name: string, namespace: string): Promise<string> {
			const result = await readObject(resourcePath(namespace, "secrets", name));
			if (result.status === 404) {
				throw new Error(`Kubernetes image-pull Secret ${namespace}/${name} was not found`);
			}
			if (result.body?.type !== "kubernetes.io/dockerconfigjson") {
				throw new Error(
					`Kubernetes image-pull Secret ${namespace}/${name} must have type kubernetes.io/dockerconfigjson`,
				);
			}
			const dockerConfigJson = result.body.data?.[".dockerconfigjson"];
			if (!dockerConfigJson) {
				throw new Error(
					`Kubernetes image-pull Secret ${namespace}/${name} is missing .dockerconfigjson`,
				);
			}
			return dockerConfigJson;
		},
		async ensureDockerConfigJsonSecret(
			manifest: KubernetesDockerConfigJsonSecretManifest,
		): Promise<void> {
			const { namespace, name } = manifest.metadata;
			const created = await request({
				method: "POST",
				path: resourcePath(namespace, "secrets"),
				body: manifest,
				ok: [201, 409],
			});
			if (created.status === 409) {
				await request({
					method: "PATCH",
					path: resourcePath(namespace, "secrets", name),
					contentType: "application/merge-patch+json",
					body: {
						metadata: { labels: manifest.metadata.labels },
						type: manifest.type,
						data: manifest.data,
					},
				});
			}
		},
		async ensurePersistentVolumeClaim(
			manifest: KubernetesPersistentVolumeClaimManifest,
		): Promise<void> {
			const { name, namespace } = manifest.metadata;
			const existing = await exists(resourcePath(namespace, "persistentvolumeclaims", name));
			if (!existing) {
				await request({
					method: "POST",
					path: resourcePath(namespace, "persistentvolumeclaims"),
					body: manifest,
				});
			}
		},
		async createPod(manifest: KubernetesPodManifest): Promise<void> {
			await request({
				method: "POST",
				path: resourcePath(manifest.metadata.namespace, "pods"),
				body: manifest,
			});
		},
		async deletePod(name, namespace, options) {
			await request({
				method: "DELETE",
				path: resourcePath(namespace, "pods", name),
				body: {
					apiVersion: "v1",
					kind: "DeleteOptions",
					gracePeriodSeconds: options.gracePeriodSeconds,
				},
				ok: [200, 202, 404],
				signal: options.signal,
			});
		},
		async getPod(name, namespace, options): Promise<KubernetesPodSummary | null> {
			const result = await readObject(resourcePath(namespace, "pods", name), options?.signal);
			return result.status === 404 ? null : podSummary(result.body ?? {});
		},
		async getPodDiagnostics(
			name,
			namespace,
			options,
		): Promise<KubernetesPodDiagnosticsSnapshot | null> {
			const result = await readObject(resourcePath(namespace, "pods", name), options?.signal);
			return result.status === 404 ? null : podDiagnosticsSnapshot(result.body);
		},
		async getPersistentVolumeClaim(name, namespace, options) {
			const result = await readObject(
				resourcePath(namespace, "persistentvolumeclaims", name),
				options?.signal,
			);
			return result.status === 404
				? null
				: {
						uid: result.body?.metadata?.uid,
						phase: result.body?.status?.phase,
						storageClass: result.body?.spec?.storageClassName,
					};
		},
		listPodEvents,
		listPvcEvents,
		async listPods(
			namespace: string,
			labels: Record<string, string>,
		): Promise<KubernetesPodSummary[]> {
			const items = await listPaginated<KubernetesApiObject>(resourcePath(namespace, "pods"), {
				labelSelector: labelSelector(labels),
			});
			return items.map(podSummary).filter((item) => item !== null);
		},
		onPodExit(
			name: string,
			namespace: string,
			listener: (info: WorkerExitInfo) => void,
			options,
		): () => void {
			let stopped = false;
			const timer = setInterval(async () => {
				if (stopped) return;
				try {
					const result = await readObject(resourcePath(namespace, "pods", name));
					if (
						result.status === 404 ||
						["Failed", "Succeeded"].includes(result.body?.status?.phase ?? "")
					) {
						stopped = true;
						clearInterval(timer);
						let events: KubernetesPodEventSummary[] = [];
						try {
							events = await listPodEvents(name, namespace);
						} catch {
							// Exit status remains useful when event access fails transiently.
						}
						listener(
							podExitInfo(
								result.status === 404 ? null : result.body,
								events,
								options?.sensitiveValues,
							),
						);
					}
				} catch {
					// Transient API failures are handled by the next poll; the supervisor's
					// heartbeat/startup watchdogs remain the authoritative failure boundary.
				}
			}, pollIntervalMs);
			timer.unref?.();
			return () => {
				stopped = true;
				clearInterval(timer);
			};
		},
	};
}
