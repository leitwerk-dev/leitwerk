import { EventEmitter } from "node:events";
import type { ExtensionProcessDefinition } from "@leitwerk-dev/process-sdk";
import {
	createIpcMessage,
	serializeMessage,
	WORKER_IPC_CONNECT_TOKEN_ENV,
} from "@leitwerk-dev/worker-protocol";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { getDefaultConfig } from "../config/config-loader.js";
import { closeDatabase } from "../db/database.js";
import { buildProcessActionRegistry } from "../process-action-registry.js";
import { createProcessEngine } from "../process-engine/engine.js";
import { createProcessOperationCoordinator } from "../process-operation-coordinator.js";
import {
	createFixtureAutomaticTurn,
	createFixtureProcess,
	createProcessGraphRegistry,
} from "../test-helpers/process-fixtures.js";
import { createSelectedTurnStart, createTestDeps } from "../test-helpers/unit-deps.js";
import type { ProcessVolume, WorkerExitInfo, WorkerRunner } from "../worker-runners/types.js";
import { createIpcHandler } from "./ipc-handler.js";
import { createWorkerSupervisor } from "./worker-supervisor.js";
import { createWorkerWebSocketIpcManager } from "./worker-websocket-ipc.js";

function storageFixture({
	extensionSize = "50Gi",
	afterRecord,
	docker = false,
}: {
	extensionSize?: string;
	afterRecord?: () => Promise<void>;
	docker?: boolean;
} = {}) {
	const deps = createTestDeps();
	const config = getDefaultConfig();
	config.workers.runner = "kubernetes";
	const definition: ExtensionProcessDefinition = createFixtureProcess({
		id: "storage_process",
		entry: "start",
		turns: { start: createFixtureAutomaticTurn() },
	});
	definition.runtime = { docker };
	definition.resolveStorageSize = ({ params, projects }) => {
		expect(params).toEqual({});
		expect(projects.map((project) => project.key)).toEqual(["repo"]);
		return extensionSize;
	};
	const processGraphs = createProcessGraphRegistry([definition]);
	const process = deps.processes.create({
		processId: definition.id,
		selectedTurnId: "start",
		lifecycleStatus: "active",
	});
	deps.projects.create({
		instanceId: process.id,
		key: "repo",
		repoLocator: "ssh://git@example.test/team/repo.git",
		baseBranch: "main",
	});
	createSelectedTurnStart(deps, {
		instanceId: process.id,
		turnId: "start",
		turnType: "automatic",
		proposedTurnRecordId: "turn-storage",
		state: { kind: "starting", start: { kind: "automatic" } },
	});
	const ensure = vi.fn<ProcessVolume["ensure"]>(async (instanceId) => ({
		instanceId,
		id: "process-pvc",
		mountPath: "/state",
	}));
	const launch = vi.fn<WorkerRunner["start"]>(async ({ instanceId, workerId }) => ({
		instanceId,
		workerId,
		unitId: "worker-pod",
		onExit() {},
	}));
	const commands = createProcessEngine({
		...deps,
		processGraphs,
		processOperations: createProcessOperationCoordinator(),
		getSupervisor: () => supervisor,
		afterRecord,
	});
	const webSocketIpc = createWorkerWebSocketIpcManager();
	const ipcHandler = createIpcHandler({ ...deps, commands, webSocketIpc }, {});
	const supervisor = createWorkerSupervisor({
		...deps,
		config,
		processGraphs,
		processActionRegistry: buildProcessActionRegistry({ processes: processGraphs }),
		ipcHandler,
		runnerRuntime: {
			webSocketIpc,
			volume: {
				ensure,
				async release() {},
				async deleteProcessResources() {},
			},
			runner: {
				start: launch,
				async stop() {},
				async list() {
					return [];
				},
				async adopt() {
					throw new Error("unexpected adoption");
				},
			},
		},
	});
	onTestFinished(async () => {
		await supervisor.detachAll("test complete");
		closeDatabase(deps.db);
	});
	return { deps, config, process, supervisor, ensure, launch, webSocketIpc };
}

describe("createWorkerSupervisor", () => {
	it.each([
		false,
		true,
	])("resolves current profile budgets when a retained Docker=%s process starts", async (docker) => {
		const t = storageFixture({ docker });
		if (!t.config.kubernetes) throw new Error("Expected Kubernetes config");
		t.config.kubernetes.docker = { worker_runtime_profile: "docker_vm" };
		t.config.worker_runtime_profiles = {
			generic: {
				image: "registry.test/ordinary:1",
				resources: { limits: { cpu: "4", memory: "8Gi" } },
			},
			docker_vm: {
				image: "registry.test/docker:1",
				resources: { requests: { cpu: "4", memory: "16Gi" }, limits: { cpu: "4", memory: "16Gi" } },
			},
		};
		await t.supervisor.spawnWorker(t.process.id);
		expect(t.launch.mock.calls[0]?.[0]).toMatchObject({
			docker,
			image: { reference: docker ? "registry.test/docker:1" : "registry.test/ordinary:1" },
			resources: { cpu: "4", memory: docker ? "16Gi" : "8Gi" },
			...(docker ? { resourceRequests: { cpu: "4", memory: "16Gi" } } : {}),
			volume: { id: "process-pvc" },
		});
	});

	it("sends durable acceptance and replay over IPC despite a post-commit failure", async () => {
		const afterRecord = vi.fn(async () => {
			throw new Error("Hook failed");
		});
		const t = storageFixture({ afterRecord });
		await t.supervisor.spawnWorker(t.process.id);
		const input = t.launch.mock.calls[0]?.[0];
		if (!input) throw new Error("Missing worker launch");
		const lease = t.deps.leases.getByInstance(t.process.id);
		if (!lease?.turnStartRecordId) throw new Error("Missing worker start");
		t.deps.leases.compareAndSetBootstrapReceipt(lease.id, {
			kind: "automatic",
			startRecordId: lease.turnStartRecordId,
			workerLeaseId: lease.id,
			receiptEpoch: "epoch",
			readyAt: new Date().toISOString(),
		});
		class Socket extends EventEmitter {
			readyState = 1;
			sent: unknown[] = [];
			send(data: string) {
				this.sent.push(JSON.parse(data));
			}
			close() {
				this.readyState = 3;
				this.emit("close");
			}
		}
		const socket = new Socket();
		expect(
			t.webSocketIpc.bindSocket({ instanceId: t.process.id, workerId: input.workerId, socket }).ok,
		).toBe(true);
		socket.emit("message", input.env[WORKER_IPC_CONNECT_TOKEN_ENV]);
		try {
			for (let replay = 0; replay < 2; replay++) {
				socket.emit(
					"message",
					serializeMessage(
						createIpcMessage({
							type: "worker.turn_started",
							instanceId: t.process.id,
							workerId: input.workerId,
							messageId: crypto.randomUUID(),
							payload: {
								startRecordId: lease.turnStartRecordId,
								proposedTurnRecordId: "turn-storage",
							},
						}),
					),
				);
				await new Promise<void>((resolve) => setImmediate(resolve));
			}
			expect(socket.sent).toEqual(
				[0, 1].map(() =>
					expect.objectContaining({
						type: "worker.turn_start_accepted",
						instanceId: t.process.id,
						workerId: input.workerId,
						payload: { startRecordId: lease.turnStartRecordId, turnRecordId: "turn-storage" },
					}),
				),
			);
			expect(t.deps.turnRecords.listByInstance(t.process.id)).toMatchObject([
				{ status: "running", attemptNumber: 1 },
			]);
			expect(afterRecord).toHaveBeenCalledTimes(2);
		} finally {
			socket.close();
		}
	});

	it("provisions the resolved size before starting the worker", async () => {
		const t = storageFixture();
		await t.supervisor.spawnWorker(t.process.id);
		expect(t.ensure).toHaveBeenCalledExactlyOnceWith(
			t.process.id,
			{ docker: false, size: "50Gi" },
			expect.anything(),
		);
		expect(t.launch.mock.calls.map(([input]) => input.volume?.id)).toEqual(["process-pvc"]);
	});

	it("fails startup before provisioning or launching for an invalid extension size", async () => {
		const t = storageFixture({ extensionSize: "invalid" });
		await expect(t.supervisor.spawnWorker(t.process.id)).rejects.toThrow(
			"Worker runtime start failed",
		);
		expect(t.ensure).not.toHaveBeenCalled();
		expect(t.launch).not.toHaveBeenCalled();
	});

	it("rejects spawnWorker promptly after durable bootstrap_failed even when post-commit hangs", async () => {
		const afterRecord = vi.fn(() => new Promise<void>(() => {}));
		const t = storageFixture({ afterRecord });
		const startId = t.deps.processes.getById(t.process.id)?.currentExecution?.id;
		if (!startId) throw new Error("Expected start id");
		t.launch.mockRejectedValueOnce(new Error("pod creation failed"));

		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await expect(
				Promise.race([
					t.supervisor.spawnWorker(t.process.id),
					new Promise<never>((_, reject) => {
						timer = setTimeout(
							() => reject(new Error("spawnWorker did not reject promptly")),
							1_500,
						);
					}),
				]),
			).rejects.toThrow("pod creation failed");
		} finally {
			if (timer) clearTimeout(timer);
		}

		expect(afterRecord).toHaveBeenCalledOnce();
		expect(t.deps.turnStarts.getById(startId)?.state).toMatchObject({
			kind: "bootstrap_failed",
			code: "worker_spawn_failed",
		});
	});
});

describe("runtime exit after graceful cleanup", () => {
	it.each([
		{ state: "cleanup", terminal: false, owning: true },
		{ state: "draining", terminal: false, owning: true },
		{ state: "cleanup", terminal: true, owning: true },
		{ state: "cleanup", terminal: false, owning: false },
	] as const)("reconciles exit after $state with terminal=$terminal owning=$owning", async ({
		state,
		terminal,
		owning,
	}) => {
		const t = storageFixture();
		let exit: ((info: WorkerExitInfo) => void) | undefined;
		t.launch.mockImplementation(async ({ instanceId, workerId }) => ({
			instanceId,
			workerId,
			unitId: "worker-pod",
			onExit(listener) {
				exit = listener;
			},
		}));
		await t.supervisor.spawnWorker(t.process.id);
		const input = t.launch.mock.calls[0]?.[0];
		const lease = t.deps.leases.getByInstance(t.process.id);
		if (!input || !lease?.turnStartRecordId) throw new Error("Missing start");
		t.deps.leases.compareAndSetBootstrapReceipt(lease.id, {
			kind: "automatic",
			startRecordId: lease.turnStartRecordId,
			workerLeaseId: lease.id,
			receiptEpoch: "epoch",
			readyAt: new Date().toISOString(),
		});
		class Socket extends EventEmitter {
			readyState = 1;
			send() {}
			close() {
				this.readyState = 3;
				this.emit("close");
			}
		}
		const socket = new Socket();
		expect(
			t.webSocketIpc.bindSocket({ instanceId: t.process.id, workerId: input.workerId, socket }).ok,
		).toBe(true);
		socket.emit("message", input.env[WORKER_IPC_CONNECT_TOKEN_ENV]);
		socket.emit(
			"message",
			serializeMessage(
				createIpcMessage({
					type: "worker.turn_started",
					instanceId: t.process.id,
					workerId: input.workerId,
					messageId: crypto.randomUUID(),
					payload: { startRecordId: lease.turnStartRecordId, proposedTurnRecordId: "turn-storage" },
				}),
			),
		);
		await vi.waitFor(() =>
			expect(t.deps.turnRecords.getById("turn-storage")?.status).toBe("running"),
		);
		if (terminal)
			t.deps.turnRecords.update("turn-storage", {
				status: "succeeded",
				endedAt: new Date().toISOString(),
			});
		const otherLease = !owning
			? t.deps.leases.create({
					instanceId: t.process.id,
					workerId: "other-worker",
					state: "exited",
				})
			: null;
		if (otherLease)
			t.deps.turnRecords.update("turn-storage", { acceptedWorkerLeaseId: otherLease.id });
		t.deps.leases.update(lease.id, { state });
		exit?.({ exitCode: 0, signal: null });
		await vi.waitFor(() => expect(t.deps.leases.getById(lease.id)?.state).toBe("exited"));
		await vi.waitFor(() =>
			expect(t.deps.processes.getById(t.process.id)?.lifecycleStatus).toBe(
				terminal || !owning ? "active" : "error",
			),
		);
		expect(t.deps.turnRecords.getById("turn-storage")).toMatchObject({
			status: terminal ? "succeeded" : owning ? "failed" : "running",
			acceptedWorkerLeaseId: owning ? lease.id : otherLease?.id,
		});
		if (!terminal && owning)
			expect(t.deps.turnRecords.getById("turn-storage")?.errorClass).toBe("infrastructure");
		expect(t.deps.processes.getById(t.process.id)?.selectedTurnId).toBe("start");
	});
});

describe("startup timeout diagnostics", () => {
	it("infers bootstrap phase when connectedAt is set without workspacePreparationStartedAt", async () => {
		const t = storageFixture();
		t.config.workers.startup_timeout = "80ms";
		const inspectFailure = vi.fn(async () => ({
			phase: "unknown" as const,
			providerReason: null,
			retryable: false,
			summary: "Pod Running",
			podPhase: "Running",
		}));
		const deps = t.deps;
		const definition = createFixtureProcess({
			id: "bootstrap_only_process",
			entry: "start",
			turns: { start: createFixtureAutomaticTurn() },
		});
		const processGraphs = createProcessGraphRegistry([definition]);
		const proc = deps.processes.create({
			processId: definition.id,
			selectedTurnId: "start",
			lifecycleStatus: "active",
		});
		const start = createSelectedTurnStart(deps, {
			instanceId: proc.id,
			turnId: "start",
			turnType: "automatic",
			proposedTurnRecordId: "trn-boot-only",
			state: { kind: "starting", start: { kind: "automatic" } },
		});
		let exit: ((info: WorkerExitInfo) => void) | undefined;
		let exited = false;
		const stop = vi.fn(async () => {
			if (!exited) {
				exited = true;
				exit?.({ exitCode: 137, signal: "SIGKILL" });
			}
		});
		const webSocketIpc = createWorkerWebSocketIpcManager();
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
			config: t.config,
			processGraphs,
			processActionRegistry: buildProcessActionRegistry({ processes: processGraphs }),
			ipcHandler,
			runnerRuntime: {
				webSocketIpc,
				volume: {
					ensure: async (instanceId) => ({ instanceId, id: "pvc", mountPath: "/state" }),
					async release() {},
					async deleteProcessResources() {},
				},
				runner: {
					start: async ({ instanceId, workerId }) => ({
						instanceId,
						workerId,
						unitId: "pod-boot",
						onExit(listener) {
							exit = listener;
						},
					}),
					inspectFailure,
					stop,
					async list() {
						return [];
					},
					async adopt() {
						throw new Error("unexpected adoption");
					},
				},
			},
		});
		onTestFinished(() => supervisor.detachAll("test complete"));

		await supervisor.spawnWorker(proc.id);
		const lease = deps.leases.getByInstance(proc.id);
		if (!lease) throw new Error("Expected lease");
		deps.leases.update(lease.id, {
			state: "bootstrapping",
			connectedAt: new Date().toISOString(),
		});

		await vi.waitFor(() => {
			expect(deps.turnStarts.getById(start.id)?.state.kind).toBe("bootstrap_failed");
		});
		const state = deps.turnStarts.getById(start.id)?.state;
		expect(state).toMatchObject({
			kind: "bootstrap_failed",
			diagnostic: {
				phase: "bootstrap",
				providerReason: "startup_timeout",
				retryable: true,
				podPhase: "Running",
			},
		});
	});

	it("does not misclassify a real OOM exit during inspectFailure as startup_timeout", async () => {
		const t = storageFixture();
		t.config.workers.startup_timeout = "60ms";
		const inspectStarted = Promise.withResolvers<void>();
		const releaseInspect = Promise.withResolvers<void>();
		let exit: ((info: WorkerExitInfo) => void) | undefined;
		const stop = vi.fn(async () => {});
		const logger = { info: vi.fn(), warn: vi.fn() };
		const deps = t.deps;
		const definition = createFixtureProcess({
			id: "oom_race_process",
			entry: "start",
			turns: { start: createFixtureAutomaticTurn() },
		});
		const processGraphs = createProcessGraphRegistry([definition]);
		const proc = deps.processes.create({
			processId: definition.id,
			selectedTurnId: "start",
			lifecycleStatus: "active",
		});
		const start = createSelectedTurnStart(deps, {
			instanceId: proc.id,
			turnId: "start",
			turnType: "automatic",
			proposedTurnRecordId: "trn-oom-race",
			state: { kind: "starting", start: { kind: "automatic" } },
		});
		const webSocketIpc = createWorkerWebSocketIpcManager();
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
			config: t.config,
			processGraphs,
			processActionRegistry: buildProcessActionRegistry({ processes: processGraphs }),
			ipcHandler,
			logger,
			runnerRuntime: {
				webSocketIpc,
				volume: {
					ensure: async (instanceId) => ({ instanceId, id: "pvc", mountPath: "/state" }),
					async release() {},
					async deleteProcessResources() {},
				},
				runner: {
					start: async ({ instanceId, workerId }) => ({
						instanceId,
						workerId,
						unitId: "pod-oom",
						onExit(listener) {
							exit = listener;
						},
					}),
					inspectFailure: async () => {
						inspectStarted.resolve();
						await releaseInspect.promise;
						return null;
					},
					stop,
					async list() {
						return [];
					},
					async adopt() {
						throw new Error("unexpected adoption");
					},
				},
			},
		});
		onTestFinished(() => supervisor.detachAll("test complete"));

		await supervisor.spawnWorker(proc.id);
		await inspectStarted.promise;
		// Real OOM kill arrives while inspectFailure() is still running.
		exit?.({ exitCode: 137, signal: "SIGKILL", oomKilled: true });
		await vi.waitFor(() => {
			expect(deps.turnStarts.getById(start.id)?.state.kind).toBe("bootstrap_failed");
		});
		releaseInspect.resolve();
		await new Promise((resolve) => setTimeout(resolve, 25));

		expect(logger.warn).not.toHaveBeenCalledWith(
			expect.objectContaining({ errorCode: "startup_timeout" }),
			"Worker startup failed",
		);
		expect(deps.turnStarts.getById(start.id)?.state).toMatchObject({
			kind: "bootstrap_failed",
			code: "process_oom_killed",
			diagnostic: {
				providerReason: "OOMKilled",
				retryable: false,
			},
		});
	});

	it("calls handle.kill('SIGKILL') promptly after durable bootstrap_failed even when post-commit hangs", async () => {
		const t = storageFixture({
			afterRecord: () => new Promise<void>(() => {}),
		});
		t.config.workers.startup_timeout = "60ms";
		const stop = vi.fn(async () => {});
		const deps = t.deps;
		const definition = createFixtureProcess({
			id: "hanging_post_commit_process",
			entry: "start",
			turns: { start: createFixtureAutomaticTurn() },
		});
		const processGraphs = createProcessGraphRegistry([definition]);
		const proc = deps.processes.create({
			processId: definition.id,
			selectedTurnId: "start",
			lifecycleStatus: "active",
		});
		const start = createSelectedTurnStart(deps, {
			instanceId: proc.id,
			turnId: "start",
			turnType: "automatic",
			proposedTurnRecordId: "trn-hang",
			state: { kind: "starting", start: { kind: "automatic" } },
		});
		const webSocketIpc = createWorkerWebSocketIpcManager();
		let supervisor: ReturnType<typeof createWorkerSupervisor>;
		const commands = createProcessEngine({
			...deps,
			processGraphs,
			processOperations: createProcessOperationCoordinator(),
			getSupervisor: () => supervisor,
			afterRecord: () => new Promise<void>(() => {}),
		});
		const ipcHandler = createIpcHandler({ ...deps, commands, webSocketIpc }, {});
		supervisor = createWorkerSupervisor({
			...deps,
			config: t.config,
			processGraphs,
			processActionRegistry: buildProcessActionRegistry({ processes: processGraphs }),
			ipcHandler,
			runnerRuntime: {
				webSocketIpc,
				volume: {
					ensure: async (instanceId) => ({ instanceId, id: "pvc", mountPath: "/state" }),
					async release() {},
					async deleteProcessResources() {},
				},
				runner: {
					start: async ({ instanceId, workerId }) => ({
						instanceId,
						workerId,
						unitId: "pod-hang",
						onExit() {},
					}),
					stop,
					async list() {
						return [];
					},
					async adopt() {
						throw new Error("unexpected adoption");
					},
				},
			},
		});
		onTestFinished(() => supervisor.detachAll("test complete"));

		await supervisor.spawnWorker(proc.id);
		await vi.waitFor(
			() => {
				expect(deps.turnStarts.getById(start.id)?.state.kind).toBe("bootstrap_failed");
				expect(stop).toHaveBeenCalledOnce();
			},
			{ timeout: 1_500 },
		);
		expect(stop).toHaveBeenCalledWith(expect.objectContaining({ unitId: "pod-hang" }), {
			graceMs: 0,
		});
	});

	it.each([
		{
			label: "timed out",
			error: new Error("Local Docker preflight failed: Docker CLI or daemon is unavailable", {
				cause: new Error("Docker preflight timed out after 500ms"),
			}),
			expectedRetryable: true,
			expectedPhase: "container_start",
			expectedReason: "docker_preflight_timeout",
		},
		{
			label: "deadline expired",
			error: new Error("Local Docker preflight failed: Docker CLI or daemon is unavailable", {
				cause: new Error("Worker startup deadline expired before Docker preflight"),
			}),
			expectedRetryable: true,
			expectedPhase: "container_start",
			expectedReason: "docker_preflight_timeout",
		},
		{
			label: "non-timeout unavailable",
			error: new Error("Local Docker preflight failed: Docker CLI or daemon is unavailable", {
				cause: new Error("Cannot connect to the Docker daemon"),
			}),
			expectedRetryable: false,
			expectedPhase: "unknown",
			expectedReason: "worker_spawn_failed",
		},
		{
			label: "allow_host_docker config error",
			error: new Error("Docker-requiring processes need local_worker.allow_host_docker: true"),
			expectedRetryable: false,
			expectedPhase: "unknown",
			expectedReason: "worker_spawn_failed",
		},
	])("classifies local Docker preflight error ($label) retryable=$expectedRetryable", async ({
		error,
		expectedRetryable,
		expectedPhase,
		expectedReason,
	}) => {
		const t = storageFixture({ docker: true });
		t.config.workers.runner = "local";
		t.launch.mockRejectedValueOnce(error);
		const startId = t.deps.processes.getById(t.process.id)?.currentExecution?.id;
		if (!startId) throw new Error("Expected start id");

		await expect(t.supervisor.spawnWorker(t.process.id)).rejects.toThrow(error.message);

		const state = t.deps.turnStarts.getById(startId)?.state;
		expect(state).toMatchObject({
			kind: "bootstrap_failed",
			code: "worker_spawn_failed",
			diagnostic: {
				phase: expectedPhase,
				providerReason: expectedReason,
				retryable: expectedRetryable,
			},
		});
	});
});
