import type { Readable } from "node:stream";
import type {
	KubernetesConditionDiagnostic,
	KubernetesContainerStateDiagnostic,
	KubernetesEventDiagnostic,
	WorkerStartupFailurePhase,
} from "@leitwerk-dev/domain";
import type {
	LeitwerkTransferManifestV1,
	SessionTransferLimits,
	SessionTransferPreflight,
	SessionTransferPreflightReport,
} from "@leitwerk-dev/session-transfer";

/**
 * Runner API seams shared by worker run modes (Docker, Kubernetes, best-effort local).
 *
 * The seam is cut so the runtimes share everything except the runtime-specific
 * bodies of two interfaces. The IPC transport is deliberately *not* a runner
 * axis: the runner only injects connect env, the worker dials back over
 * WebSocket, and the existing `WorkerWebSocketIpcManager` binds the socket to
 * the lease. The supervisor stays the lease/lifecycle coordinator; the runner
 * only does runtime-specific work.
 */

/**
 * Durable per-process storage handle.
 *
 * The server NEVER mounts or reads the volume contents. It learns tree and leaf
 * state over the protocol (the session-snapshot exchange), never by reading the
 * volume, which keeps every run mode symmetric.
 */
/** @internal */
export interface VolumeRef {
	/** @internal */
	instanceId: string;
	/** Runtime-specific identifier (host path, named volume, PVC name). @internal */
	id: string;
	/** Path inside the worker container where the volume is mounted. @internal */
	mountPath: string;
	/** Runtime-specific namespace/project for the volume (Kubernetes process namespace). @internal */
	namespace?: string;
}

/** @internal */
export interface ProcessVolumeRequirements {
	/** New Kubernetes PVC capacity. Existing volumes are unchanged; other runners ignore it. @internal */
	size?: string;
	/** Select storage compatible with a private Docker daemon. @internal */
	docker?: boolean;
}

/** @internal */
export type ProcessStateExportPreflight = SessionTransferPreflight;
/** @internal */
export type ProcessStateExportHelperReport = SessionTransferPreflightReport;

/** Server-owned, credential-scoped relay used by isolated export helpers. @internal */
export interface ProcessStateExportHelperRelay {
	readonly exportId: string;
	readonly credential: string;
	waitForPreflight(signal?: AbortSignal): Promise<ProcessStateExportHelperReport>;
	activateStream(): Readable;
	fail(error: Error): void;
}

/** @internal */
export interface PreparedProcessStateExport {
	manifest: LeitwerkTransferManifestV1;
	preflight: ProcessStateExportPreflight;
	stream(input: {
		/** @internal */
		signal?: AbortSignal;
	}): Readable;
}

/** Purpose-specific read-only export seam. It never creates a worker lease. @internal */
export interface ProcessStateExporter {
	prepare(input: {
		/** @internal */
		instanceId: string;
		/** @internal */
		manifest: LeitwerkTransferManifestV1;
		/** @internal */
		limits: SessionTransferLimits;
		/** @internal */
		signal?: AbortSignal;
	}): Promise<PreparedProcessStateExport>;
	/** Removes stale runner-specific export helpers after restart. @internal */
	reconcile(): Promise<void>;
}

/** @internal */
export interface ProcessStateExportHelperRelayProvider {
	create(input: {
		/** @internal */
		instanceId: string;
		/** @internal */
		manifest: LeitwerkTransferManifestV1;
	}): ProcessStateExportHelperRelay;
}

/** Server authorization to discard a closed process workspace. @internal */
export interface ProcessVolumeReclamation {
	lifecycleStatus: "completed" | "aborted";
	closedAt: string;
}

/** @internal */
export interface ProcessVolume {
	/** Idempotently provisions durable storage for a process instance. @internal */
	ensure(
		instanceId: string,
		requirements?: ProcessVolumeRequirements,
		observer?: WorkerStartObserver,
	): Promise<VolumeRef>;
	/** Retention cleanup only. Stopping a worker never calls this. @internal */
	release(
		instanceId: string,
		options?: {
			/** Reclaim only after the server's terminal-state and reference checks. @internal */
			reclaimBackingStorage?: ProcessVolumeReclamation;
		},
	): Promise<void>;
	/** Permanently deletes every runner-managed resource owned by a deleted process. @internal */
	deleteProcessResources(instanceId: string): Promise<void>;
}

/**
 * Output of runtime-profile selection. MVP resolves to a single configured
 * worker image; repository branch content must never select an image.
 */
/** @internal */
export interface ResolvedWorkerImage {
	/** Fully qualified image reference, ideally digest-pinned. @internal */
	reference: string;
}

/** @internal */
export interface WorkerResourceLimits {
	cpu?: string;
	memory?: string;
}

/** @internal */
export interface WorkerUnitRef {
	instanceId: string;
	workerId: string;
	/** Runtime-specific handle id (container id, pod name). @internal */
	unitId: string;
	/** Runtime-specific namespace/project for the unit (Kubernetes process namespace). @internal */
	namespace?: string;
}

/** @internal */
export interface WorkerStartDiagnosticMetadata {
	phase?: WorkerStartupFailurePhase;
	exceptionClass?: string | null;
	providerReason?: string | null;
	retryable?: boolean;
}

/** @internal */
export class WorkerStartDiagnosticError extends Error {
	readonly publicDiagnostic: string;
	readonly phase?: WorkerStartupFailurePhase;
	readonly exceptionClass?: string | null;
	readonly providerReason?: string | null;
	readonly retryable?: boolean;

	/** @internal */
	constructor(publicDiagnostic: string, cause?: unknown, meta?: WorkerStartDiagnosticMetadata) {
		super("Worker runtime start failed", { cause });
		this.name = "WorkerStartDiagnosticError";
		this.publicDiagnostic = publicDiagnostic;
		this.phase = meta?.phase;
		this.exceptionClass = meta?.exceptionClass;
		this.providerReason = meta?.providerReason;
		this.retryable = meta?.retryable;
	}
}

/** Secret-free runtime snapshot gathered before cleaning up a failed or timed-out unit. @internal */
export interface WorkerRuntimeFailureSnapshot {
	phase: WorkerStartupFailurePhase;
	providerReason: string | null;
	retryable: boolean;
	summary: string;
	podPhase?: string;
	podConditions?: KubernetesConditionDiagnostic[];
	containerStates?: KubernetesContainerStateDiagnostic[];
	pvcPhase?: string;
	kubernetesEvents?: KubernetesEventDiagnostic[];
}

/** @internal */
export interface WorkerExitInfo {
	/** Process exit code when the runtime reports one. @internal */
	exitCode: number | null;
	/** Termination signal when the runtime reports one. @internal */
	signal: string | null;
	/** True when the runtime killed the unit for exceeding memory limits. @internal */
	oomKilled?: boolean;
	/** Human-readable reason surfaced by the runtime, if any. @internal */
	reason?: string;
	/** Structured secret-free runtime diagnostic gathered before cleanup, if any. @internal */
	runtimeDiagnostic?: WorkerRuntimeFailureSnapshot;
}

/** @internal */
export interface WorkerUnit extends WorkerUnitRef {
	/** Require successful runtime removal before the supervisor permits replacement. @internal */
	replacementHandoff?: "stop-before-replacement";
	/** Maps physical worker exit into the supervisor's existing failure paths. @internal */
	onExit(listener: (info: WorkerExitInfo) => void): void;
}

/** @internal */
export interface WorkerUnitDescriptor extends WorkerUnitRef {
	observedState?: "running" | "pending" | "terminal" | "unknown";
}

/** @internal */
interface StartWorkerInputBase {
	instanceId: string;
	workerId: string;
	serverEpoch: string;
	/** Runtime-profile selection output; MVP = single image. @internal */
	image: ResolvedWorkerImage;
	/** Server URL, ids, connect token, `PI_CODING_AGENT_DIR`, etc. @internal */
	env: Record<string, string>;
	/** Start the image's private Docker daemon before the worker. @internal */
	docker: boolean;
	resources?: WorkerResourceLimits;
	resourceRequests?: WorkerResourceLimits;
}

/** Start input for the best-effort local runner, which uses configured host storage. @internal */
export interface LocalStartWorkerInput extends StartWorkerInputBase {
	runnerKind: "local";
	volume?: never;
}

/** Start input for isolated runners, whose durable process volume is mandatory. @internal */
export interface IsolatedStartWorkerInput extends StartWorkerInputBase {
	runnerKind: "isolated";
	volume: VolumeRef;
}

/** @internal */
export type StartWorkerInput = LocalStartWorkerInput | IsolatedStartWorkerInput;

/** @internal */
export interface StopWorkerOptions {
	/** Grace period before forceful termination. The volume is always kept. @internal */
	graceMs: number;
}

/** @internal */
export type WorkerStartPhase = "preparing_runtime" | "allocating_runtime" | "starting_runtime";

/** @internal */
export interface WorkerStartObserver {
	observe?(
		observation: Omit<
			import("@leitwerk-dev/domain").StartupObservation,
			"workerLeaseId" | "turnRecordId"
		>,
	): void;
	shouldStop?(): boolean;
	report(phase: WorkerStartPhase): void;
}

/** @internal */
export interface WorkerRunner<TStartInput extends StartWorkerInput = StartWorkerInput> {
	start(input: TStartInput, observer?: WorkerStartObserver): Promise<WorkerUnit>;
	/** Stops the unit but keeps the process volume for resume. @internal */
	stop(ref: WorkerUnitRef, opts: StopWorkerOptions): Promise<void>;
	/** Adoption scan: lists labelled worker units. @internal */
	list(): Promise<WorkerUnitDescriptor[]>;
	/** Reconnects to a live unit discovered by {@link WorkerRunner.list}. @internal */
	adopt(descriptor: WorkerUnitDescriptor, observer?: WorkerStartObserver): Promise<WorkerUnit>;
	/** Best-effort secret-free failure inspection executed before destructive cleanup. @internal */
	inspectFailure?(
		ref: WorkerUnitRef,
		options?: {
			signal?: AbortSignal;
			sensitiveValues?: readonly string[];
		},
	): Promise<WorkerRuntimeFailureSnapshot | null>;
}
