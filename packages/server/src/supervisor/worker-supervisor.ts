import { randomUUID } from "node:crypto";
import type {
	ProcessInstance,
	WorkerLease,
	WorkerStartupDiagnostic,
	WorkerStartupFailurePhase,
} from "@leitwerk-dev/domain";
import {
	parseResolvedExtensionEntries,
	RUNTIME_EXTENSION_ALLOWED_ROOTS_ENV,
	RUNTIME_EXTENSION_ENTRIES_ENV,
} from "@leitwerk-dev/extension-runtime";
import { parseDurationMs } from "@leitwerk-dev/process-sdk";
import type { PiResourceBundle } from "@leitwerk-dev/worker-protocol";
import {
	type InputDelivery,
	type IpcEnvelope,
	type ServerToWorkerMessage,
	WORKER_ID_ENV,
	WORKER_INSTANCE_ID_ENV,
	WORKER_IPC_CONNECT_TOKEN_ENV,
	WORKER_IPC_RECONNECT_ENV,
	WORKER_IPC_SERVER_URL_ENV,
	WORKER_SERVER_EPOCH_ENV,
	WORKER_SNAPSHOT_TOKEN_ENV,
	type WorkerHelloPayload,
	type WorkerQuestionResponsePayload,
} from "@leitwerk-dev/worker-protocol";
import type { LeitwerkConfig } from "../config/config-types.js";
import type { RepositoryBundle } from "../db/repositories.js";
import type { LaunchCoordinator } from "../launch-coordinator.js";
import type { ProcessActionRegistry } from "../process-action-registry.js";
import { getProcessTurnGraph, type ProcessGraphRegistry } from "../process-graph.js";
import type { ServerProcessModelPolicy } from "../process-model-policy/index.js";
import { resolveProcessStorageSize } from "../process-storage-size.js";
import {
	boundedKubernetesDiagnostic,
	sanitizeExceptionClass,
} from "../worker-runners/kubernetes-manifests.js";
import type {
	ProcessVolume,
	WorkerExitInfo,
	WorkerRunner,
	WorkerRuntimeFailureSnapshot,
	WorkerUnit,
} from "../worker-runners/types.js";
import { WorkerStartDiagnosticError } from "../worker-runners/types.js";
import {
	buildRuntimeProfileSelectionInput,
	selectWorkerRuntimeProfile,
} from "../worker-runtime-profile-selection.js";
import type { Broadcaster } from "../ws/broadcast.js";
import { createWorkerAdoptionCoordinator } from "./adoption/worker-adoption-coordinator.js";
import { type createIpcHandler, createServerObservedWorkerFailedMessage } from "./ipc-handler.js";
import { createStartupObserver } from "./startup-observer.js";
import { createWorkerCapacityQueue } from "./worker-capacity-queue.js";
import {
	type ApplyWorkerLeaseObservationResult,
	applyWorkerLeaseObservation,
	recordWorkerLifecycleEvent,
} from "./worker-lease-observer.js";
import {
	checkWorkerApiCompatibility,
	decideIdleWorkerStop,
	resolveAcceptedTurnStartReplay,
} from "./worker-lifecycle-policies.js";
import { createWorkerShutdownController } from "./worker-shutdown-controller.js";
import {
	createWorkerStartPayloadBuilder,
	type WorkerStartPayloadBuilderDeps,
} from "./worker-start-payload-builder.js";
import { resolveWorkerPiAgentDir } from "./worker-storage-layout.js";
import {
	createWorkerUnitReclaimer,
	type WorkerUnitCleanupLogger,
} from "./worker-unit-reclaimer.js";
import {
	createWorkerConnectToken,
	createWorkerMessage,
	hashWorkerConnectToken,
	type ServerToWorkerMessageBody,
	WorkerOutboundBufferOverflowError,
	type WorkerWebSocketIpcManager,
} from "./worker-websocket-ipc.js";

/** @internal */
export interface SupervisorDeps
	extends Pick<
		RepositoryBundle,
		"leases" | "processes" | "projects" | "inputs" | "turnRecords" | "turnStarts" | "events"
	> {
	startupObservations?: RepositoryBundle["startupObservations"];
	executionInspections?: RepositoryBundle["executionInspections"];
	mappedRuns?: RepositoryBundle["mappedRuns"];
	config: LeitwerkConfig;
	getLaunchCoordinator?: () => LaunchCoordinator | undefined;
	processGraphs: ProcessGraphRegistry;
	processActionRegistry: ProcessActionRegistry;
	processModelPolicy: ServerProcessModelPolicy;
	ipcHandler: ReturnType<typeof createIpcHandler>;
	broadcaster: Broadcaster;
	runnerRuntime: {
		/** @internal */
		runner: WorkerRunner;
		/** @internal */
		volume?: ProcessVolume;
		/** @internal */
		webSocketIpc: WorkerWebSocketIpcManager;
	};
	resolvedExtensionEntriesJson?: string;
	serverEpoch?: string;
	logger?: WorkerUnitCleanupLogger;
	resolveResourceBundle?: (digest: string) => PiResourceBundle | null;
	resolveRepositoryCredentials?: WorkerStartPayloadBuilderDeps["resolveRepositoryCredentials"];
	integrationTools?: WorkerStartPayloadBuilderDeps["integrationTools"];
	resolveCredential?: WorkerStartPayloadBuilderDeps["resolveCredential"];
}

/** @public */
export interface WorkerHandle {
	/** @internal */
	workerId: string;
	/** @internal */
	instanceId: string;
	/** Runtime-specific handle id when known; used to distinguish duplicate units during adoption scans. @internal */
	unitId?: string;
	/** @internal */
	namespace?: string;
	/** @internal */
	send(message: ServerToWorkerMessage): void;
	/** @internal */
	kill(signal?: NodeJS.Signals | number): void;
	/** Stops the physical runtime and rejects if disappearance cannot be confirmed. @internal */
	killAndWait?(signal?: NodeJS.Signals | number): Promise<void>;
	/** @internal */
	detach(reason: string): void;
	/** @internal */
	onceExit(listener: () => void): void;
}

interface RunnerWorkerStartOptions {
	instanceId: string;
	workerId: string;
	startupDeadlineMs: number;
	resolvedExtensionEntriesJson?: string;
	snapshotToken?: string;
	onRuntimeExit(): void;
}

/** @public */
export interface WorkerSupervisor {
	/** Returns undefined when accepted into the capacity queue. @internal */
	spawnWorker(instanceId: string): Promise<WorkerHandle | undefined>;
	/** @internal */
	stopWorker(instanceId: string, reason: string): Promise<void>;
	/** @internal */
	abortTurn(instanceId: string, reason: string): void;
	/** @internal */
	deliverInputs(instanceId: string, inputs: InputDelivery[]): void;
	/** @internal */
	reconcileAcceptedTurnStart(instanceId: string, workerId: string): boolean;
	/** @internal */
	questionResponse(
		instanceId: string,
		workerId: string,
		payload: WorkerQuestionResponsePayload,
	): void;
	getWorker(instanceId: string): WorkerHandle | undefined;
	/** @internal */
	isAdoptionPending(instanceId: string): boolean;
	/** @internal */
	adoptRegisteredWorkers(): Promise<void>;
	/** @internal */
	detachAll(reason: string): Promise<void>;
	shutdownAll(reason: string): Promise<void>;
}

function isLiveWorkerLease(lease: WorkerLease | null, workerId: string): lease is WorkerLease {
	return (
		lease?.workerId === workerId &&
		!["draining", "cleanup", "failed", "exited"].includes(lease.state)
	);
}

const STARTUP_FAILURE_PERSIST_TIMEOUT_MS = 5_000;

function isLocalDockerPreflightTimeout(error: unknown): boolean {
	if (!(error instanceof Error) || !error.message.startsWith("Local Docker preflight failed")) {
		return false;
	}
	let current: unknown = error.cause;
	for (let depth = 0; depth < 3 && current !== undefined && current !== null; depth += 1) {
		if (typeof current === "object") {
			if ("killed" in current && current.killed === true) return true;
			if ("code" in current && current.code === "ETIMEDOUT") return true;
			if ("name" in current && current.name === "AbortError") return true;
			if (
				"message" in current &&
				typeof current.message === "string" &&
				/\b(timed out|deadline expired)\b/i.test(current.message)
			) {
				return true;
			}
			current = "cause" in current ? current.cause : undefined;
		} else if (typeof current === "string") {
			return /\b(timed out|deadline expired|ETIMEDOUT)\b/i.test(current);
		} else {
			break;
		}
	}
	return false;
}

function generateWorkerId(): string {
	const ts = Date.now().toString(36);
	const rand = Math.random().toString(36).slice(2, 10);
	return `wkr_${ts}${rand}`;
}

/** @internal */
export function createWorkerSupervisor(deps: SupervisorDeps): WorkerSupervisor {
	const workers = new Map<string, WorkerHandle>();
	const startupTimers = new Map<string, ReturnType<typeof setTimeout>>();
	const startupTimedOutWorkers = new Set<string>();
	const idleStopTimers = new Map<string, ReturnType<typeof setTimeout>>();
	const pendingCleanup = new Map<string, () => void>();
	const runnerRuntime = deps.runnerRuntime;
	const unitReclaimer = createWorkerUnitReclaimer({
		runner: runnerRuntime.runner,
		logger: deps.logger,
	});

	function sendToCurrentWorker(
		instanceId: string,
		workerId: string,
		message: ServerToWorkerMessageBody,
	): void {
		const worker = workers.get(instanceId);
		if (!worker || worker.workerId !== workerId) return;
		worker.send(createWorkerMessage(instanceId, workerId, message));
	}
	const startPayloadBuilder = createWorkerStartPayloadBuilder(deps);
	const serverEpoch = deps.serverEpoch ?? `epoch_${Date.now().toString(36)}`;
	const startupTimeoutMs = parseDurationMs(deps.config.workers.startup_timeout, 30_000);
	const startupDiagnosticMarginMs = Math.min(5_000, Math.max(1, Math.floor(startupTimeoutMs / 2)));
	const idleWorkerTtlMs = parseDurationMs(deps.config.workers.idle_worker_ttl, 0);
	let adoptionCoordinator: ReturnType<typeof createWorkerAdoptionCoordinator>;

	function observeWorkerLease(
		instanceId: string,
		workerId: string,
		observation: Parameters<typeof applyWorkerLeaseObservation>[1]["observation"],
		reason?: string,
	): ApplyWorkerLeaseObservationResult {
		const process = observation === "spawn_requested" ? deps.processes.getById(instanceId) : null;
		const result = applyWorkerLeaseObservation(
			{ leases: deps.leases, broadcaster: deps.broadcaster },
			{
				instanceId,
				workerId,
				observation,
				reason,
				turnStartRecordId:
					process?.currentExecution?.kind === "worker_start" ? process.currentExecution.id : null,
			},
		);
		if (result.kind === "applied") deps.getLaunchCoordinator?.()?.refresh(instanceId);
		return result;
	}

	function safeGetLeaseByInstance(instanceId: string) {
		try {
			return deps.leases.getByInstance(instanceId);
		} catch {
			return null;
		}
	}

	function safeGetProcessById(instanceId: string) {
		try {
			return deps.processes.getById(instanceId);
		} catch {
			return null;
		}
	}

	function requireAppliedWorkerLeaseObservation(
		instanceId: string,
		workerId: string,
		observation: Parameters<typeof applyWorkerLeaseObservation>[1]["observation"],
		reason?: string,
	): void {
		const result = observeWorkerLease(instanceId, workerId, observation, reason);
		if (result.kind === "applied") {
			return;
		}
		const detail =
			result.kind === "ignored"
				? result.reason
				: result.kind === "invalid"
					? result.transition.message
					: result.transition.reason;
		throw new Error(
			`Failed to apply worker lease observation '${observation}' for process ${instanceId} worker ${workerId}: ${detail}`,
		);
	}

	function clearStartupTimer(instanceId: string): void {
		clearTimeout(startupTimers.get(instanceId));
		startupTimers.delete(instanceId);
	}

	function clearIdleStopTimer(instanceId: string): void {
		clearTimeout(idleStopTimers.get(instanceId));
		idleStopTimers.delete(instanceId);
	}

	function selectedTurnForProcess(instanceId: string) {
		const process = safeGetProcessById(instanceId);
		if (!process?.selectedTurnId) {
			return { process, selectedTurn: null };
		}
		return {
			process,
			selectedTurn: getProcessTurnGraph(
				deps.processGraphs,
				process.processId,
				process.selectedTurnId,
			),
		};
	}

	function scheduleIdleStopIfEligible(instanceId: string, workerId: string): void {
		clearIdleStopTimer(instanceId);
		if (idleWorkerTtlMs <= 0) {
			return;
		}
		const timer = setTimeout(() => {
			idleStopTimers.delete(instanceId);
			const { process, selectedTurn } = selectedTurnForProcess(instanceId);
			const decision = decideIdleWorkerStop({
				idleTtlMs: idleWorkerTtlMs,
				hasWorkerHandle: workers.get(instanceId)?.workerId === workerId,
				lease: safeGetLeaseByInstance(instanceId),
				workerId,
				process,
				selectedTurn,
				unconsumedInputs: deps.inputs.listUnconsumed(instanceId),
			});
			if (!decision.shouldStop) {
				return;
			}
			void shutdownController.stopWorker(instanceId, "idle_worker_ttl");
		}, idleWorkerTtlMs);
		idleStopTimers.set(instanceId, timer);
	}

	function timedOutWorkerKey(instanceId: string, workerId: string): string {
		return `${instanceId}/${workerId}`;
	}

	function inferPhaseFromLeaseAndSnapshot(
		lease: WorkerLease | null,
		snapshot: WorkerRuntimeFailureSnapshot | null | undefined,
		fallback: WorkerStartupFailurePhase,
	): WorkerStartupFailurePhase {
		if (snapshot && snapshot.phase !== "unknown") {
			return snapshot.phase;
		}
		if (lease?.workspacePreparationStartedAt) return "workspace_preparation";
		if (lease?.connectedAt) return "bootstrap";
		return fallback;
	}

	function resolveStartRecordId(instanceId: string, lease: WorkerLease | null): string {
		const process = safeGetProcessById(instanceId);
		if (process?.currentExecution?.kind === "worker_start") {
			return process.currentExecution.id;
		}
		return lease?.turnStartRecordId ?? "";
	}

	function logStartupFailure(
		instanceId: string,
		errorCode: string,
		diagnostic: WorkerStartupDiagnostic,
	): void {
		deps.logger?.warn?.(
			{
				instanceId,
				errorCode,
				correlationId: diagnostic.correlationId,
				phase: diagnostic.phase,
				providerReason: diagnostic.providerReason,
				exceptionClass: diagnostic.exceptionClass,
				retryable: diagnostic.retryable,
				workerId: diagnostic.workerId,
				workerLeaseId: diagnostic.workerLeaseId,
				startRecordId: diagnostic.startRecordId,
				...(diagnostic.podPhase ? { podPhase: diagnostic.podPhase } : {}),
				...(diagnostic.pvcPhase ? { pvcPhase: diagnostic.pvcPhase } : {}),
				summary: diagnostic.summary,
			},
			"Worker startup failed",
		);
	}

	function buildStartupDiagnosticFromRuntime(args: {
		instanceId: string;
		workerId: string;
		lease: WorkerLease | null;
		snapshot?: WorkerRuntimeFailureSnapshot | null;
		fallbackPhase: WorkerStartupFailurePhase;
		summary: string;
		defaultRetryable: boolean;
		providerReason?: string | null;
		exceptionClass?: string | null;
		oomKilled?: boolean;
	}): WorkerStartupDiagnostic {
		const snapshot = args.snapshot ?? undefined;
		const phase = inferPhaseFromLeaseAndSnapshot(args.lease, snapshot, args.fallbackPhase);
		const retryable = args.oomKilled
			? false
			: snapshot && (snapshot.phase !== "unknown" || snapshot.providerReason !== null)
				? snapshot.retryable
				: args.defaultRetryable;
		const providerReason = args.oomKilled
			? "OOMKilled"
			: (snapshot?.providerReason ?? args.providerReason ?? null);
		return {
			phase,
			exceptionClass: args.exceptionClass ?? null,
			providerReason,
			retryable,
			workerId: args.workerId,
			workerLeaseId: args.lease?.id ?? null,
			startRecordId: resolveStartRecordId(args.instanceId, args.lease),
			correlationId: randomUUID(),
			failedAt: new Date().toISOString(),
			summary: args.summary,
			...(snapshot?.podPhase ? { podPhase: snapshot.podPhase } : {}),
			...(snapshot?.podConditions?.length ? { podConditions: snapshot.podConditions } : {}),
			...(snapshot?.containerStates?.length ? { containerStates: snapshot.containerStates } : {}),
			...(snapshot?.pvcPhase ? { pvcPhase: snapshot.pvcPhase } : {}),
			...(snapshot?.kubernetesEvents?.length
				? { kubernetesEvents: snapshot.kubernetesEvents }
				: {}),
		};
	}

	function startWorkerStartupTimer(
		instanceId: string,
		handle: WorkerHandle,
		startupDeadlineMs: number,
	): void {
		const timer = setTimeout(
			() => {
				clearStartupTimer(instanceId);
				void (async () => {
					let shouldKill = false;
					try {
						let snapshot: WorkerRuntimeFailureSnapshot | null = null;
						if (handle.unitId && runnerRuntime.runner.inspectFailure) {
							try {
								snapshot = await runnerRuntime.runner.inspectFailure(
									{
										instanceId,
										workerId: handle.workerId,
										unitId: handle.unitId,
										...(handle.namespace ? { namespace: handle.namespace } : {}),
									},
									{ signal: AbortSignal.timeout(2_500) },
								);
							} catch (error) {
								deps.logger?.warn?.(
									{
										instanceId,
										workerId: handle.workerId,
										exceptionClass: sanitizeExceptionClass(error),
										message: boundedKubernetesDiagnostic(
											error instanceof Error ? error.message : String(error),
										),
									},
									"Failed to inspect runtime diagnostics before startup timeout cleanup",
								);
							}
						}
						if (
							workers.get(instanceId)?.workerId !== handle.workerId ||
							!isLeaseStillBootstrapping(instanceId, handle.workerId)
						) {
							return;
						}
						shouldKill = true;
						startupTimedOutWorkers.add(timedOutWorkerKey(instanceId, handle.workerId));
						const lease = safeGetLeaseByInstance(instanceId);
						const detail = snapshot?.summary ? `: ${snapshot.summary}` : "";
						const message = `Worker startup timed out after ${startupTimeoutMs}ms${detail}`;
						const diagnostic = buildStartupDiagnosticFromRuntime({
							instanceId,
							workerId: handle.workerId,
							lease,
							snapshot,
							fallbackPhase: "worker_connect",
							summary: message,
							defaultRetryable: true,
							providerReason: "startup_timeout",
						});
						logStartupFailure(instanceId, "startup_timeout", diagnostic);
						let persistTimer: ReturnType<typeof setTimeout> | undefined;
						try {
							await Promise.race([
								emitServerObservedWorkerFailureAndWait(
									instanceId,
									handle.workerId,
									{
										errorCode: "startup_timeout",
										message,
										errorClass: "infrastructure",
										diagnostic,
									},
									{ awaitDurableOnly: true },
								),
								new Promise<void>((resolve) => {
									persistTimer = setTimeout(resolve, STARTUP_FAILURE_PERSIST_TIMEOUT_MS);
									persistTimer.unref?.();
								}),
							]);
						} finally {
							if (persistTimer) clearTimeout(persistTimer);
						}
					} catch {
						// Best-effort diagnostic persistence must never block Pod cleanup.
					} finally {
						if (shouldKill) {
							handle.kill("SIGKILL");
						}
					}
				})();
			},
			Math.max(0, startupDeadlineMs - Date.now()),
		);
		startupTimers.set(instanceId, timer);
	}

	function createServerFailureEnvelope(
		instanceId: string,
		workerId: string,
		payload: {
			errorCode: string;
			message: string;
			errorClass?: string;
			selectedTurnId?: string | null;
			diagnostic?: WorkerStartupDiagnostic;
		},
	) {
		return createServerObservedWorkerFailedMessage({
			instanceId,
			workerId,
			state: safeGetLeaseByInstance(instanceId)?.state ?? "absent",
			errorCode: payload.errorCode,
			message: payload.message,
			errorClass: payload.errorClass,
			selectedTurnId:
				payload.selectedTurnId ?? safeGetProcessById(instanceId)?.selectedTurnId ?? null,
			...(payload.diagnostic ? { diagnostic: payload.diagnostic } : {}),
		});
	}

	function emitServerObservedWorkerFailure(
		instanceId: string,
		workerId: string,
		payload: {
			errorCode: string;
			message: string;
			errorClass?: string;
			selectedTurnId?: string | null;
			diagnostic?: WorkerStartupDiagnostic;
		},
	): void {
		try {
			routeEnvelope(createServerFailureEnvelope(instanceId, workerId, payload), instanceId);
		} catch {
			// During shutdown, late runtime events can arrive after the DB is closed.
		}
	}

	async function emitServerObservedWorkerFailureAndWait(
		instanceId: string,
		workerId: string,
		payload: {
			errorCode: string;
			message: string;
			errorClass?: string;
			selectedTurnId?: string | null;
			diagnostic?: WorkerStartupDiagnostic;
		},
		options?: { awaitDurableOnly?: boolean },
	): Promise<void> {
		try {
			await deps.ipcHandler.handleWorkerFailed(
				createServerFailureEnvelope(instanceId, workerId, payload),
				{
					skipWorkerStop: true,
					...(options?.awaitDurableOnly ? { awaitDurableOnly: true } : {}),
				},
			);
		} catch {
			// During shutdown, late runtime events can arrive after the DB is closed.
		}
	}

	function failWorkerForInvalidProcessState(
		instanceId: string,
		handle: WorkerHandle,
		error: unknown,
	): void {
		const message = error instanceof Error ? error.message : String(error);
		clearStartupTimer(instanceId);
		emitServerObservedWorkerFailure(instanceId, handle.workerId, {
			errorCode: "invalid_process_state",
			message,
			errorClass: "infrastructure",
		});
		handle.kill("SIGKILL");
	}

	function sendInputBatch(
		instanceId: string,
		handle: WorkerHandle,
		inputs: InputDelivery[],
	): boolean {
		if (inputs.length === 0) {
			return false;
		}
		handle.send(
			createWorkerMessage(instanceId, handle.workerId, {
				type: "input.batch",
				payload: { inputs },
			}),
		);
		return true;
	}

	function isLeaseStillBootstrapping(instanceId: string, workerId: string): boolean {
		const lease = safeGetLeaseByInstance(instanceId);
		return (
			lease?.workerId === workerId &&
			(lease.state === "spawning" || lease.state === "bootstrapping")
		);
	}

	function reconcileAcceptedTurnStart(instanceId: string, workerId: string): boolean {
		if (workers.get(instanceId)?.workerId !== workerId) return false;
		const replay = resolveAcceptedTurnStartReplay(deps, instanceId, workerId);
		if (!replay) return false;
		sendToCurrentWorker(instanceId, workerId, {
			type: "worker.turn_start_accepted",
			payload: replay,
		});
		return true;
	}

	function routeEnvelope(envelope: IpcEnvelope, instanceId: string): void {
		const currentHandle = workers.get(instanceId);
		if (
			envelope.instanceId !== instanceId ||
			(currentHandle && envelope.workerId !== currentHandle.workerId)
		) {
			if (currentHandle) {
				emitServerObservedWorkerFailure(instanceId, currentHandle.workerId, {
					errorCode: "invalid_worker_identity",
					message: "Worker emitted IPC for a different process or worker id",
					errorClass: "infrastructure",
				});
				currentHandle.kill("SIGKILL");
			}
			return;
		}
		deps.ipcHandler.handleMessage(envelope);
		if (envelope.type === "worker.hello") {
			const handle = workers.get(instanceId);
			const compatibility = checkWorkerApiCompatibility(
				envelope.payload as WorkerHelloPayload,
				undefined,
				{
					requireApiVersion: deps.config.workers.runner !== "local",
				},
			);
			if (!compatibility.ok) {
				if (handle) {
					emitServerObservedWorkerFailure(instanceId, handle.workerId, {
						errorCode: "incompatible_worker_api_version",
						message: compatibility.error ?? "Worker API version is incompatible with this server",
						errorClass: "infrastructure",
					});
					handle.kill("SIGKILL");
				}
				return;
			}
			const lease = deps.leases.getByInstance(instanceId);
			if (
				handle &&
				handle.workerId === envelope.workerId &&
				lease &&
				lease.workerId === envelope.workerId &&
				lease.state === "bootstrapping"
			) {
				try {
					const startMessage = startPayloadBuilder.buildStartMessage(instanceId, handle.workerId);
					if (startMessage) {
						handle.send(startMessage);
					}
				} catch (error) {
					failWorkerForInvalidProcessState(instanceId, handle, error);
				}
			}
		}
		if (envelope.type === "worker.heartbeat") {
			adoptionCoordinator.onHeartbeat(instanceId, envelope.workerId, envelope.payload);
			const reportedState =
				typeof envelope.payload === "object" &&
				envelope.payload !== null &&
				"state" in envelope.payload
					? envelope.payload.state
					: null;
			if (reportedState === "idle") {
				reconcileAcceptedTurnStart(instanceId, envelope.workerId);
			}
		}
		if (envelope.type === "worker.ready") {
			adoptionCoordinator.onWorkerReady(instanceId);
			clearStartupTimer(instanceId);
			scheduleIdleStopIfEligible(instanceId, envelope.workerId);
		}
		if (envelope.type === "worker.state") {
			const nextState =
				typeof envelope.payload === "object" && envelope.payload !== null
					? (envelope.payload as { to?: unknown }).to
					: null;
			if (nextState === "idle") {
				scheduleIdleStopIfEligible(instanceId, envelope.workerId);
			} else if (nextState === "busy" || nextState === "draining") {
				clearIdleStopTimer(instanceId);
			}
		}
		if (envelope.type === "worker.cleanup_completed") {
			const resolve = pendingCleanup.get(instanceId);
			if (resolve) {
				pendingCleanup.delete(instanceId);
				resolve();
			}
		}
	}

	function finalizeLeaseExit(instanceId: string, workerId: string): void {
		try {
			observeWorkerLease(instanceId, workerId, "process_exited", "process_exit");
		} catch {
			// Ignore late process-exit notifications after shutdown has already closed storage.
		}
	}

	const shutdownController = createWorkerShutdownController({
		config: deps.config,
		workers,
		pendingCleanup,
		observeWorkerLease,
		getLeaseByInstance: safeGetLeaseByInstance,
	});

	function handleProcessError(instanceId: string, workerId: string, error: unknown): void {
		clearStartupTimer(instanceId);
		clearIdleStopTimer(instanceId);
		const leaseBeforeError = safeGetLeaseByInstance(instanceId);
		const shouldStopWorker = error instanceof WorkerOutboundBufferOverflowError;
		if (isLiveWorkerLease(leaseBeforeError, workerId)) {
			const errorMessage = error instanceof Error ? error.message : String(error);
			const startupTimedOut = startupTimedOutWorkers.delete(
				timedOutWorkerKey(instanceId, workerId),
			);
			const failedBeforeBootstrap =
				leaseBeforeError.state === "spawning" || leaseBeforeError.state === "bootstrapping";
			emitServerObservedWorkerFailure(instanceId, workerId, {
				errorCode: shouldStopWorker
					? "worker_websocket_outbound_buffer_overflow"
					: startupTimedOut
						? "startup_timeout"
						: failedBeforeBootstrap
							? "spawn_error"
							: "process_error",
				message: startupTimedOut
					? `Worker startup timed out after ${startupTimeoutMs}ms: ${errorMessage}`
					: failedBeforeBootstrap
						? `Worker process error before bootstrap completed: ${errorMessage}`
						: `Worker process error: ${errorMessage}`,
				errorClass: "infrastructure",
			});
		}
		if (shouldStopWorker) {
			const handle = workers.get(instanceId);
			if (handle?.workerId === workerId) {
				handle.kill("SIGKILL");
			}
		}
	}

	function formatWorkerExitDiagnostics(info?: WorkerExitInfo): string {
		if (!info) return "";
		const parts: string[] = [];
		if (info.exitCode !== null) parts.push(`exitCode=${info.exitCode}`);
		if (info.signal) parts.push(`signal=${info.signal}`);
		if (info.oomKilled) parts.push("oomKilled=true");
		if (info.reason) parts.push(`reason=${info.reason}`);
		return parts.length > 0 ? ` (${parts.join(", ")})` : "";
	}

	function handleProcessExit(instanceId: string, workerId: string, info?: WorkerExitInfo): void {
		clearStartupTimer(instanceId);
		clearIdleStopTimer(instanceId);
		adoptionCoordinator.clear(instanceId);
		pendingCleanup.delete(instanceId);
		const leaseBeforeExit = safeGetLeaseByInstance(instanceId);
		const startupTimedOut = startupTimedOutWorkers.delete(timedOutWorkerKey(instanceId, workerId));
		// Graceful runtime termination may report cleanup before the exit arrives.
		// Cleanup alone does not complete an accepted turn's durable outcome.
		const processBeforeExit = safeGetProcessById(instanceId);
		const startBeforeExit =
			processBeforeExit?.currentExecution?.kind === "worker_start"
				? deps.turnStarts.getById(processBeforeExit.currentExecution.id)
				: null;
		const acceptedTurnBeforeExit =
			startBeforeExit?.state.kind === "accepted"
				? deps.turnRecords.getById(startBeforeExit.state.turnRecordId)
				: null;
		const unfinishedOwningTurn =
			leaseBeforeExit?.workerId === workerId &&
			["draining", "cleanup"].includes(leaseBeforeExit.state) &&
			processBeforeExit?.lifecycleStatus === "active" &&
			startBeforeExit?.state.kind === "accepted" &&
			startBeforeExit.state.acceptedWorkerLeaseId === leaseBeforeExit.id &&
			startBeforeExit.instanceId === instanceId &&
			acceptedTurnBeforeExit?.instanceId === instanceId &&
			acceptedTurnBeforeExit.turnStartRecordId === startBeforeExit.id &&
			acceptedTurnBeforeExit.acceptedWorkerLeaseId === leaseBeforeExit.id &&
			acceptedTurnBeforeExit.status === "running";
		if (isLiveWorkerLease(leaseBeforeExit, workerId) || unfinishedOwningTurn) {
			const diagnostics = formatWorkerExitDiagnostics(info);
			const errorCode = startupTimedOut
				? "startup_timeout"
				: info?.oomKilled
					? "process_oom_killed"
					: "process_exited";
			const failedBeforeBootstrap =
				leaseBeforeExit?.state === "spawning" || leaseBeforeExit?.state === "bootstrapping";
			const message = startupTimedOut
				? `Worker startup timed out after ${startupTimeoutMs}ms${diagnostics}`
				: failedBeforeBootstrap
					? `Worker exited before bootstrap completed${diagnostics}`
					: `Worker exited unexpectedly${diagnostics}`;
			const diagnostic =
				failedBeforeBootstrap || startupTimedOut
					? buildStartupDiagnosticFromRuntime({
							instanceId,
							workerId,
							lease: leaseBeforeExit,
							snapshot: info?.runtimeDiagnostic,
							fallbackPhase: "container_start",
							summary: info?.runtimeDiagnostic?.summary
								? `${message} — ${info.runtimeDiagnostic.summary}`
								: message,
							defaultRetryable: !info?.oomKilled,
							providerReason: info?.oomKilled
								? "OOMKilled"
								: (info?.runtimeDiagnostic?.providerReason ?? errorCode),
							oomKilled: info?.oomKilled,
						})
					: undefined;
			if (diagnostic) {
				logStartupFailure(instanceId, errorCode, diagnostic);
			}
			emitServerObservedWorkerFailure(instanceId, workerId, {
				errorCode,
				message,
				errorClass: "infrastructure",
				...(diagnostic ? { diagnostic } : {}),
			});
		}
		workers.delete(instanceId);
		finalizeLeaseExit(instanceId, workerId);
		capacityQueue.wake();
	}

	function createRunnerHandle(input: {
		unit: WorkerUnit;
		unregister(reason: string): void;
		onRuntimeExit?: () => void;
	}): WorkerHandle {
		const exitListeners: Array<() => void> = [];
		unitReclaimer.observeExit(input.unit, (info) => {
			input.unregister("runtime_exit");
			handleProcessExit(input.unit.instanceId, input.unit.workerId, info);
			input.onRuntimeExit?.();
			for (const listener of exitListeners.splice(0)) listener();
		});
		return {
			instanceId: input.unit.instanceId,
			workerId: input.unit.workerId,
			unitId: input.unit.unitId,
			namespace: input.unit.namespace,
			send(message) {
				runnerRuntime.webSocketIpc.send(input.unit.instanceId, input.unit.workerId, message);
			},
			kill(signal?: NodeJS.Signals | number) {
				input.unregister("process_killed");
				void runnerRuntime.runner
					.stop(input.unit, { graceMs: signal === "SIGTERM" ? 1000 : 0 })
					.catch((error) => handleProcessError(input.unit.instanceId, input.unit.workerId, error));
			},
			async killAndWait(signal?: NodeJS.Signals | number) {
				input.unregister("process_killed");
				await runnerRuntime.runner.stop(input.unit, {
					graceMs: signal === "SIGTERM" ? 1000 : 0,
				});
			},
			detach(reason: string) {
				input.unregister(reason);
			},
			onceExit(listener) {
				exitListeners.push(listener);
			},
		};
	}

	function resolveRunnerStartSelection(process: ProcessInstance) {
		if (deps.config.workers.runner === "local") {
			return {
				selection: {
					ok: true as const,
					runtimeProfile: "local",
					image: { reference: "local" },
				},
				profile: undefined,
			};
		}
		const selection = selectWorkerRuntimeProfile(
			buildRuntimeProfileSelectionInput({
				config: deps.config,
				processId: process.processId,
				componentKeys: deps.projects.listByInstance(process.id).map((project) => project.key),
				docker: deps.processGraphs.get(process.processId)?.runtime?.docker === true,
			}),
		);
		if (!selection.ok) {
			throw new WorkerStartDiagnosticError(selection.error, undefined, {
				phase: "runtime_profile_selection",
				exceptionClass: "WorkerStartDiagnosticError",
				providerReason: "invalid_runtime_profile",
				retryable: false,
			});
		}
		const profile = deps.config.worker_runtime_profiles?.[selection.runtimeProfile];
		return { selection, profile };
	}

	function runnerServerUrl(): string {
		if (deps.config.workers.runner === "kubernetes") {
			return deps.config.kubernetes?.server_url ?? deps.config.server.base_url;
		}
		if (deps.config.workers.runner === "docker") {
			return deps.config.docker?.server_url ?? deps.config.server.base_url;
		}
		return deps.config.server.base_url;
	}

	async function startRunnerWorker(
		options: RunnerWorkerStartOptions,
		connect: { token: string; unregister(reason: string): void },
	): Promise<WorkerHandle> {
		const process = deps.processes.getById(options.instanceId);
		if (!process) throw new Error(`Cannot start worker for missing process ${options.instanceId}`);
		const { selection, profile } = resolveRunnerStartSelection(process);
		const docker = deps.processGraphs.get(process.processId)?.runtime?.docker === true;
		const resourceLimits =
			profile?.resources?.limits ??
			(profile?.resources
				? { cpu: profile.resources.cpu, memory: profile.resources.memory }
				: undefined);
		const observer = createStartupObserver(
			deps,
			options.instanceId,
			options.workerId,
			options.startupDeadlineMs,
		);
		const volume = await runnerRuntime.volume?.ensure(
			options.instanceId,
			{
				docker,
				size: resolveProcessStorageSize({
					config: deps.config,
					process,
					definition: deps.processGraphs.get(process.processId),
					projects: deps.projects.listByInstance(options.instanceId),
				}),
			},
			observer,
		);
		const serverUrl = runnerServerUrl();
		const env: Record<string, string> = {
			[WORKER_INSTANCE_ID_ENV]: options.instanceId,
			[WORKER_ID_ENV]: options.workerId,
			[WORKER_IPC_SERVER_URL_ENV]: serverUrl,
			[WORKER_IPC_CONNECT_TOKEN_ENV]: connect.token,
			[WORKER_IPC_RECONNECT_ENV]: "1",
			[WORKER_SERVER_EPOCH_ENV]: serverEpoch,
			PI_CODING_AGENT_DIR: resolveWorkerPiAgentDir(deps.config, volume?.mountPath),
			LEITWERK_WORKER_STARTUP_TIMEOUT_MS: String(startupTimeoutMs),
			LEITWERK_WORKER_STARTUP_DEADLINE_MS: String(
				options.startupDeadlineMs - startupDiagnosticMarginMs,
			),
		};
		if (options.snapshotToken) env[WORKER_SNAPSHOT_TOKEN_ENV] = options.snapshotToken;
		if (options.resolvedExtensionEntriesJson) {
			env[RUNTIME_EXTENSION_ENTRIES_ENV] = options.resolvedExtensionEntriesJson;
			if (deps.config.workers.runner === "local") {
				env[RUNTIME_EXTENSION_ALLOWED_ROOTS_ENV] = JSON.stringify(
					parseResolvedExtensionEntries(options.resolvedExtensionEntriesJson).map(
						(entry) => entry.packageDir,
					),
				);
			}
		}
		const unit = await runnerRuntime.runner.start(
			{
				instanceId: options.instanceId,
				workerId: options.workerId,
				serverEpoch,
				image: selection.image,
				env,
				...(volume
					? { runnerKind: "isolated" as const, volume }
					: { runnerKind: "local" as const }),
				docker,
				resources: resourceLimits,
				resourceRequests: profile?.resources?.requests,
			},
			observer,
		);
		return createRunnerHandle({
			unit,
			unregister: connect.unregister,
			onRuntimeExit: options.onRuntimeExit,
		});
	}

	const modelPolicyFingerprintForProcess = (process: ProcessInstance) => {
		if (process.currentExecution?.kind !== "worker_start") {
			throw new Error(`Process '${process.id}' has no current worker start to fingerprint`);
		}
		const currentStart = deps.turnStarts.getById(process.currentExecution.id);
		if (!currentStart)
			throw new Error(`Current turn start '${process.currentExecution.id}' is missing`);
		return deps.processModelPolicy.fingerprint({ process, currentStart });
	};

	adoptionCoordinator = createWorkerAdoptionCoordinator({
		startupObserver: (descriptor) =>
			createStartupObserver(
				deps,
				descriptor.instanceId,
				descriptor.workerId,
				Date.parse(deps.leases.getByInstance(descriptor.instanceId)?.startedAt ?? "") +
					startupTimeoutMs,
			),
		startupTimeoutMs,
		serverEpoch,
		runnerRuntime,
		unitReclaimer,
		workers,
		leases: deps.leases,
		inputs: deps.inputs,
		safeGetLeaseByInstance,
		safeGetProcessById,
		modelPolicyFingerprintForProcess,
		isLeaseStillBootstrapping,
		routeEnvelope,
		handleProcessError,
		emitServerObservedWorkerFailure,
		createRunnerHandle,
		sendInputBatch,
	});

	async function spawnWorkerNow(instanceId: string): Promise<WorkerHandle> {
		unitReclaimer.assertProcessReclaimed(instanceId);
		clearIdleStopTimer(instanceId);
		if (workers.has(instanceId)) {
			throw new Error(`worker already running for process ${instanceId}`);
		}
		const workerId = generateWorkerId();
		const connectToken = createWorkerConnectToken();
		const connectTokenHash = hashWorkerConnectToken(connectToken);
		const snapshotToken = createWorkerConnectToken();
		requireAppliedWorkerLeaseObservation(
			instanceId,
			workerId,
			"spawn_requested",
			"spawn_requested",
		);
		const lease = deps.leases.getByInstance(instanceId);
		if (lease?.workerId === workerId) {
			const process = deps.processes.getById(instanceId);
			deps.leases.update(lease.id, {
				serverEpoch,
				connectTokenHash,
				snapshotTokenHash: hashWorkerConnectToken(snapshotToken),
				modelPolicyFingerprint: process ? modelPolicyFingerprintForProcess(process) : null,
			});
		}

		let handle: WorkerHandle;
		const startupDeadlineMs = Date.now() + startupTimeoutMs;
		let processExitedBeforeRegistration = false;
		let unregisterStartRegistration: (() => void) | undefined;
		const earlyEnvelopes: IpcEnvelope[] = [];
		try {
			runnerRuntime.webSocketIpc.registerWorker({
				instanceId,
				workerId,
				tokenHash: connectTokenHash,
				callbacks: {
					onEnvelope: (envelope) => {
						if (workers.has(instanceId)) {
							routeEnvelope(envelope, instanceId);
						} else {
							earlyEnvelopes.push(envelope);
						}
					},
					onInvalidOutput: () => {
						emitServerObservedWorkerFailure(instanceId, workerId, {
							errorCode: "invalid_worker_websocket_ipc",
							message: "Worker emitted invalid WebSocket IPC message",
							errorClass: "infrastructure",
						});
					},
					onRuntimeError: (error) => handleProcessError(instanceId, workerId, error),
				},
			});
			const unregister = (reason: string) =>
				runnerRuntime.webSocketIpc.unregister(instanceId, workerId, reason);
			unregisterStartRegistration = () => unregister("start_failed");
			handle = await startRunnerWorker(
				{
					instanceId,
					workerId,
					startupDeadlineMs,
					resolvedExtensionEntriesJson: deps.resolvedExtensionEntriesJson,
					snapshotToken,
					onRuntimeExit: () => {
						processExitedBeforeRegistration = !workers.has(instanceId);
					},
				},
				{ token: connectToken, unregister },
			);
			unregisterStartRegistration = undefined;
		} catch (error) {
			unregisterStartRegistration?.();
			const isDiagnosticError = error instanceof WorkerStartDiagnosticError;
			const isPreflightTimeout = !isDiagnosticError && isLocalDockerPreflightTimeout(error);
			const detail = isDiagnosticError ? ` ${error.publicDiagnostic}` : "";
			const message = `Process was created, but the worker could not be started cleanly. Review the process error and retry startup.${detail}`;
			const currentLease = safeGetLeaseByInstance(instanceId);
			const diagnostic: WorkerStartupDiagnostic = {
				phase: isDiagnosticError
					? (error.phase ?? "unknown")
					: isPreflightTimeout
						? "container_start"
						: "unknown",
				exceptionClass: isDiagnosticError
					? (error.exceptionClass ?? sanitizeExceptionClass(error.cause ?? error))
					: sanitizeExceptionClass(error),
				providerReason: isDiagnosticError
					? (error.providerReason ?? null)
					: isPreflightTimeout
						? "docker_preflight_timeout"
						: null,
				retryable: isDiagnosticError ? (error.retryable ?? false) : isPreflightTimeout,
				workerId,
				workerLeaseId: currentLease?.id ?? null,
				startRecordId: resolveStartRecordId(instanceId, currentLease),
				correlationId: randomUUID(),
				failedAt: new Date().toISOString(),
				summary: message,
			};
			logStartupFailure(instanceId, "worker_spawn_failed", diagnostic);
			await emitServerObservedWorkerFailureAndWait(instanceId, workerId, {
				errorCode: "worker_spawn_failed",
				message,
				errorClass: "infrastructure",
				diagnostic,
			});
			observeWorkerLease(instanceId, workerId, "failure_reported", "spawn_failed");
			observeWorkerLease(instanceId, workerId, "process_exited", "spawn_failed");
			throw error;
		}

		if (!processExitedBeforeRegistration) {
			startWorkerStartupTimer(instanceId, handle, startupDeadlineMs);
			workers.set(instanceId, handle);
			for (const envelope of earlyEnvelopes) {
				routeEnvelope(envelope, instanceId);
			}
		}
		return handle;
	}

	const capacityQueue = createWorkerCapacityQueue<WorkerHandle>({
		limit: deps.config.workers.max_parallel_processes,
		activeCount: () => workers.size,
		isCurrent(instanceId, startId) {
			const process = safeGetProcessById(instanceId);
			if (
				process?.lifecycleStatus !== "active" ||
				process.currentExecution?.kind !== "worker_start" ||
				process.currentExecution.id !== startId
			)
				return false;
			const start = deps.turnStarts.getById(startId);
			return (
				start?.state.kind === "starting" ||
				(start?.state.kind === "accepted" &&
					deps.turnRecords.getById(start.state.turnRecordId)?.status === "running")
			);
		},
		start: spawnWorkerNow,
		onQueued(instanceId, startId) {
			const eventType = "worker_capacity_queued";
			const message =
				"Waiting for worker capacity; this process will start automatically when a slot is available.";
			recordWorkerLifecycleEvent(deps, {
				instanceId,
				eventType,
				data: { startRecordId: startId, message },
				level: "info",
				message,
			});
			deps.getLaunchCoordinator?.()?.refresh(instanceId);
		},
		onFailure(instanceId, error) {
			deps.logger?.warn?.({ instanceId, err: error }, "Queued worker startup failed");
		},
	});

	async function finishWorkers(reason: string, mode: "detach" | "shutdown"): Promise<void> {
		await capacityQueue.stop();
		for (const id of [...workers.keys()]) {
			clearStartupTimer(id);
			clearIdleStopTimer(id);
			const handle = workers.get(id);
			if (mode === "detach") {
				adoptionCoordinator.clear(id);
				workers.delete(id);
				handle?.detach?.(reason);
			} else if (deps.config.workers.runner === "local" && reason === "server_shutdown") {
				handle?.kill("SIGKILL");
			} else {
				await shutdownController.stopWorker(id, reason);
			}
		}
	}

	return {
		async spawnWorker(instanceId: string): Promise<WorkerHandle | undefined> {
			unitReclaimer.assertProcessReclaimed(instanceId);
			if (workers.has(instanceId))
				throw new Error(`worker already running for process ${instanceId}`);
			const process = safeGetProcessById(instanceId);
			if (process?.currentExecution?.kind !== "worker_start") {
				throw new Error(`Process ${instanceId} has no current worker start`);
			}
			return capacityQueue.request(instanceId, process.currentExecution.id);
		},

		async stopWorker(instanceId, reason) {
			await capacityQueue.cancel(instanceId);
			clearIdleStopTimer(instanceId);
			await shutdownController.stopWorker(instanceId, reason);
		},

		abortTurn(instanceId: string, reason: string): void {
			const handle = workers.get(instanceId);
			if (!handle) {
				return;
			}
			sendToCurrentWorker(instanceId, handle.workerId, {
				type: "worker.abort_turn",
				payload: { reason },
			});
		},

		deliverInputs(instanceId: string, inputs: InputDelivery[]): void {
			const handle = workers.get(instanceId);
			if (!handle) {
				return;
			}
			if (sendInputBatch(instanceId, handle, inputs)) {
				clearIdleStopTimer(instanceId);
			}
		},
		reconcileAcceptedTurnStart,
		questionResponse(instanceId, workerId, payload) {
			sendToCurrentWorker(instanceId, workerId, { type: "worker.question_response", payload });
		},

		getWorker(instanceId: string): WorkerHandle | undefined {
			return workers.get(instanceId);
		},

		isAdoptionPending(instanceId: string): boolean {
			return adoptionCoordinator.isPending(instanceId);
		},

		async adoptRegisteredWorkers(): Promise<void> {
			await adoptionCoordinator.adoptRegisteredWorkers();
		},

		detachAll: (reason) => finishWorkers(reason, "detach"),
		shutdownAll: (reason) => finishWorkers(reason, "shutdown"),
	};
}
