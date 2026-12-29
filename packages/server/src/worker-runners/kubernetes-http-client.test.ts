import http from "node:http";
import { text } from "node:stream/consumers";
import { afterEach, describe, expect, it } from "vitest";
import { KubernetesApiError } from "./kubernetes-api-client.js";
import { createKubernetesHttpApiClient } from "./kubernetes-http-client.js";
import {
	buildKubernetesProcessPvcManifest,
	type KubernetesPersistentVolumeClaimManifest,
} from "./kubernetes-manifests.js";
import { createKubernetesWorkerRunner } from "./kubernetes-worker-runner.js";

const servers: http.Server[] = [];

afterEach(async () => {
	await Promise.all(
		servers.splice(0).map(
			(server) =>
				new Promise<void>((resolve, reject) => {
					server.closeAllConnections();
					server.close((error) => (error ? reject(error) : resolve()));
				}),
		),
	);
});

async function listen(handler: http.RequestListener): Promise<string> {
	const server = http.createServer(handler);
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Expected TCP test server");
	return `http://127.0.0.1:${address.port}`;
}

describe("Kubernetes HTTP API client", () => {
	it("preserves modern event recurrence data from the Kubernetes API", async () => {
		const apiServerUrl = await listen((_request, response) => {
			response.writeHead(200, { "Content-Type": "application/json" });
			response.end(
				JSON.stringify({
					items: [
						{
							type: "Warning",
							reason: "FailedMount",
							eventTime: "2026-10-11T09:21:00Z",
							series: { count: 8, lastObservedTime: "2026-10-11T09:22:10Z" },
						},
					],
				}),
			);
		});
		const client = createKubernetesHttpApiClient({ apiServerUrl });
		expect(await client.listPodEvents("worker", "process")).toEqual([
			expect.objectContaining({ series: { count: 8, lastObservedTime: "2026-10-11T09:22:10Z" } }),
		]);
	});

	it("creates the requested PVC once and never resizes or recreates it on later ensures", async () => {
		const methods: string[] = [];
		let retained: KubernetesPersistentVolumeClaimManifest | null = null;
		const apiServerUrl = await listen(async (request, response) => {
			methods.push(request.method ?? "");
			if (request.method === "GET") {
				response.writeHead(retained ? 200 : 404, { "Content-Type": "application/json" });
				response.end(JSON.stringify(retained ?? {}));
				return;
			}
			if (request.method !== "POST") {
				response.writeHead(405);
				response.end();
				return;
			}
			const body = await text(request);
			retained = JSON.parse(body);
			response.writeHead(201, { "Content-Type": "application/json" });
			response.end(body);
		});
		const manifest = (size: string) =>
			buildKubernetesProcessPvcManifest({
				instanceId: "process",
				namespace: "process-namespace",
				volume: { size, accessModes: ["ReadWriteOnce"], mountPath: "/state" },
			});
		await createKubernetesHttpApiClient({ apiServerUrl }).ensurePersistentVolumeClaim(
			manifest("50Gi"),
		);
		// New clients have no allocation cache; the retained Kubernetes claim is authoritative.
		for (const size of ["128Mi", "100Gi"]) {
			await createKubernetesHttpApiClient({ apiServerUrl }).ensurePersistentVolumeClaim(
				manifest(size),
			);
		}
		expect(retained).toEqual(manifest("50Gi"));
		expect(methods).toEqual(["GET", "POST", "GET", "GET"]);
	});

	it.each([
		"DELETE",
		"GET",
	])("bounds Pod disappearance and closes a stalled %s request before retry", async (stalledMethod) => {
		const requestMethods: string[] = [];
		let allowReplies = false;
		const stalledConnectionClosed = Promise.withResolvers<void>();
		const apiServerUrl = await listen((request, response) => {
			requestMethods.push(request.method ?? "");
			if (!allowReplies && request.method === stalledMethod) {
				response.once("close", () => stalledConnectionClosed.resolve());
				if (stalledMethod === "GET") {
					response.writeHead(200, { "Content-Type": "application/json" });
					response.write('{"metadata":');
				}
				return;
			}
			response.writeHead(request.method === "GET" ? 404 : 200, {
				"Content-Type": "application/json",
			});
			response.end("{}");
		});
		const { runner } = createKubernetesWorkerRunner({
			client: createKubernetesHttpApiClient({ apiServerUrl }),
			processNamespacePrefix: "leitwerk-test-",
			volume: { size: "5Gi", accessModes: ["ReadWriteOnce"], mountPath: "/state" },
			podDisappearanceTimeoutMs: 200,
			serverUrl: "http://leitwerk-server:8080",
			exporterImage: "ghcr.io/example/worker@sha256:abc",
			helperRelays: {
				create() {
					throw new Error("unexpected export helper relay");
				},
			},
		});
		const unit = {
			instanceId: "process",
			workerId: "worker",
			unitId: "worker-pod",
			namespace: "process-namespace",
		};
		const startedAt = Date.now();

		await expect(runner.stop(unit, { graceMs: 0 })).rejects.toThrow(
			"did not disappear within 200ms; replacement was not started",
		);
		expect(Date.now() - startedAt).toBeLessThan(2_000);
		await stalledConnectionClosed.promise;
		expect(requestMethods).toEqual(stalledMethod === "DELETE" ? ["DELETE"] : ["DELETE", "GET"]);

		allowReplies = true;
		await runner.stop(unit, { graceMs: 0 });
		expect(requestMethods.slice(-2)).toEqual(["DELETE", "GET"]);
	});

	it("sends the complete framed DeleteOptions body", async () => {
		let requestBody = "";
		let contentLength: string | undefined;
		const apiServerUrl = await listen(async (request, response) => {
			contentLength = request.headers["content-length"];
			requestBody = await text(request);
			response.writeHead(200, { "Content-Type": "application/json" });
			response.end("{}");
		});
		const client = createKubernetesHttpApiClient({ apiServerUrl });

		await client.deletePod("worker-pod", "process-namespace", { gracePeriodSeconds: 2 });

		expect(JSON.parse(requestBody)).toEqual({
			apiVersion: "v1",
			kind: "DeleteOptions",
			gracePeriodSeconds: 2,
		});
		expect(contentLength).toBe(String(Buffer.byteLength(requestBody)));
	});

	it("retries one plain bad-request response for an idempotent GET", async () => {
		const requests: Array<{ method: string; url: string }> = [];
		let namespaceReads = 0;
		const apiServerUrl = await listen((request, response) => {
			requests.push({ method: request.method ?? "", url: request.url ?? "" });
			if (request.method === "GET") {
				namespaceReads += 1;
				if (namespaceReads === 1) {
					response.writeHead(400, { "Content-Type": "text/plain" });
					response.end("400 Bad Request");
					return;
				}
				response.writeHead(404, { "Content-Type": "application/json" });
				response.end('{"kind":"Status","reason":"NotFound"}');
				return;
			}
			response.writeHead(201, { "Content-Type": "application/json" });
			response.end("{}");
		});
		const client = createKubernetesHttpApiClient({ apiServerUrl });

		await client.ensureNamespace({
			apiVersion: "v1",
			kind: "Namespace",
			metadata: { name: "leitwerk-process-test", labels: { managed: "true" } },
		});

		expect(requests).toEqual([
			{ method: "GET", url: "/api/v1/namespaces/leitwerk-process-test" },
			{ method: "GET", url: "/api/v1/namespaces/leitwerk-process-test" },
			{ method: "POST", url: "/api/v1/namespaces" },
		]);
	});

	it("retries a plain bad-request response when deleting a pod", async () => {
		let requests = 0;
		const apiServerUrl = await listen((_request, response) => {
			requests += 1;
			if (requests === 1) {
				response.writeHead(400, { "Content-Type": "text/plain" });
				response.end("400 Bad Request");
				return;
			}
			response.writeHead(200, { "Content-Type": "application/json" });
			response.end("{}");
		});
		const client = createKubernetesHttpApiClient({ apiServerUrl });

		await client.deletePod("worker-pod", "process-namespace", { gracePeriodSeconds: 0 });

		expect(requests).toBe(2);
	});

	it("bounds structured admission diagnostics without echoing response objects", async () => {
		const apiServerUrl = await listen((_request, response) => {
			response.writeHead(422, { "Content-Type": "application/json" });
			response.end(
				JSON.stringify({
					kind: "Status",
					reason: "Invalid",
					message: "x".repeat(10_000),
					object: { env: [{ name: "TOKEN", value: "secret" }] },
				}),
			);
		});
		const client = createKubernetesHttpApiClient({ apiServerUrl });

		const error = await client
			.createPod({ metadata: { namespace: "process-namespace" } } as never)
			.then(() => "")
			.catch((cause: Error) => cause.message);

		expect(error.length).toBeLessThan(2_200);
		expect(error).toContain("Invalid");
		expect(error).not.toContain("secret");
	});

	it("redacts bearer tokens from Kubernetes API errors", async () => {
		const bearerToken = "k8s-super-secret-bearer-token";
		const apiServerUrl = await listen((_request, response) => {
			response.writeHead(401, { "Content-Type": "application/json" });
			response.end(
				JSON.stringify({
					kind: "Status",
					reason: "Unauthorized",
					message: `Rejected token ${bearerToken} in Authorization: Bearer ${bearerToken}`,
				}),
			);
		});
		const client = createKubernetesHttpApiClient({ apiServerUrl, bearerToken });

		const error = await client
			.createPod({ metadata: { namespace: "process-namespace" } } as never)
			.then(() => null)
			.catch((cause: unknown) => cause);

		expect(error).toBeInstanceOf(KubernetesApiError);
		expect((error as Error).message).not.toContain(bearerToken);
		expect((error as Error).message).toContain("<redacted>");
	});

	it("surfaces bounded redacted Pod exit diagnostics", async () => {
		const workerToken = "worker-connect-token-value";
		const apiServerUrl = await listen((request, response) => {
			response.writeHead(200, { "Content-Type": "application/json" });
			if (request.url?.includes("/events?")) {
				response.end(
					JSON.stringify({
						items: [
							{
								type: "Warning",
								reason: "FailedScheduling",
								message: `rejected manifest containing ${workerToken}`,
							},
						],
					}),
				);
				return;
			}
			response.end(
				JSON.stringify({
					status: {
						phase: "Failed",
						containerStatuses: [
							{
								state: {
									terminated: {
										exitCode: 1,
										reason: "Error",
										message: `dockerd failed for ${workerToken}: ${"x".repeat(100)}`,
									},
								},
							},
						],
					},
				}),
			);
		});
		const client = createKubernetesHttpApiClient({ apiServerUrl, pollIntervalMs: 1 });
		const exit = new Promise((resolve) =>
			client.onPodExit("worker", "process", resolve, { sensitiveValues: [workerToken] }),
		);

		const info = (await exit) as { exitCode: number; reason: string };
		expect(info.exitCode).toBe(1);
		expect(info.reason).toContain("Runtime startup: dockerd failed");
		expect(info.reason).toContain("Kubernetes events: Warning FailedScheduling");
		expect(info.reason).toContain("<redacted>");
		expect(info.reason).not.toContain(workerToken);
		expect(info.reason.length).toBeLessThanOrEqual(2_048);
	});

	it("does not retry structured Kubernetes bad requests when deleting a pod", async () => {
		let requests = 0;
		const apiServerUrl = await listen((_request, response) => {
			requests += 1;
			response.writeHead(400, { "Content-Type": "application/json" });
			response.end('{"kind":"Status","reason":"BadRequest"}');
		});
		const client = createKubernetesHttpApiClient({ apiServerUrl });

		await expect(
			client.deletePod("worker-pod", "process-namespace", { gracePeriodSeconds: 0 }),
		).rejects.toThrow("failed with HTTP 400");
		expect(requests).toBe(1);
	});

	it("throws typed KubernetesApiError with statusCode and apiReason", async () => {
		const apiServerUrl = await listen((_request, response) => {
			response.writeHead(403, { "Content-Type": "application/json" });
			response.end(JSON.stringify({ kind: "Status", reason: "Forbidden", message: "denied" }));
		});
		const client = createKubernetesHttpApiClient({ apiServerUrl });
		const error = await client
			.createPod({ metadata: { namespace: "ns" } } as never)
			.catch((cause: unknown) => cause);
		expect(error).toBeInstanceOf(KubernetesApiError);
		expect(error).toMatchObject({
			statusCode: 403,
			apiReason: "Forbidden",
			method: "POST",
			path: "/api/v1/namespaces/ns/pods",
		});
	});

	it("allowlists Pod diagnostics and excludes spec env, envFrom, and Secret data", async () => {
		const apiServerUrl = await listen((request, response) => {
			response.writeHead(200, { "Content-Type": "application/json" });
			if (request.url?.includes("/events?")) {
				expect(request.url).toContain("PersistentVolumeClaim");
				response.end(
					JSON.stringify({
						items: [
							{
								type: "Warning",
								reason: "ProvisioningFailed",
								message: "no storage",
								count: 2,
							},
						],
					}),
				);
				return;
			}
			response.end(
				JSON.stringify({
					spec: {
						containers: [
							{
								name: "worker",
								env: [{ name: "SECRET_TOKEN", value: "must-never-appear" }],
								envFrom: [{ secretRef: { name: "creds" } }],
							},
						],
					},
					status: {
						phase: "Pending",
						conditions: [
							{ type: "PodScheduled", status: "False", reason: "Unschedulable", message: "full" },
						],
						initContainerStatuses: [
							{
								name: "init",
								state: { waiting: { reason: "PodInitializing" } },
							},
						],
						containerStatuses: [
							{
								name: "worker",
								state: {
									waiting: { reason: "ImagePullBackOff", message: "Back-off pulling image" },
								},
							},
						],
					},
				}),
			);
		});
		const client = createKubernetesHttpApiClient({ apiServerUrl });
		const diagnostics = await client.getPodDiagnostics("worker", "process");
		expect(JSON.stringify(diagnostics)).not.toContain("must-never-appear");
		expect(JSON.stringify(diagnostics)).not.toContain("envFrom");
		expect(diagnostics).toMatchObject({
			phase: "Pending",
			conditions: [
				{ type: "PodScheduled", status: "False", reason: "Unschedulable", message: "full" },
			],
			initContainerStatuses: [{ name: "init", state: { waiting: { reason: "PodInitializing" } } }],
			containerStatuses: [
				{
					name: "worker",
					state: { waiting: { reason: "ImagePullBackOff", message: "Back-off pulling image" } },
				},
			],
		});
		const pvcEvents = await client.listPvcEvents("my-pvc", "process");
		expect(pvcEvents).toEqual([
			expect.objectContaining({
				type: "Warning",
				reason: "ProvisioningFailed",
				message: "no storage",
				count: 2,
			}),
		]);
	});
});

describe("Kubernetes resource operations", () => {
	const signal = new AbortController().signal;

	it("treats a 404 Status body as absence across preparation resources", async () => {
		const apiServerUrl = await listen((_request, response) => {
			response.writeHead(404, { "Content-Type": "application/json" });
			response.end('{"kind":"Status"}');
		});
		const client = createKubernetesHttpApiClient({ apiServerUrl });

		expect(await client.getResource("pods", "server", "preparation", signal)).toBeNull();
		expect(await client.getResource("storageclasses", "", "missing", signal)).toBeNull();
	});

	it("rejects incomplete inventories before reporting resources as absent", async () => {
		const apiServerUrl = await listen((_request, response) => response.end('{"items":null}'));
		const client = createKubernetesHttpApiClient({ apiServerUrl });
		await expect(client.listResources("pods", "server", "", signal)).rejects.toThrow("list");
	});

	it("paginates labelled resources and nodes while retaining selectors and continue cursors", async () => {
		const paths: string[] = [];
		const responses: Array<Record<string, unknown>> = [
			{ items: [{ metadata: { name: "a" } }], metadata: { continue: "next/token" } },
			{ items: [{ metadata: { name: "b" } }] },
			{ items: [{ metadata: { name: "node-1" } }], metadata: { continue: "nodes/2" } },
			{ items: [{ metadata: { name: "node-2" } }] },
			{ items: [{ metadata: { name: "pod-1" } }] },
		];
		const apiServerUrl = await listen((request, response) => {
			paths.push(request.url ?? "");
			response.writeHead(200, { "Content-Type": "application/json" });
			response.end(JSON.stringify(responses.shift()));
		});
		const client = createKubernetesHttpApiClient({ apiServerUrl });

		const pvs = await client.listResources("persistentvolumes", "", "pool=one", signal);
		expect(pvs.map((value) => value.metadata.name)).toEqual(["a", "b"]);
		expect(paths[1]).toContain("labelSelector=pool%3Done");
		expect(paths[1]).toContain("continue=next%2Ftoken");

		const nodes = await client.listResources("nodes", "", "", signal);
		expect(nodes.map((value) => value.metadata.name)).toEqual(["node-1", "node-2"]);
		expect(paths[3]).toContain("continue=nodes%2F2");

		await client.listResources("pods", "server", "pool=one", signal);
		expect(paths[4]).toContain("/api/v1/namespaces/server/pods");
		expect(paths[4]).toContain("labelSelector=pool%3Done");
	});

	it("uses compare-and-swap patches, UID-preconditioned deletions, and propagates abort", async () => {
		const calls: Array<{ method?: string; contentType?: string; body: unknown }> = [];
		const apiServerUrl = await listen(async (request, response) => {
			const chunks: Buffer[] = [];
			for await (const chunk of request) chunks.push(chunk as Buffer);
			calls.push({
				method: request.method,
				contentType: request.headers["content-type"],
				body: chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : null,
			});
			response.writeHead(200, { "Content-Type": "application/json" });
			response.end("null");
		});
		const client = createKubernetesHttpApiClient({ apiServerUrl });
		const volume = { metadata: { name: "volume", uid: "uid", resourceVersion: "42" }, spec: {} };

		await expect(
			client.patchPersistentVolume({ metadata: { name: "pv" }, spec: {} }, [], signal),
		).rejects.toThrow("identity");
		await expect(
			client.deleteResource("pods", "server", { metadata: { name: "receipt" } }, signal, 1),
		).rejects.toThrow("identity");
		expect(calls).toEqual([]);

		await client.patchPersistentVolume(volume, [{ op: "remove", path: "/spec/claimRef" }], signal);
		expect(calls[0]).toMatchObject({
			method: "PATCH",
			contentType: "application/json-patch+json",
			body: [
				{ op: "test", path: "/metadata/uid", value: "uid" },
				{ op: "test", path: "/metadata/resourceVersion", value: "42" },
				{ op: "remove", path: "/spec/claimRef" },
			],
		});

		await client.deleteResource("pods", "server", volume, signal, 1);
		expect(calls[1]).toMatchObject({
			method: "DELETE",
			body: { preconditions: { uid: "uid" }, gracePeriodSeconds: 1 },
		});

		await expect(
			client.listResources("storageclasses", "", "pool=one", AbortSignal.abort()),
		).rejects.toThrow();
	});
});
