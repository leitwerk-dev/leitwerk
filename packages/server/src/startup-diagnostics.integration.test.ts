import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { automaticTurn, type ExtensionProcessDefinition } from "@leitwerk-dev/process-sdk";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { getDefaultConfig } from "./config/config-loader.js";
import { closeDatabase } from "./db/database.js";
import { buildProcessActionRegistry } from "./process-action-registry.js";
import { createProcessEngine } from "./process-engine/engine.js";
import { createProcessOperationCoordinator } from "./process-operation-coordinator.js";
import { buildStartupEvidence, presentProcessStartupSummary } from "./startup-evidence.js";
import { createIpcHandler } from "./supervisor/ipc-handler.js";
import { createWorkerSupervisor } from "./supervisor/worker-supervisor.js";
import { createWorkerWebSocketIpcManager } from "./supervisor/worker-websocket-ipc.js";
import {
	createFixtureProcess,
	createProcessGraphRegistry,
} from "./test-helpers/process-fixtures.js";
import { createSelectedTurnStart, createTestDeps } from "./test-helpers/unit-deps.js";
import { FakeKubernetesApiClient } from "./worker-runners/kubernetes-api-client.test-helper.js";
import { createKubernetesWorkerRunner } from "./worker-runners/kubernetes-worker-runner.js";

function tempSqlitePath(): string {
	const dir = mkdtempSync(path.join(os.tmpdir(), "leitwerk-startup-diag-"));
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
	return path.join(dir, "state.sqlite");
}

function buildTwoTurnDefinition(): ExtensionProcessDefinition {
	return createFixtureProcess({
		id: "two_turn_diag",
		entry: "step_one",
		turns: {
			step_one: automaticTurn({
				description: "Step one",
				run: async () => ({ outcome: "done", params: {} }),
				turnEnd: { outcome: "done", params: {}, to: "step_two" },
			}),
			step_two: automaticTurn({
				description: "Step two",
				run: async () => ({ outcome: "done", params: {} }),
				turnEnd: { outcome: "done", params: {}, complete: true },
			}),
		},
	});
}

function openHarness(input: {
	sqlitePath: string;
	startupTimeout?: string;
	client?: FakeKubernetesApiClient;
	imagePullSecretCopies?: Array<{ sourceName: string; targetName: string }>;
}) {
	const config = getDefaultConfig();
	config.workers.runner = "kubernetes";
	config.workers.startup_timeout = input.startupTimeout ?? "150ms";
	config.workers.shutdown_grace_period = "10ms";
	config.worker_runtime_profiles = {
		generic: { image: "ghcr.io/example/worker:1" },
	};
	if (!config.kubernetes) throw new Error("Expected kubernetes config");
	config.kubernetes.server_url = "http://leitwerk-server:8080";
	config.kubernetes.process_volume = {
		size: "5Gi",
		access_modes: ["ReadWriteOnce"],
		mount_path: "/state",
		name_prefix: "leitwerk-process-",
	};

	const deps = createTestDeps({ sqlitePath: input.sqlitePath, config });
	const definition = buildTwoTurnDefinition();
	const processGraphs = createProcessGraphRegistry([definition]);
	const client = input.client ?? new FakeKubernetesApiClient();
	const k8s = createKubernetesWorkerRunner({
		client,
		processNamespacePrefix: "leitwerk-test-",
		serverNamespace: "leitwerk-system",
		imagePullSecretCopies: input.imagePullSecretCopies,
		volume: {
			size: "5Gi",
			accessModes: ["ReadWriteOnce"],
			mountPath: "/state",
			namePrefix: "leitwerk-process-",
		},
		serverUrl: "http://leitwerk-server:8080",
		exporterImage: "ghcr.io/example/worker:1",
		helperRelays: {
			create() {
				throw new Error("unexpected export helper relay");
			},
		},
	});
	const webSocketIpc = createWorkerWebSocketIpcManager();
	const logger = { info: vi.fn(), warn: vi.fn() };
	let supervisor: ReturnType<typeof createWorkerSupervisor>;
	const commands = createProcessEngine({
		...deps,
		processGraphs,
		processOperations: createProcessOperationCoordinator(),
		getSupervisor: () => supervisor,
	});
	const ipcHandler = createIpcHandler({ ...deps, commands, webSocketIpc }, {});
	supervisor = createWorkerSupervisor({
		...deps,
		config,
		processGraphs,
		processActionRegistry: buildProcessActionRegistry({ processes: processGraphs }),
		ipcHandler,
		logger,
		runnerRuntime: {
			runner: k8s.runner,
			volume: k8s.volume,
			webSocketIpc,
		},
	});

	async function close() {
		await supervisor.detachAll("test_restart");
		closeDatabase(deps.db);
	}

	function readStartupSummary(instanceId: string) {
		const proc = deps.processes.getById(instanceId);
		if (!proc) throw new Error(`Missing process ${instanceId}`);
		const evidence = buildStartupEvidence({
			process: proc,
			turnStarts: deps.turnStarts.listByInstance(instanceId),
			leases: deps.leases.listByInstance(instanceId),
			turnRecords: deps.turnRecords.listByInstance(instanceId),
			events: deps.events.listByInstance(instanceId),
		});
		return { evidence, summary: presentProcessStartupSummary(evidence) };
	}

	return { deps, client, supervisor, commands, logger, close, readStartupSummary };
}

describe("startup diagnostics retention (file-backed SQLite)", () => {
	it("persists pre-Pod preparation failure as blocked and survives restart", async () => {
		const sqlitePath = tempSqlitePath();
		const first = openHarness({
			sqlitePath,
			imagePullSecretCopies: [{ sourceName: "missing-regcred", targetName: "regcred" }],
		});
		const proc = first.deps.processes.create({
			processId: "two_turn_diag",
			selectedTurnId: "step_one",
			lifecycleStatus: "active",
		});
		const start = createSelectedTurnStart(first.deps, {
			instanceId: proc.id,
			turnId: "step_one",
			turnType: "automatic",
			proposedTurnRecordId: "trn_prepod_1",
			state: { kind: "starting", start: { kind: "automatic" } },
		});

		await expect(first.supervisor.spawnWorker(proc.id)).rejects.toThrow();

		const lease = first.deps.leases.listByInstance(proc.id)[0];
		expect(lease?.readyAt ?? null).toBeNull();
		expect(first.logger.warn).toHaveBeenCalledWith(
			expect.objectContaining({
				phase: "image_pull_secret_sync",
				providerReason: "invalid_image_pull_secret",
				retryable: false,
			}),
			"Worker startup failed",
		);
		await first.close();

		const reopened = openHarness({ sqlitePath });
		onTestFinished(() => reopened.close());
		const { summary } = reopened.readStartupSummary(proc.id);
		expect(reopened.deps.processes.getById(proc.id)?.lifecycleStatus).toBe("error");
		expect(summary.recovery).toMatchObject({
			startRecordId: start.id,
			turnId: "step_one",
			automaticRetry: { status: "blocked", nextRetryAt: null },
			diagnostic: {
				phase: "image_pull_secret_sync",
				providerReason: "invalid_image_pull_secret",
				retryable: false,
			},
		});
		expect(reopened.deps.turnRecords.listByInstance(proc.id)).toEqual([]);
	});

	it("captures ImagePullBackOff before Pod deletion without leaking env tokens and survives restart", async () => {
		const sqlitePath = tempSqlitePath();
		const client = new FakeKubernetesApiClient();
		const first = openHarness({ sqlitePath, client, startupTimeout: "120ms" });
		const proc = first.deps.processes.create({
			processId: "two_turn_diag",
			selectedTurnId: "step_one",
			lifecycleStatus: "active",
		});
		const start = createSelectedTurnStart(first.deps, {
			instanceId: proc.id,
			turnId: "step_one",
			turnType: "automatic",
			proposedTurnRecordId: "trn_img_1",
			state: { kind: "starting", start: { kind: "automatic" } },
		});

		let persistedBeforeDelete: unknown;
		const origDeletePod = client.deletePod.bind(client);
		vi.spyOn(client, "deletePod").mockImplementation(async (name, namespace, options) => {
			persistedBeforeDelete = first.deps.turnStarts.getById(start.id)?.state;
			return origDeletePod(name, namespace, options);
		});

		const handle = await first.supervisor.spawnWorker(proc.id);
		if (!handle?.unitId || !handle.namespace) throw new Error("Expected worker Pod");
		const createdPod = client.pods.get(`${handle.namespace}/${handle.unitId}`);
		const connectToken = createdPod?.spec.containers[0]?.env.find(
			(entry) => entry.name === "LEITWERK_WORKER_CONNECT_TOKEN",
		)?.value;
		if (!connectToken) throw new Error("Expected worker connect token env");

		client.setPodDiagnostics(handle.unitId, handle.namespace, {
			phase: "Pending",
			containerStatuses: [
				{
					name: "worker",
					state: {
						waiting: {
							reason: "ImagePullBackOff",
							message: `manifest unknown for ${connectToken}`,
						},
					},
				},
			],
		});

		await vi.waitFor(() => {
			expect(first.deps.processes.getById(proc.id)?.lifecycleStatus).toBe("error");
			expect(client.deletedPods.length).toBeGreaterThanOrEqual(1);
			expect(first.deps.leases.listByInstance(proc.id)[0]?.exitedAt).not.toBeNull();
		});
		expect(persistedBeforeDelete).toMatchObject({
			kind: "bootstrap_failed",
			diagnostic: {
				phase: "image_pull",
				providerReason: "ImagePullBackOff",
				retryable: false,
			},
		});
		expect(first.deps.leases.listByInstance(proc.id)[0]?.readyAt ?? null).toBeNull();
		await first.close();

		const reopened = openHarness({ sqlitePath });
		onTestFinished(() => reopened.close());
		const { summary } = reopened.readStartupSummary(proc.id);
		expect(summary.recovery).toMatchObject({
			startRecordId: start.id,
			automaticRetry: { status: "blocked", nextRetryAt: null },
			diagnostic: {
				phase: "image_pull",
				providerReason: "ImagePullBackOff",
				retryable: false,
				podPhase: "Pending",
			},
		});
		const serialized = JSON.stringify(summary);
		expect(serialized).not.toContain(connectToken);
		expect(serialized).toContain("<redacted>");
	});

	it("captures PVC Pending and FailedProvisioning before deletion and marks failure retryable", async () => {
		const sqlitePath = tempSqlitePath();
		const client = new FakeKubernetesApiClient();
		const first = openHarness({ sqlitePath, client, startupTimeout: "120ms" });
		const proc = first.deps.processes.create({
			processId: "two_turn_diag",
			selectedTurnId: "step_one",
			lifecycleStatus: "active",
		});
		const start = createSelectedTurnStart(first.deps, {
			instanceId: proc.id,
			turnId: "step_one",
			turnType: "automatic",
			proposedTurnRecordId: "trn_pvc_1",
			state: { kind: "starting", start: { kind: "automatic" } },
		});

		let persistedBeforeDelete: unknown;
		const origDeletePod = client.deletePod.bind(client);
		vi.spyOn(client, "deletePod").mockImplementation(async (name, namespace, options) => {
			persistedBeforeDelete = first.deps.turnStarts.getById(start.id)?.state;
			return origDeletePod(name, namespace, options);
		});

		const handle = await first.supervisor.spawnWorker(proc.id);
		if (!handle?.unitId || !handle.namespace) throw new Error("Expected worker Pod");
		const pvcName = [...client.pvcs.values()][0]?.metadata.name;
		if (!pvcName) throw new Error("Expected PVC");
		client.setPvcPhase(pvcName, handle.namespace, "Pending");
		client.recordPvcEvent(pvcName, handle.namespace, {
			type: "Warning",
			reason: "FailedProvisioning",
			message: "waiting for storage capacity",
			count: 3,
		});

		const beforeFailureMs = Date.now();
		await vi.waitFor(() => {
			expect(first.deps.processes.getById(proc.id)?.lifecycleStatus).toBe("error");
			expect(client.deletedPods.length).toBeGreaterThanOrEqual(1);
			expect(first.deps.leases.listByInstance(proc.id)[0]?.exitedAt).not.toBeNull();
		});
		expect(persistedBeforeDelete).toMatchObject({
			kind: "bootstrap_failed",
			diagnostic: {
				phase: "volume_provisioning",
				providerReason: "FailedProvisioning",
				retryable: true,
			},
		});
		expect(first.deps.leases.listByInstance(proc.id)[0]?.readyAt ?? null).toBeNull();
		await first.close();

		const reopened = openHarness({ sqlitePath });
		onTestFinished(() => reopened.close());
		const { summary } = reopened.readStartupSummary(proc.id);
		expect(summary.recovery).toMatchObject({
			startRecordId: start.id,
			automaticRetry: { status: "waiting", starts: 1, maxStarts: 3 },
			diagnostic: {
				phase: "volume_provisioning",
				providerReason: "FailedProvisioning",
				retryable: true,
				pvcPhase: "Pending",
			},
		});
		const nextRetryAt = summary.recovery?.automaticRetry?.nextRetryAt;
		expect(typeof nextRetryAt).toBe("string");
		expect(Date.parse(nextRetryAt ?? "")).toBeGreaterThan(beforeFailureMs);
		expect(summary.recovery?.diagnostic?.kubernetesEvents).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					involvedKind: "PersistentVolumeClaim",
					reason: "FailedProvisioning",
					count: 3,
				}),
			]),
		);
	});

	it("captures bootstrap timeout after worker connects without sending worker.ready", async () => {
		const sqlitePath = tempSqlitePath();
		const client = new FakeKubernetesApiClient();
		const first = openHarness({ sqlitePath, client, startupTimeout: "120ms" });
		const proc = first.deps.processes.create({
			processId: "two_turn_diag",
			selectedTurnId: "step_one",
			lifecycleStatus: "active",
		});
		const start = createSelectedTurnStart(first.deps, {
			instanceId: proc.id,
			turnId: "step_one",
			turnType: "automatic",
			proposedTurnRecordId: "trn_boot_1",
			state: { kind: "starting", start: { kind: "automatic" } },
		});

		let persistedBeforeDelete: unknown;
		const origDeletePod = client.deletePod.bind(client);
		vi.spyOn(client, "deletePod").mockImplementation(async (name, namespace, options) => {
			persistedBeforeDelete = first.deps.turnStarts.getById(start.id)?.state;
			return origDeletePod(name, namespace, options);
		});

		const handle = await first.supervisor.spawnWorker(proc.id);
		if (!handle?.unitId || !handle.namespace) throw new Error("Expected worker handle");
		client.setPodDiagnostics(handle.unitId, handle.namespace, { phase: "Running" });
		const lease = first.deps.leases.getByInstance(proc.id);
		if (!lease) throw new Error("Expected lease");
		first.deps.leases.update(lease.id, {
			state: "bootstrapping",
			connectedAt: new Date().toISOString(),
			workspacePreparationStartedAt: new Date().toISOString(),
		});

		await vi.waitFor(() => {
			expect(first.deps.processes.getById(proc.id)?.lifecycleStatus).toBe("error");
			expect(client.deletedPods.length).toBeGreaterThanOrEqual(1);
			expect(first.deps.leases.listByInstance(proc.id)[0]?.exitedAt).not.toBeNull();
		});
		expect(persistedBeforeDelete).toMatchObject({
			kind: "bootstrap_failed",
			diagnostic: {
				phase: "workspace_preparation",
				providerReason: "startup_timeout",
				retryable: true,
			},
		});
		expect(first.deps.leases.listByInstance(proc.id)[0]?.readyAt ?? null).toBeNull();
		await first.close();

		const reopened = openHarness({ sqlitePath });
		onTestFinished(() => reopened.close());
		const { summary } = reopened.readStartupSummary(proc.id);
		expect(summary.recovery).toMatchObject({
			startRecordId: start.id,
			diagnostic: {
				phase: "workspace_preparation",
				providerReason: "startup_timeout",
				retryable: true,
				podPhase: "Running",
			},
		});
	});

	it("preserves turn 1 and every turn 2 startup failure across restarts and real retry acceptance", async () => {
		const sqlitePath = tempSqlitePath();
		const client = new FakeKubernetesApiClient();
		const first = openHarness({ sqlitePath, client, startupTimeout: "120ms" });

		const proc = first.deps.processes.create({
			processId: "two_turn_diag",
			selectedTurnId: "step_one",
			lifecycleStatus: "active",
		});
		// Turn 1 accepted & succeeded.
		const s1 = createSelectedTurnStart(first.deps, {
			instanceId: proc.id,
			turnId: "step_one",
			turnType: "automatic",
			proposedTurnRecordId: "trn_step_one",
			state: { kind: "starting", start: { kind: "automatic" } },
		});
		const l1 = first.deps.leases.create({
			instanceId: proc.id,
			workerId: "wkr_1",
			turnStartRecordId: s1.id,
			state: "idle",
		});
		const baseTime = Date.parse(l1.startedAt);
		const at = (offsetMs: number) => new Date(baseTime + offsetMs).toISOString();
		first.deps.leases.update(l1.id, {
			startedAt: at(0),
			connectedAt: at(0),
			readyAt: at(0),
		});
		first.deps.turnStarts.compareAndSetState({
			id: s1.id,
			expectedKind: "starting",
			state: {
				kind: "accepted",
				start: { kind: "automatic" },
				turnRecordId: "trn_step_one",
				acceptedWorkerLeaseId: l1.id,
			},
		});
		first.deps.turnRecords.create({
			id: "trn_step_one",
			instanceId: proc.id,
			turnId: "step_one",
			turnType: "automatic",
			turnStartRecordId: s1.id,
			acceptedWorkerLeaseId: l1.id,
			status: "succeeded",
			startedAt: at(0),
			endedAt: at(0),
		});
		first.deps.leases.update(l1.id, {
			state: "exited",
			exitedAt: at(0),
		});

		// Advance to turn 2 with first startup failure.
		first.deps.processes.update(proc.id, {
			selectedTurnId: "step_two",
			lifecycleStatus: "active",
		});
		const s2a = createSelectedTurnStart(first.deps, {
			instanceId: proc.id,
			turnId: "step_two",
			turnType: "automatic",
			proposedTurnRecordId: "trn_step_two_a",
			state: { kind: "starting", start: { kind: "automatic" } },
		});
		const l2a = first.deps.leases.create({
			instanceId: proc.id,
			workerId: "wkr_2a",
			turnStartRecordId: s2a.id,
			state: "bootstrapping",
		});
		await first.commands.recordWorkerFailure(proc.id, {
			errorCode: "startup_timeout",
			message: "PVC Pending",
			workerLeaseId: l2a.id,
			diagnostic: {
				phase: "volume_provisioning",
				exceptionClass: null,
				providerReason: "FailedProvisioning",
				retryable: true,
				workerId: "wkr_2a",
				workerLeaseId: l2a.id,
				startRecordId: s2a.id,
				correlationId: "corr-2a",
				failedAt: "2026-12-29T10:01:00.000Z",
				summary: "PVC Pending on turn 2 attempt 1",
			},
		});
		first.deps.leases.update(l2a.id, {
			state: "exited",
			exitedAt: "2026-12-29T10:01:01.000Z",
		});
		expect(first.deps.leases.getById(l2a.id)?.readyAt ?? null).toBeNull();

		// Retry through the real engine for attempt 2 on turn 2, then fail it.
		const retry2b = await first.commands.retryStartup(proc.id, s2a.id);
		if (!retry2b.ok) throw new Error(`Expected retryStartup ok: ${retry2b.code}`);
		const s2bId = retry2b.data.startRecordId;
		await vi.waitFor(() => {
			expect(first.deps.leases.getByInstance(proc.id)?.turnStartRecordId).toBe(s2bId);
		});
		const l2b = first.deps.leases.getByInstance(proc.id);
		if (!l2b) throw new Error("Expected retry lease l2b");
		await first.commands.recordWorkerFailure(proc.id, {
			errorCode: "startup_timeout",
			message: "ImagePullBackOff",
			workerLeaseId: l2b.id,
			diagnostic: {
				phase: "image_pull",
				exceptionClass: null,
				providerReason: "ImagePullBackOff",
				retryable: true,
				workerId: l2b.workerId,
				workerLeaseId: l2b.id,
				startRecordId: s2bId,
				correlationId: "corr-2b",
				failedAt: "2026-12-29T10:02:00.000Z",
				summary: "ImagePullBackOff on turn 2 attempt 2",
			},
		});
		first.deps.leases.update(l2b.id, {
			state: "exited",
			exitedAt: "2026-12-29T10:02:01.000Z",
		});

		// Close and reopen SQLite after turn-2 failures to prove durability across restart.
		await first.supervisor.stopWorker(proc.id, "test_restart");
		await first.close();
		const second = openHarness({ sqlitePath, startupTimeout: "10s" });
		const afterFailures = second.readStartupSummary(proc.id).summary;
		expect(afterFailures.attempts.map((a) => [a.startRecordId, a.turnId, a.status])).toEqual([
			[s1.id, "step_one", "succeeded"],
			[s2a.id, "step_two", "failed"],
			[s2bId, "step_two", "failed"],
		]);

		// Retry and accept turn 2 through the real engine.
		const retry2c = await second.commands.retryStartup(proc.id, s2bId);
		if (!retry2c.ok) throw new Error(`Expected retryStartup ok: ${retry2c.code}`);
		const s2cId = retry2c.data.startRecordId;
		await vi.waitFor(() => {
			expect(second.deps.leases.getByInstance(proc.id)?.turnStartRecordId).toBe(s2cId);
		});
		const l2c = second.deps.leases.getByInstance(proc.id);
		if (!l2c) throw new Error("Expected retry lease l2c");
		const s2cRecord = second.deps.turnStarts.getById(s2cId);
		if (!s2cRecord) throw new Error("Expected start record s2c");
		const readyAt2c = new Date().toISOString();
		second.deps.leases.compareAndSetBootstrapReceipt(l2c.id, {
			kind: "automatic",
			startRecordId: s2cId,
			workerLeaseId: l2c.id,
			receiptEpoch: "epoch-2c",
			readyAt: readyAt2c,
		});
		second.deps.leases.update(l2c.id, {
			state: "idle",
			connectedAt: readyAt2c,
			readyAt: readyAt2c,
		});
		const accepted = await second.commands.acceptWorkerTurnStart(proc.id, {
			startRecordId: s2cId,
			proposedTurnRecordId: s2cRecord.proposedTurnRecordId,
			workerLeaseId: l2c.id,
		});
		if (!accepted.ok) throw new Error(`Expected accept ok: ${accepted.code}`);
		second.deps.turnRecords.update(accepted.data.turnRecordId, {
			status: "succeeded",
			endedAt: new Date().toISOString(),
		});
		second.deps.leases.update(l2c.id, {
			state: "exited",
			exitedAt: new Date().toISOString(),
		});

		// Close and reopen SQLite again after recovery to prove recovery links survive restart.
		await second.supervisor.stopWorker(proc.id, "test_restart");
		await second.close();
		const reopened = openHarness({ sqlitePath });
		onTestFinished(() => reopened.close());

		const { summary } = reopened.readStartupSummary(proc.id);
		expect(summary.authoritativeAttemptId).toBe(s1.id);
		expect(summary.attempts.map((a) => [a.startRecordId, a.turnId, a.status])).toEqual([
			[s1.id, "step_one", "succeeded"],
			[s2a.id, "step_two", "recovered"],
			[s2bId, "step_two", "recovered"],
			[s2cId, "step_two", "succeeded"],
		]);
		expect(summary.attempts[1]?.recoveredByStartRecordId).toBe(s2cId);
		expect(summary.attempts[2]?.recoveredByStartRecordId).toBe(s2cId);
		expect(summary.attempts[1]?.diagnostic?.correlationId).toBe("corr-2a");
		expect(summary.attempts[2]?.diagnostic?.correlationId).toBe("corr-2b");
		expect(reopened.deps.turnRecords.listByInstance(proc.id).map((r) => r.turnId)).toEqual([
			"step_one",
			"step_two",
		]);
	});
});
