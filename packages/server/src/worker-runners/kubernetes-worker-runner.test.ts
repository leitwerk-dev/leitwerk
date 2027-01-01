import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { FakeKubernetesApiClient } from "./kubernetes-api-client.test-helper.js";
import {
	buildKubernetesDockerConfigJsonSecretManifest,
	KUBERNETES_WORKER_SERVER_CA_CERT_PATH,
	KUBERNETES_WORKER_SERVER_CA_CONFIG_MAP_NAME,
} from "./kubernetes-manifests.js";
import {
	createKubernetesWorkerRunner,
	type KubernetesWorkerRunnerOptions,
} from "./kubernetes-worker-runner.js";
import { createExportTestFixture } from "./session-transfer.test-helper.js";
import { type StartWorkerInput, type VolumeRef, WorkerStartDiagnosticError } from "./types.js";

const unusedExporterOptions = {
	serverUrl: "http://leitwerk-server:8080",
	exporterImage: "ghcr.io/example/worker@sha256:abc",
	helperRelays: {
		create() {
			throw new Error("unexpected export helper relay");
		},
	},
};

function bindRunner(
	overrides: Partial<KubernetesWorkerRunnerOptions> = {},
	client = new FakeKubernetesApiClient(),
) {
	const runtime = createKubernetesWorkerRunner({
		client,
		processNamespacePrefix: "leitwerk-test-process-",
		volume: { size: "5Gi", accessModes: ["ReadWriteOnce"], mountPath: "/state" },
		pod: { workerServiceAccount: "leitwerk-worker", imagePullSecrets: ["registry"] },
		...unusedExporterOptions,
		...overrides,
	});
	return { client, ...runtime };
}

function startInput(overrides: Partial<StartWorkerInput>, volume: VolumeRef): StartWorkerInput {
	return {
		instanceId: "proc-1",
		workerId: "wkr-1",
		serverEpoch: "epoch-1",
		runnerKind: "isolated",
		image: { reference: "ghcr.io/example/worker:1" },
		env: { LEITWERK_SERVER_URL: "http://server:8080" },
		volume,
		docker: false,
		...overrides,
	};
}

describe("Kubernetes ProcessVolume", () => {
	it("projects registry authentication into the process namespace before provisioning a worker volume", async () => {
		const client = new FakeKubernetesApiClient();
		await client.ensureDockerConfigJsonSecret(
			buildKubernetesDockerConfigJsonSecretManifest({
				instanceId: "source",
				namespace: "leitwerk-system",
				name: "registry-source",
				dockerConfigJson: "base64-docker-config",
			}),
		);
		const { volume } = bindRunner(
			{
				serverNamespace: "leitwerk-system",
				imagePullSecretCopies: [{ sourceName: "registry-source", targetName: "registry-target" }],
			},
			client,
		);

		await volume.ensure("proc-1");

		expect(client.secrets.get("leitwerk-test-process-proc-1/registry-target")).toEqual({
			apiVersion: "v1",
			kind: "Secret",
			metadata: {
				name: "registry-target",
				namespace: "leitwerk-test-process-proc-1",
				labels: {
					"leitwerk.dev/managed-by": "leitwerk",
					"leitwerk.dev/component": "image-pull-secret",
					"leitwerk.dev/instance-id": "proc-1",
				},
			},
			type: "kubernetes.io/dockerconfigjson",
			data: { ".dockerconfigjson": "base64-docker-config" },
		});
	});

	it("selects the configured StorageClass only for Docker process PVCs", async () => {
		const { client, volume } = bindRunner({
			volume: {
				storageClassName: "ordinary-storage",
				size: "5Gi",
				accessModes: ["ReadWriteOnce"],
				mountPath: "/state",
			},
			docker: {
				runtimeClassName: "leitwerk-sysbox",
				hostUsers: false,
				processStorageClassName: "docker-storage",
			},
		});

		await volume.ensure("ordinary", { docker: false, size: "128Mi" });
		await volume.ensure("docker", { docker: true, size: "50Gi" });

		expect(
			client.pvcs.get("leitwerk-test-process-ordinary/leitwerk-process-ordinary")?.spec,
		).toMatchObject({
			storageClassName: "ordinary-storage",
			resources: { requests: { storage: "128Mi" } },
		});
		expect(
			client.pvcs.get("leitwerk-test-process-docker/leitwerk-process-docker")?.spec,
		).toMatchObject({
			storageClassName: "docker-storage",
			resources: { requests: { storage: "50Gi" } },
		});
	});

	it("uses the runner default when no size is supplied", async () => {
		const { client, volume } = bindRunner();
		await volume.ensure("proc-1");
		expect(
			client.pvcs.get("leitwerk-test-process-proc-1/leitwerk-process-proc-1")?.spec.resources
				.requests.storage,
		).toBe("5Gi");
	});

	it.each([
		"128Mi",
		"100Gi",
	])("preserves an existing PVC when replacement requests %s", async (size) => {
		const { client, volume } = bindRunner();
		const first = await volume.ensure("proc-1", { size: "50Gi" });
		// A new runner models server restart; allocation lives in the existing PVC, not a cache.
		const replacement = bindRunner(
			{
				volume: { size: "20Gi", accessModes: ["ReadWriteOnce"], mountPath: "/state" },
			},
			client,
		);
		expect(await replacement.volume.ensure("proc-1", { size })).toEqual(first);
		expect(
			client.pvcs.get("leitwerk-test-process-proc-1/leitwerk-process-proc-1")?.spec.resources
				.requests.storage,
		).toBe("50Gi");
		expect(client.deletedPvcs).toEqual([]);
	});

	it("retention releases only the process PVC", async () => {
		const { client, volume } = bindRunner();

		const ref = await volume.ensure("proc-1");

		expect(ref).toEqual({
			instanceId: "proc-1",
			id: "leitwerk-process-proc-1",
			mountPath: "/state",
			namespace: "leitwerk-test-process-proc-1",
		});
		expect(client.namespaces.has("leitwerk-test-process-proc-1")).toBe(true);
		expect(client.pvcs.has("leitwerk-test-process-proc-1/leitwerk-process-proc-1")).toBe(true);

		await volume.release("proc-1");
		expect(client.deletedPvcs).toEqual([
			{ namespace: "leitwerk-test-process-proc-1", name: "leitwerk-process-proc-1" },
		]);
		expect(client.namespaces.has("leitwerk-test-process-proc-1")).toBe(true);
	});

	it("permanent deletion idempotently removes the process namespace and its resources", async () => {
		const { client, volume } = bindRunner();
		await volume.ensure("proc-1");

		await volume.deleteProcessResources("proc-1");
		await volume.deleteProcessResources("proc-1");

		expect(client.deletedNamespaces).toEqual([
			"leitwerk-test-process-proc-1",
			"leitwerk-test-process-proc-1",
		]);
		expect(client.namespaces.has("leitwerk-test-process-proc-1")).toBe(false);
		expect(client.pvcs.has("leitwerk-test-process-proc-1/leitwerk-process-proc-1")).toBe(false);
	});
});

describe("Kubernetes PVC session exporter", () => {
	it("rejects missing helper configuration during runner construction", () => {
		expect(() =>
			createKubernetesWorkerRunner({
				client: new FakeKubernetesApiClient(),
				processNamespacePrefix: "leitwerk-test-process-",
				volume: { size: "5Gi", accessModes: ["ReadWriteOnce"], mountPath: "/state" },
			}),
		).toThrow("Kubernetes transfer exporter is not configured");
	});

	it("mounts only workspace and tree into a non-adoptable helper at its fixed root", async () => {
		const { manifest, relay } = createExportTestFixture();
		const { client, exporter, runner } = bindRunner({
			volume: { size: "5Gi", accessModes: ["ReadWriteOnce"], mountPath: "/retained/process" },
			serverUrl: "http://leitwerk-server:8080",
			exporterImage: "ghcr.io/example/worker@sha256:abc",
			helperRelays: { create: () => relay },
		});

		await exporter.prepare({
			instanceId: "proc-1",
			manifest,
			limits: { maxEntries: 100, maxLogicalBytes: 1_000, maxCompressedBytes: 1_000 },
		});

		const helper = client.pods.get("leitwerk-test-process-proc-1/leitwerk-export-proc-1-exp-1");
		expect(helper?.metadata.labels).toMatchObject({
			"leitwerk.dev/component": "session-export-helper",
			"leitwerk.dev/export-id": "exp-1",
		});
		expect(helper?.metadata.labels["leitwerk.dev/worker-id"]).toBeUndefined();
		expect(helper?.spec).toMatchObject({
			automountServiceAccountToken: false,
			serviceAccountName: "leitwerk-worker",
			containers: [
				{
					name: "session-export-helper",
					image: "ghcr.io/example/worker@sha256:abc",
					command: ["node", "/app/packages/session-transfer/dist/session-transfer-helper-cli.js"],
				},
			],
		});
		expect(helper?.spec.containers[0]?.volumeMounts).toEqual([
			{
				name: "process-state",
				mountPath: "/state/workspace",
				subPath: "workspace",
				readOnly: true,
			},
			{
				name: "process-state",
				mountPath: "/state/tree",
				subPath: "tree",
				readOnly: true,
			},
		]);
		expect(helper?.spec.containers[0]?.env).toContainEqual({
			name: "LEITWERK_EXPORT_CREDENTIAL",
			value: "internal-secret",
		});
		expect(await runner.list()).toEqual([]);

		await exporter.reconcile();
		expect(client.pods.size).toBe(0);
	});
});

describe("KubernetesWorkerRunner", () => {
	it("start creates a pod after PVC ensure and wires Kubernetes metadata", async () => {
		const { client, runner, volume } = bindRunner();
		const vol = await volume.ensure("proc-1");

		const unit = await runner.start(startInput({ instanceId: "proc-1", workerId: "wkr-1" }, vol));

		expect(unit).toMatchObject({
			instanceId: "proc-1",
			workerId: "wkr-1",
			unitId: "leitwerk-worker-proc-1-wkr-1",
			replacementHandoff: "stop-before-replacement",
		});
		const pod = client.pods.get("leitwerk-test-process-proc-1/leitwerk-worker-proc-1-wkr-1");
		expect(pod?.spec.serviceAccountName).toBe("leitwerk-worker");
		expect(pod?.spec.volumes[0]).toEqual({
			name: "process-state",
			persistentVolumeClaim: { claimName: "leitwerk-process-proc-1" },
		});
		expect(pod?.metadata.labels["leitwerk.dev/server-epoch"]).toBe("epoch-1");
	});

	it("copies configured server CA into the process namespace and mounts it into workers", async () => {
		const dir = mkdtempSync(path.join(tmpdir(), "orch-k8s-ca-"));
		try {
			const caFile = path.join(dir, "ca.pem");
			writeFileSync(caFile, "-----BEGIN CERTIFICATE-----\nca\n-----END CERTIFICATE-----\n");
			const { client, runner, volume } = bindRunner({ serverCaFile: caFile });
			const vol = await volume.ensure("proc-1");
			await runner.start(startInput({ instanceId: "proc-1", workerId: "wkr-1" }, vol));

			const configMap = client.configMaps.get("leitwerk-test-process-proc-1/leitwerk-server-ca");
			expect(configMap?.data["server-ca.pem"]).toBe(
				"-----BEGIN CERTIFICATE-----\nca\n-----END CERTIFICATE-----\n",
			);
			const pod = client.pods.get("leitwerk-test-process-proc-1/leitwerk-worker-proc-1-wkr-1");
			expect(pod?.spec.containers[0]?.env).toContainEqual({
				name: "NODE_EXTRA_CA_CERTS",
				value: KUBERNETES_WORKER_SERVER_CA_CERT_PATH,
			});
			expect(pod?.spec.volumes).toContainEqual({
				name: "server-ca",
				configMap: {
					name: KUBERNETES_WORKER_SERVER_CA_CONFIG_MAP_NAME,
					items: [{ key: "server-ca.pem", path: "server-ca.pem" }],
				},
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("stop deletes the worker pod and keeps the process PVC", async () => {
		const { client, runner, volume } = bindRunner();
		const vol = await volume.ensure("proc-1");
		const unit = await runner.start(startInput({}, vol));

		await runner.stop(unit, { graceMs: 1500 });

		expect(client.deletedPods).toEqual([
			{
				namespace: "leitwerk-test-process-proc-1",
				name: "leitwerk-worker-proc-1-wkr-1",
				gracePeriodSeconds: 2,
			},
		]);
		expect(client.pvcs.has("leitwerk-test-process-proc-1/leitwerk-process-proc-1")).toBe(true);
	});

	it("polls until the deleted Pod has disappeared", async () => {
		class DelayedDeletionClient extends FakeKubernetesApiClient {
			getCalls = 0;
			override async deletePod(
				name: string,
				namespace: string,
				options: { gracePeriodSeconds: number },
			): Promise<void> {
				this.deletedPods.push({ name, namespace, gracePeriodSeconds: options.gracePeriodSeconds });
			}
			override async getPod(name: string, namespace: string) {
				this.getCalls += 1;
				if (this.getCalls === 3) this.pods.delete(`${namespace}/${name}`);
				return super.getPod(name, namespace);
			}
		}
		const client = new DelayedDeletionClient();
		const { runner, volume } = bindRunner({ delay: async () => undefined }, client);
		const unit = await runner.start(startInput({}, await volume.ensure("proc-1")));

		await runner.stop(unit, { graceMs: 1000 });

		expect(client.getCalls).toBe(3);
	});

	it("rejects replacement when Pod disappearance times out", async () => {
		class StuckDeletionClient extends FakeKubernetesApiClient {
			override async deletePod(
				name: string,
				namespace: string,
				options: { gracePeriodSeconds: number },
			): Promise<void> {
				this.deletedPods.push({ name, namespace, gracePeriodSeconds: options.gracePeriodSeconds });
			}
		}
		const client = new StuckDeletionClient();
		const { runner, volume } = bindRunner({ podDisappearanceTimeoutMs: 0 }, client);
		const unit = await runner.start(startInput({}, await volume.ensure("proc-1")));

		await expect(runner.stop(unit, { graceMs: 1000 })).rejects.toThrow(
			"replacement was not started",
		);
		expect(client.pods.size).toBe(1);
	});

	it("lists labelled pods for adoption scans", async () => {
		const { runner, volume } = bindRunner();
		const firstVolume = await volume.ensure("proc-1");
		const secondVolume = await volume.ensure("proc-2");
		await runner.start(
			startInput({ instanceId: "proc-1", workerId: "wkr-1", serverEpoch: "epoch-1" }, firstVolume),
		);
		await runner.start(
			startInput({ instanceId: "proc-2", workerId: "wkr-2", serverEpoch: "epoch-2" }, secondVolume),
		);

		expect(await runner.list()).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					instanceId: "proc-1",
					workerId: "wkr-1",
				}),
				expect.objectContaining({
					instanceId: "proc-2",
					workerId: "wkr-2",
				}),
			]),
		);
	});

	it("adopt reconnects to running pods and rejects failed pods", async () => {
		const { client, runner, volume } = bindRunner();
		const vol = await volume.ensure("proc-1");
		await runner.start(startInput({}, vol));
		const [descriptor] = await runner.list();

		await expect(runner.adopt(descriptor)).resolves.toMatchObject({ unitId: descriptor.unitId });

		client.simulatePodFailure(descriptor.unitId, "leitwerk-test-process-proc-1", {
			exitCode: 1,
			signal: null,
			reason: "Error",
		});
		await expect(runner.adopt(descriptor)).rejects.toThrow(/not running/);
	});

	it("maps pod failures through WorkerUnit.onExit", async () => {
		const { client, runner, volume } = bindRunner();
		const vol = await volume.ensure("proc-1");
		const unit = await runner.start(startInput({}, vol));
		const exit = new Promise((resolve) => unit.onExit(resolve));

		client.simulatePodFailure(unit.unitId, "leitwerk-test-process-proc-1", {
			exitCode: 137,
			signal: null,
			oomKilled: true,
			reason: "Evicted",
		});

		await expect(exit).resolves.toEqual({
			exitCode: 137,
			signal: null,
			oomKilled: true,
			reason: "Evicted",
		});
	});

	it("includes recorded Kubernetes events in fake-client failure diagnostics", async () => {
		const { client, runner, volume } = bindRunner();
		const vol = await volume.ensure("proc-1");
		const unit = await runner.start(startInput({}, vol));
		const exit = new Promise((resolve) => unit.onExit(resolve));
		client.recordPodEvent(unit.unitId, "leitwerk-test-process-proc-1", {
			type: "Warning",
			reason: "FailedScheduling",
			message: "0/2 nodes are available",
			count: 2,
		});

		client.simulatePodFailure(unit.unitId, "leitwerk-test-process-proc-1", {
			exitCode: null,
			signal: null,
			reason: "Unschedulable",
		});

		await expect(exit).resolves.toEqual({
			exitCode: null,
			signal: null,
			reason:
				"Unschedulable; Kubernetes events: Warning FailedScheduling x2: 0/2 nodes are available",
		});
	});

	it("wraps Pod admission failures as bounded redacted public diagnostics", async () => {
		const workerToken = "worker-connect-token-value";
		class AdmissionFailureClient extends FakeKubernetesApiClient {
			override async createPod(): Promise<void> {
				throw new Error(`admission denied for ${workerToken}: ${"x".repeat(4_096)}`);
			}
		}
		const client = new AdmissionFailureClient();
		const { runner, volume } = bindRunner({}, client);
		const vol = await volume.ensure("proc-1");

		const failure = await runner
			.start(startInput({ env: { LEITWERK_WORKER_TOKEN: workerToken } }, vol))
			.catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(WorkerStartDiagnosticError);
		expect((failure as WorkerStartDiagnosticError).publicDiagnostic).toContain("admission denied");
		expect((failure as WorkerStartDiagnosticError).publicDiagnostic).not.toContain(workerToken);
		expect((failure as WorkerStartDiagnosticError).publicDiagnostic.length).toBeLessThanOrEqual(
			2_048,
		);
	});

	it("rejects Docker-requiring processes before pod creation when wiring is absent", async () => {
		const { client, runner, volume } = bindRunner();
		const vol = await volume.ensure("proc-1", { docker: true });

		const error = await runner.start(startInput({ docker: true }, vol)).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(WorkerStartDiagnosticError);
		expect(error).toMatchObject({
			phase: "storage_configuration",
			providerReason: "docker_runtime_unavailable",
			retryable: false,
		});
		expect((error as WorkerStartDiagnosticError).publicDiagnostic).toMatch(/kubernetes\.docker/i);
		expect(client.pods.size).toBe(0);
	});

	it.each([
		"gvisor",
		"virtual-machine",
	] as const)("preserves incompatible retained storage before %s namespace changes", async (isolation) => {
		const { client, volume } = bindRunner({
			docker: {
				runtimeClassName: "qualified-sandbox",
				isolation,
				processStorageClassName: "longhorn",
			},
		});
		await volume.ensure("proc-1");
		const before = structuredClone([...client.pvcs.values()]);
		const namespaces = structuredClone([...client.namespaces.values()]);
		const error = await volume.ensure("proc-1", { docker: true }).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(WorkerStartDiagnosticError);
		expect(error).toMatchObject({
			phase: "storage_configuration",
			providerReason: "storage_class_mismatch",
			retryable: false,
		});
		expect((error as WorkerStartDiagnosticError).publicDiagnostic).toMatch(/preserve and migrate/);
		expect([...client.pvcs.values()]).toEqual(before);
		expect([...client.namespaces.values()]).toEqual(namespaces);
		expect(client.deletedPvcs).toEqual([]);
	});

	it("classifies pre-Pod volume.ensure failures and inspects Pod/PVC diagnostics with redaction", async () => {
		const secret = "worker-connect-secret-value";
		const { client, volume } = bindRunner({
			serverNamespace: "leitwerk-system",
			imagePullSecretCopies: [{ sourceName: "missing-secret", targetName: "pull-secret" }],
		});
		const ensureError = await volume.ensure("proc-secret").catch((e: unknown) => e);
		expect(ensureError).toBeInstanceOf(WorkerStartDiagnosticError);
		expect(ensureError).toMatchObject({
			phase: "image_pull_secret_sync",
			providerReason: "invalid_image_pull_secret",
			retryable: false,
		});

		const ok = bindRunner({}, client);
		const vol = await ok.volume.ensure("proc-inspect");
		const unit = await ok.runner.start(
			startInput({ instanceId: "proc-inspect", env: { LEITWERK_TOKEN: secret } }, vol),
		);
		client.setPodDiagnostics(unit.unitId, vol.namespace ?? "", {
			phase: "Pending",
			containerStatuses: [
				{
					name: "worker",
					state: {
						waiting: { reason: "ImagePullBackOff", message: `pull failed for ${secret}` },
					},
				},
			],
		});
		client.setPvcPhase(vol.id, vol.namespace ?? "", "Pending");
		client.recordPvcEvent(vol.id, vol.namespace ?? "", {
			type: "Warning",
			reason: "FailedProvisioning",
			message: "disk quota exceeded",
		});

		const snapshot = await ok.runner.inspectFailure?.(unit);
		expect(snapshot).toMatchObject({
			phase: "image_pull",
			providerReason: "ImagePullBackOff",
			podPhase: "Pending",
			pvcPhase: "Pending",
		});
		expect(snapshot?.summary).not.toContain(secret);
		expect(snapshot?.summary).toContain("<redacted>");
		expect(snapshot?.kubernetesEvents).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					involvedKind: "PersistentVolumeClaim",
					reason: "FailedProvisioning",
				}),
			]),
		);
	});

	it.each([
		"gvisor",
		"virtual-machine",
	] as const)("permits guest capabilities only for opted-in %s process namespaces", async (isolation) => {
		const { client, volume } = bindRunner({
			docker: {
				runtimeClassName: "qualified-sandbox",
				isolation,
				processStorageClassName: "longhorn",
			},
		});
		await volume.ensure("docker-process", { docker: true });
		await volume.ensure("ordinary-process");
		expect(
			client.namespaces.get("leitwerk-test-process-docker-process")?.metadata.labels[
				"pod-security.kubernetes.io/enforce"
			],
		).toBe("privileged");
		expect(
			client.namespaces.get("leitwerk-test-process-ordinary-process")?.metadata.labels,
		).not.toHaveProperty("pod-security.kubernetes.io/enforce");
	});

	it("creates an unprivileged private-Docker Pod from trusted wiring", async () => {
		const { client, runner, volume } = bindRunner({
			docker: {
				runtimeClassName: "leitwerk-sysbox",
				hostUsers: false,
				processStorageClassName: "leitwerk-docker-process",
			},
		});
		const vol = await volume.ensure("proc-1", { docker: true });

		await runner.start(startInput({ docker: true }, vol));

		const pod = client.pods.get("leitwerk-test-process-proc-1/leitwerk-worker-proc-1-wkr-1");
		expect(pod?.spec.runtimeClassName).toBe("leitwerk-sysbox");
		expect(pod?.spec.hostUsers).toBe(false);
		expect(pod?.spec.containers[0]?.env).toEqual(
			expect.arrayContaining([
				{ name: "DOCKER_HOST", value: "unix:///var/run/docker.sock" },
				{ name: "LEITWERK_PRIVATE_DOCKER", value: "1" },
			]),
		);
		const serialized = JSON.stringify(pod);
		expect(serialized).not.toContain("privileged");
		expect(serialized).not.toContain("hostPath");
		expect(serialized).not.toContain("capabilities");
	});
});
