import type {
	Actor,
	AutomaticStartupRecoverySummary,
	ProcessInput,
	ProcessInstance,
	ProcessLifecycleStatus,
	ProcessProject,
	TurnFailedPayload,
	TurnId,
	TurnOutcomePayload,
	WorkerErrorClass,
	WorkerStartupDiagnostic,
} from "@leitwerk-dev/domain";
import type {
	ActionExecutionResultLike,
	AutomaticFailedTurnRetry,
	ProcessActionServiceLike,
	ProcessObservationGuard,
	ProcessObservationUpdate,
	WaitingProcessRestart,
} from "@leitwerk-dev/process-sdk";
import type { LeitwerkConfig } from "../config/config-types.js";
import type { RepositoryBundle } from "../db/repositories.js";
import type { ExtensionHost } from "../extensions/extension-host.js";
import type { ModelStatusCacheSnapshot } from "../model-providers/model-status-cache.js";
import type { PendingWork } from "../pending-work.js";
import type { ProcessActionRegistry } from "../process-action-registry.js";
import type { ProcessGraphRegistry } from "../process-graph.js";
import type { QueuedProcessInput } from "../process-input-dispatch.js";
import type { ServerProcessModelPolicy } from "../process-model-policy/index.js";
import type { ProcessOperationCoordinator } from "../process-operation-coordinator.js";
import type { ProcessSessionReader } from "../process-session-store.js";
import type { ProcessProductRefPatch } from "../product-ref-state.js";
import type { ProcessSemanticEntryRefPatch } from "../semantic-entry-ref-state.js";
import type { WorkerSupervisor } from "../supervisor/worker-supervisor.js";
import type { Broadcaster } from "../ws/broadcast.js";
import type { Mutation } from "./mutation.js";
import type {
	DeferredProcessActivationFailure,
	DeferredProcessActivationOutcome,
	DeferredProcessActivationSnapshotQuery,
	DeferredProcessActivationSnapshotResult,
	PreparedDeferredProcessActivation,
} from "./ops/deferred-process-activation.js";
import type { createEngineRunner } from "./runner.js";
import type { TurnStartPreflightInput, TurnStartPreflightResult } from "./turn-start-preflight.js";

/** @internal */
export interface ParkProcessLifecyclePayload {
	selectedTurnId?: string | null;
	reason?: string;
	errorClass?: WorkerErrorClass;
}

/** @internal */
export interface ProcessEngineLogger {
	error(payload: Record<string, unknown>, message?: string): void;
}

/** @internal */
export interface ProcessEngineDeps
	extends Pick<
		RepositoryBundle,
		| "processes"
		| "events"
		| "futureExecutions"
		| "inputs"
		| "projects"
		| "pendingExternalSourceFires"
		| "leafOutcomeSnapshots"
		| "questionRequests"
		| "turnRecords"
		| "turnStarts"
		| "leases"
		| "turnAnnotations"
		| "transaction"
	> {
	/** Required for processes that declare mapped LLM turns. @internal */
	mappedRuns?: RepositoryBundle["mappedRuns"];
	processOperations: ProcessOperationCoordinator;
	/** @internal */
	reload?: { readonly paused: boolean; pending: PendingWork };
	broadcaster: Broadcaster;
	config?: LeitwerkConfig;
	toastTtlMs?: number;
	getSupervisor: () => WorkerSupervisor | undefined;
	extensionHost?: ExtensionHost;
	processGraphs: ProcessGraphRegistry;
	sessionReader?: ProcessSessionReader;
	getProcessActionRegistry?: () => ProcessActionRegistry | undefined;
	logger?: ProcessEngineLogger;
	/** Required by the server-owned engine; embedded callers adapt at construction. @internal */
	processModelPolicy: ServerProcessModelPolicy;
	getModelAvailabilitySnapshot: () => ModelStatusCacheSnapshot;
	afterRecord?: (process: ProcessInstance) => void | Promise<void>;
	afterSuccessHooks?: Set<(instanceId: string) => void | Promise<void>>;
	isNewTurnBlocked?: (instanceId: string) => boolean;
	checkRetryReadiness?: (process: ProcessInstance, projects: ProcessProject[]) => Promise<boolean>;
	prepareTurnStarts?: (
		mutation: Mutation,
		input: TurnStartPreflightInput,
	) => Promise<TurnStartPreflightResult>;
}

/** @internal */
export interface DecideContext {
	deps: ProcessEngineDeps;
	instanceId: string;
	process: ProcessInstance;
}

/** @internal */
export interface ProcessTurnSelectionChange {
	fromTurnId: string | null;
	toTurnId: string | null;
	fromLifecycleStatus: ProcessLifecycleStatus;
	toLifecycleStatus: ProcessLifecycleStatus;
}

/** @internal */
export type EngineErrorCode =
	| "process_not_found"
	| "operation_failed"
	| "record_failed"
	| "post_commit_failed"
	| "approval_conflict"
	| "external_publish_failed"
	| "input_dispatch_failed"
	| "worker_reconcile_failed"
	| "retry_target_missing"
	| (string & {});

/** @internal */
export type EngineFailureStage = "pre_commit" | "post_commit";

/** @internal */
export interface EngineSuccess<T> {
	ok: true;
	process: ProcessInstance;
	data: T;
	turnSelectionChange?: ProcessTurnSelectionChange;
}

/** @internal */
export interface EngineFailure<T> {
	ok: false;
	code: EngineErrorCode;
	message: string;
	process?: ProcessInstance | null;
	data?: T;
	turnSelectionChange?: ProcessTurnSelectionChange;
	stage?: EngineFailureStage;
}

/** @internal */
export type EngineResult<T = undefined> = EngineSuccess<T> | EngineFailure<T>;

/** @internal */
export type ActionExecutionResult = ActionExecutionResultLike;

/** @internal */
export interface ProcessEngine {
	applyProcessObservation(
		instanceId: string,
		input: ProcessObservationUpdate,
	): Promise<EngineResult<void>>;
	getDeferredProcessActivationSnapshots(
		query: DeferredProcessActivationSnapshotQuery,
	): DeferredProcessActivationSnapshotResult;
	activateDeferredProcess(
		instanceId: string,
		prepared: PreparedDeferredProcessActivation,
	): Promise<
		EngineResult<{
			outcome: DeferredProcessActivationOutcome;
		}>
	>;
	parkDeferredProcessActivationFailure(
		instanceId: string,
		failure: DeferredProcessActivationFailure,
	): Promise<
		EngineResult<{
			outcome: "parked" | "stale" | "not_applicable" | "project_not_found";
		}>
	>;
	run: ReturnType<typeof createEngineRunner>;

	startProcess(
		instanceId: string,
		startTurnId: TurnId,
		opts?: {
			actor?: Actor;
			restart?: WaitingProcessRestart;
		},
	): Promise<EngineResult<void>>;
	abortProcess(
		instanceId: string,
		opts?: {
			actor?: Actor;
			expectedTurnRecordId?: string;
		},
	): Promise<EngineResult<void>>;
	abortTurn(
		instanceId: string,
		opts?: {
			reason?: string;
			actor?: Actor;
		},
	): Promise<EngineResult<void>>;
	retryProcess(
		instanceId: string,
		opts?: {
			nextTurnModelProfileId?: string | null;
			providerOptions?: Readonly<Record<string, string>>;
			actor?: Actor;
		},
	): Promise<EngineResult<void>>;
	retryFailedTurnAutomatically(
		instanceId: string,
		input: AutomaticFailedTurnRetry,
	): Promise<EngineResult<void>>;
	retryStartup(
		instanceId: string,
		startRecordId: string,
		opts?: {
			actor?: Actor;
			nextTurnModelProfileId?: string | null;
			providerOptions?: Readonly<Record<string, string>>;
		},
	): Promise<
		EngineResult<{
			startRecordId: string;
		}>
	>;
	/** Automatic recovery never retries accepted turns or resets the startup budget. @internal */
	retryStartupAutomatically(
		instanceId: string,
		startRecordId: string,
		opts?: {
			availabilityCause?: "availability_transition" | "startup_reconciliation";
			observation?: ProcessObservationGuard;
		},
	): Promise<EngineResult<AutomaticStartupRecoverySummary>>;
	continueFailedTurn(
		instanceId: string,
		turnRecordId: string,
		options?: {
			prompt?: string | null;
			nextTurnModelProfileId?: string | null;
			providerOptions?: Readonly<Record<string, string>>;
			actor?: Actor;
		},
	): Promise<EngineResult<void>>;
	parkProcessLifecycle(
		instanceId: string,
		payload: ParkProcessLifecyclePayload,
	): Promise<EngineResult<void>>;
	recordWorkerFailure(
		instanceId: string,
		payload: {
			errorCode: string;
			retryAt?: number;
			message: string;
			errorClass?: WorkerErrorClass;
			workerLeaseId?: string | null;
			resultPiEntryId?: string | null;
			recoveryContext?: TurnFailedPayload["recoveryContext"];
			diagnostic?: WorkerStartupDiagnostic;
			/** Internal: skip post-commit stop reconciliation when caller already owns teardown. @internal */
			skipWorkerStop?: boolean;
		},
		options?: {
			/** Runs after durable failure recording and lock release, before reactions. @internal */
			onRecorded?: () => void;
		},
	): Promise<EngineResult<void>>;
	acceptWorkerTurnStart(
		instanceId: string,
		input: {
			startRecordId: string;
			proposedTurnRecordId: string;
			workerLeaseId: string;
		},
		options?: {
			/** Runs after durable acceptance and lock release, before reactions. @internal */
			onRecorded?: (turnRecordId: string) => void;
		},
	): Promise<
		EngineResult<{
			turnRecordId: string;
		}>
	>;
	recordTurnOutcome(
		instanceId: string,
		payload: TurnOutcomePayload,
		options?: {
			onRecorded?: () => void;
		},
	): Promise<EngineResult<void>>;
	recordTurnFailed(
		instanceId: string,
		payload: TurnFailedPayload,
		options?: {
			onRecorded?: () => void;
		},
	): Promise<EngineResult<void>>;
	updateSemanticEntryRefs(
		instanceId: string,
		patch: ProcessSemanticEntryRefPatch,
	): Promise<EngineResult<void>>;
	updateProductRefs(instanceId: string, patch: ProcessProductRefPatch): Promise<EngineResult<void>>;
	queueInputs(
		instanceId: string,
		queued: readonly QueuedProcessInput[],
		opts?: {
			dispatchErrorMessage?: string;
			actor?: Actor;
		},
	): Promise<EngineResult<ProcessInput[]>>;
	dispatchExternalTurnTrigger(
		instanceId: string,
		actionId: string,
		input: Record<string, unknown>,
	): Promise<
		| ActionExecutionResult
		| {
				ok: true;
				process: null;
				data: {
					ignored: true;
				};
		  }
	>;
	executeProcessAction(
		instanceId: string,
		actionId: string,
		input: Record<string, unknown>,
		opts?: NonNullable<Parameters<ProcessActionServiceLike["executeAction"]>[3]> & {
			scheduledExecutionId?: string;
			consumeScheduledExecutionOnSuccess?: boolean;
		},
	): Promise<ActionExecutionResult>;
}
