import type {
	InspectionProduct,
	MappedTurnItemRef,
	NormalizedQuestion,
	PreparedTurnStart,
	ProcessInputTarget,
	ProcessInstance,
	ProcessProject,
	ProcessSemanticEntryRefKey,
	TurnFailedPayload,
	TurnOutcomePayload,
	TurnStartRecord,
	WorkerBootstrapReceipt,
} from "@leitwerk-dev/domain";
import type {
	WorkerPiConfig,
	WorkerRuntimeConfigSnapshot,
} from "@leitwerk-dev/protocol/config-snapshot";
import type { InferOutput } from "valibot";
import type { dockerRegistryCredentialSchema } from "./docker-config.js";
import { IPC_PROTOCOL_VERSION, type IpcEnvelope } from "./ipc-codec.js";

/** @internal */
export type ProcessInstanceSnapshot = Partial<ProcessInstance>;

/** @internal */
export type ProcessProjectSnapshot = Partial<ProcessProject> &
	Pick<ProcessProject, "key" | "repoLocator" | "baseBranch">;

/** @internal */
export interface InputDelivery {
	/** @internal */
	inputId: string;
	/** @internal */
	sequence: number;
	/** @internal */
	source: string;
	/** @internal */
	kind: string;
	/** @internal */
	target: ProcessInputTarget | null;
	receivedAt: string;
	/** @internal */
	bodyMarkdown: string;
}

/** The next turn uses the first contiguous group of targeted inputs after ordinary deliveries. @internal */
export function firstTargetedInputBatch<T extends Pick<InputDelivery, "target">>(
	items: readonly T[],
) {
	const batch: (T & { target: ProcessInputTarget })[] = [];
	for (const item of items) {
		if (item.target) batch.push(item as T & { target: ProcessInputTarget });
		else if (batch.length) break;
	}
	return batch;
}

/** @internal */
export interface WorkerRuntimeContextSnapshot {
	/** @internal */
	processSnapshot: ProcessInstanceSnapshot;
	/** @internal */
	projectSnapshots: ProcessProjectSnapshot[];
	/** @internal */
	turnResultMarkdownBySemanticRef?: Partial<Record<ProcessSemanticEntryRefKey, string>>;
	/** @internal */
	turnResultMarkdownByProduct?: Record<string, string>;
	/** Exact versions in turnResultMarkdownByProduct, captured when supplied. @internal */
	inspectionProducts?: InspectionProduct[];
}

/** @internal */
export interface WorkerCredentialMaterial {
	providerId: string;
	/** Null for generated credentials that are materialized but never synchronized. @internal */
	revision: number | null;
	/** Secret payload. This type is valid only in worker.start and credential-update frames. @internal */
	values: Record<string, string>;
}

/** @internal */
export interface WorkerGitSshCredential {
	projectKey: string;
	kind: "git_ssh";
	credentialRef: string;
	/** Secret values; valid only while preparing worker.start. @internal */
	privateKey: string;
	knownHosts: string;
}

/** @internal */
export interface WorkerGitHttpsCredential {
	projectKey: string;
	kind: "git_https";
	credentialRef: string;
	/** Exact non-secret HTTPS clone URL authorized by the server. @internal */
	repositoryUrl: string;
	username: string;
	/** Secret; only delivered through authenticated worker.start. @internal */
	password: string;
}

/** @internal */
export type WorkerRepositoryCredential = WorkerGitSshCredential | WorkerGitHttpsCredential;

/** Secret material allowed only in authenticated worker.start, never snapshots or exports. @internal */
export interface WorkerDockerRegistryCredential
	extends InferOutput<typeof dockerRegistryCredentialSchema> {}

/** @internal */
export interface LlmWorkerStartBootstrap {
	kind: "llm";
	resourceBundle: {
		/** @internal */
		digest: string;
		/** Present for a newly assembled bundle; omitted when the worker can reuse its process volume. @internal */
		archiveBase64?: string;
	};
	credential: WorkerCredentialMaterial | null;
}

/** @internal */
export interface AutomaticWorkerStartBootstrap {
	kind: "automatic";
}

/** @internal */
export type WorkerRuntimeSettingsSnapshot = WorkerRuntimeConfigSnapshot;

/** @internal */
export interface DevelopmentToolsStartConfig {
	runner: "local" | "isolated";
	miseCommand: string;
	installTimeoutMs: number;
	processStorageRoot: string;
}

/** @internal */
export interface IntegrationToolDeclaration {
	/** Omit from model tools while retaining runtime authorization; defaults to true. @internal */
	modelVisible?: boolean;
	name: string;
	description: string;
	parameters: Record<string, unknown>;
}

/** Active frozen item of a mapped LLM turn; the run manifest is never sent. @internal */
export interface WorkerMappedItem extends MappedTurnItemRef {
	itemLabel: string;
	itemCount: number;
	/** Codec-serialized item value. @internal */
	item: unknown;
}

/** @internal */
interface WorkerStartPayloadBase extends WorkerRuntimeContextSnapshot {
	/** @internal */
	workerLeaseId: string;
	/** @internal */
	turnStart: TurnStartRecord;
	/** Fork of the failed attempt on an unaccepted Retry. An explicit null means tree root. @internal */
	retryForkPiEntryId?: string | null;
	/**
	 * The immutable pre-acceptance tree plan from the lease that first accepted
	 * this start. It is supplied only when a replacement resumes a running turn.
	 */
	/** @internal */
	acceptedPreparedStart?: PreparedTurnStart | null;
	/** Already applied on this accepted start. Verify on the retained tree without redelivery. @internal */
	acknowledgedTargetedInputs?: InputDelivery[];
	/** @internal */
	pendingInputs: InputDelivery[];
	/** @internal */
	treePaths: {
		/** @internal */
		primaryTreeFile: string;
		/** @internal */
		workspaceRoot: string;
		/** Process-scoped persistent storage for immutable Pi resource bundles. @internal */
		piResourceBundlesDir: string;
	};
	/** @internal */
	resume: boolean;
	/** @internal */
	resumeLeafEntryId?: string | null;
	/** Durable non-secret preparation checkpoint reused by a replacement or Continue start. @internal */
	llmPreparation?: {
		/** @internal */
		sourceTurnRecordId: string;
		/** @internal */
		data: unknown;
	};
	/** Fresh secret material resolved for this physical worker start only. @internal */
	repositoryCredentials?: WorkerRepositoryCredential[];
	/** @internal */
	dockerRegistryCredentials?: WorkerDockerRegistryCredential[];
	/** Non-secret lifecycle settings supplied to every worker bootstrap type. @internal */
	workerRuntimeSettings?: WorkerRuntimeSettingsSnapshot;
	/** Non-secret mise adapter settings. Ignored unless the process opts in. @internal */
	developmentTools?: DevelopmentToolsStartConfig;
	/** Non-secret declarations authorized for the selected LLM turn. @internal */
	integrationTools?: IntegrationToolDeclaration[];
	/** Present when the start executes one item of a mapped LLM turn. @internal */
	iteration?: WorkerMappedItem;
}

/** @internal */
export type WorkerStartPayload =
	| (WorkerStartPayloadBase & {
			/** @internal */
			bootstrap: LlmWorkerStartBootstrap;
			/** @internal */
			workerPiConfig: WorkerPiConfig;
	  })
	| (WorkerStartPayloadBase & {
			/** @internal */
			bootstrap: AutomaticWorkerStartBootstrap;
	  });

/** @internal */
export interface InputBatchPayload {
	inputs: InputDelivery[];
}

/** @internal */
export interface WorkerStopPayload {
	reason: string;
}

/** @internal */
export interface WorkerAbortTurnPayload {
	reason: string;
}

/** @internal */
export interface WorkerTurnStartAcceptedPayload {
	startRecordId: string;
	turnRecordId: string;
}

/** @internal */
export interface WorkerTurnTerminalRecordedPayload {
	turnRecordId: string;
}

/** @internal */
export interface WorkerQuestionResponsePayload {
	turnRecordId: string;
	toolCallId: string;
	answers: string[];
}

/** @internal */
export interface WorkerQuestionRequestedPayload {
	turnRecordId: string;
	toolCallId: string;
	questions: NormalizedQuestion[];
}

/** @internal */
export interface WorkerIntegrationToolRequestPayload {
	turnRecordId: string;
	toolCallId: string;
	toolName: string;
	args: Record<string, unknown>;
}

/** @internal */
export interface WorkerIntegrationToolCancelPayload {
	turnRecordId: string;
	toolCallId: string;
	toolName: string;
}

/** @internal */
export interface WorkerIntegrationToolResultPayload {
	turnRecordId: string;
	toolCallId: string;
	ok: boolean;
	result?: unknown;
	error?: string;
}

/** @internal */
export interface WorkerCredentialUpdateResultPayload {
	providerId: string;
	accepted: boolean;
	currentRevision: number | null;
	safeReason?: string;
}

/** @internal */
export type ServerToWorkerMessage =
	| (Omit<IpcEnvelope, "type" | "payload"> & {
			/** @internal */
			type: "worker.start";
			/** @internal */
			payload: WorkerStartPayload;
	  })
	| (Omit<IpcEnvelope, "type" | "payload"> & {
			/** @internal */
			type: "worker.turn_start_accepted";
			/** @internal */
			payload: WorkerTurnStartAcceptedPayload;
	  })
	| (Omit<IpcEnvelope, "type" | "payload"> & {
			/** @internal */
			type: "worker.turn_terminal_rejected";
			/** @internal */
			payload: { turnRecordId: string };
	  })
	| (Omit<IpcEnvelope, "type" | "payload"> & {
			/** @internal */
			type: "worker.turn_terminal_recorded";
			/** @internal */
			payload: WorkerTurnTerminalRecordedPayload;
	  })
	| (Omit<IpcEnvelope, "type" | "payload"> & {
			/** @internal */
			type: "worker.credential_update_accepted";
			/** @internal */
			payload: WorkerCredentialUpdateResultPayload;
	  })
	| (Omit<IpcEnvelope, "type" | "payload"> & {
			/** @internal */
			type: "worker.question_response";
			/** @internal */
			payload: WorkerQuestionResponsePayload;
	  })
	| (Omit<IpcEnvelope, "type" | "payload"> & {
			/** @internal */
			type: "worker.integration_tool_result";
			/** @internal */
			payload: WorkerIntegrationToolResultPayload;
	  })
	| (Omit<IpcEnvelope, "type" | "payload"> & {
			/** @internal */
			type: "input.batch";
			/** @internal */
			payload: InputBatchPayload;
	  })
	| (Omit<IpcEnvelope, "type" | "payload"> & {
			/** @internal */
			type: "worker.stop";
			/** @internal */
			payload: WorkerStopPayload;
	  })
	| (Omit<IpcEnvelope, "type" | "payload"> & {
			/** @internal */
			type: "worker.abort_turn";
			/** @internal */
			payload: WorkerAbortTurnPayload;
	  });

/** @internal */
export interface WorkerHelloPayload {
	/** Package/runtime version for diagnostics. @internal */
	version: string;
	/** Server-worker API compatibility version. Missing only on legacy/test workers. @internal */
	apiVersion?: string;
	capabilities: string[];
}

/** @internal */
export interface WorkerBootstrapProgressPayload {
	phase: "worker_connected" | "preparing_workspace" | "loading_resources" | "preparing_turn";
}

/** @internal */
export interface WorkerDiagnosticTracePayload {
	text: string;
}

/** @internal */
export interface WorkerReadyPayload {
	receipt: WorkerBootstrapReceipt;
	developmentTools?: {
		/** @internal */
		miseVersion: string;
		/** @internal */
		repositories: Array<{
			/** @internal */
			repositoryKey: string;
			/** @internal */
			tools: Array<{
				/** @internal */
				name: string;
				/** @internal */
				version: string;
			}>;
		}>;
		/** @internal */
		warnings: string[];
	};
	resumed: boolean;
	primaryTreeFile: string;
	workspaceRoot: string;
	aggregatedAgentsSources: string[];
	loadedSkills: string[];
	loadedAgentsFiles: Array<{
		/** @internal */
		path: string;
		/** @internal */
		sizeBytes: number;
	}>;
	loadedSkillFiles: Array<{
		/** @internal */
		name: string;
		/** @internal */
		path: string;
	}>;
	rootEntryId?: string | null;
}

/** @internal */
export interface WorkerHeartbeatPayload {
	/** Diagnostic worker-local runtime state; not the authoritative lease transition channel. @internal */
	state: string;
	lastSequenceConsumed: number;
	currentTurnId?: string;
	currentSelectedTurnId?: string | null;
}

/** @internal */
export interface WorkerStatePayload {
	/** Explicit server-visible runtime transition, e.g. idle -> busy or busy -> idle. @internal */
	from: string;
	to: string;
	reason: string;
}

/** @internal */
export interface WorkerInputConsumedPayload {
	inputId: string;
	sequence: number;
	deliveryMode: string;
	currentPrimaryPathLeafId?: string | null;
	rootEntryId?: string | null;
	targetSemanticRef?: ProcessSemanticEntryRefKey | null;
	targetProductName?: string | null;
	targetEntryId?: string | null;
}

/** @internal */
export interface WorkerEventPayload {
	eventType: string;
	selectedTurnId?: string | null;
	/**
	 * Object-shaped event data emitted by trusted worker senders. Decode helpers
	 * do not deeply validate this field at runtime; they only narrow it at the
	 * protocol boundary after envelope + message-type validation.
	 */
	/** @internal */
	data: Record<string, unknown>;
}

/** @internal */
export interface WorkerTurnStartedPayload {
	startRecordId: string;
	proposedTurnRecordId: string;
}

/** @internal */
export interface WorkerCredentialUpdatePayload {
	providerId: string;
	expectedRevision: number;
	/** Secret payload. It must not be copied into receipts, events, or turn state. @internal */
	values: Record<string, string>;
}

/** @internal */
export interface WorkerTurnOutcomePayload
	extends Omit<TurnOutcomePayload, "instanceId" | "state"> {}

/** @internal */
export interface WorkerTurnFailedPayload extends Omit<TurnFailedPayload, "instanceId"> {}

/** @internal */
export interface WorkerLifecycleParkedPayload {
	selectedTurnId: string | null;
	reason?: string;
	errorClass?: string;
}

/** @internal */
export interface WorkerCleanupStartedPayload {
	reason: string;
}

/** @internal */
export interface WorkerCleanupCompletedPayload {
	releasedLocks: string[];
	removedTransientPaths: string[];
}

/** @internal */
export interface WorkerFailedPayload {
	state: string;
	errorCode: string;
	/** Earliest permitted provider startup retry in Unix milliseconds. @internal */
	retryAt?: number;
	message: string;
	errorClass: string;
	selectedTurnId?: string | null;
	retryAttempt?: number;
}

/** @internal */
export type WorkerToServerMessage =
	| (Omit<IpcEnvelope, "type" | "payload"> & {
			/** @internal */
			type: "worker.hello";
			/** @internal */
			payload: WorkerHelloPayload;
	  })
	| (Omit<IpcEnvelope, "type" | "payload"> & {
			/** @internal */
			type: "worker.credential_update";
			/** @internal */
			payload: WorkerCredentialUpdatePayload;
	  })
	| (Omit<IpcEnvelope, "type" | "payload"> & {
			/** @internal */
			type: "worker.bootstrap_progress";
			/** @internal */
			payload: WorkerBootstrapProgressPayload;
	  })
	| (Omit<IpcEnvelope, "type" | "payload"> & {
			/** @internal */
			type: "worker.diagnostic_trace";
			/** @internal */
			payload: WorkerDiagnosticTracePayload;
	  })
	| (Omit<IpcEnvelope, "type" | "payload"> & {
			/** @internal */
			type: "worker.ready";
			/** @internal */
			payload: WorkerReadyPayload;
	  })
	| (Omit<IpcEnvelope, "type" | "payload"> & {
			/** @internal */
			type: "worker.heartbeat";
			/** @internal */
			payload: WorkerHeartbeatPayload;
	  })
	| (Omit<IpcEnvelope, "type" | "payload"> & {
			/** @internal */
			type: "worker.state";
			/** @internal */
			payload: WorkerStatePayload;
	  })
	| (Omit<IpcEnvelope, "type" | "payload"> & {
			/** @internal */
			type: "worker.input_consumed";
			/** @internal */
			payload: WorkerInputConsumedPayload;
	  })
	| (Omit<IpcEnvelope, "type" | "payload"> & {
			/** @internal */
			type: "worker.event";
			/** @internal */
			payload: WorkerEventPayload;
	  })
	| (Omit<IpcEnvelope, "type" | "payload"> & {
			/** @internal */
			type: "worker.turn_started";
			/** @internal */
			payload: WorkerTurnStartedPayload;
	  })
	| (Omit<IpcEnvelope, "type" | "payload"> & {
			/** @internal */
			type: "worker.question_requested";
			/** @internal */
			payload: WorkerQuestionRequestedPayload;
	  })
	| (Omit<IpcEnvelope, "type" | "payload"> & {
			/** @internal */
			type: "worker.integration_tool_request";
			/** @internal */
			payload: WorkerIntegrationToolRequestPayload;
	  })
	| (Omit<IpcEnvelope, "type" | "payload"> & {
			/** @internal */
			type: "worker.integration_tool_cancel";
			/** @internal */
			payload: WorkerIntegrationToolCancelPayload;
	  })
	| (Omit<IpcEnvelope, "type" | "payload"> & {
			/** @internal */
			type: "worker.turn_outcome";
			/** @internal */
			payload: WorkerTurnOutcomePayload;
	  })
	| (Omit<IpcEnvelope, "type" | "payload"> & {
			/** @internal */
			type: "worker.turn_failed";
			/** @internal */
			payload: WorkerTurnFailedPayload;
	  })
	| (Omit<IpcEnvelope, "type" | "payload"> & {
			/** @internal */
			type: "worker.lifecycle_parked";
			/** @internal */
			payload: WorkerLifecycleParkedPayload;
	  })
	| (Omit<IpcEnvelope, "type" | "payload"> & {
			/** @internal */
			type: "worker.cleanup_started";
			/** @internal */
			payload: WorkerCleanupStartedPayload;
	  })
	| (Omit<IpcEnvelope, "type" | "payload"> & {
			/** @internal */
			type: "worker.cleanup_completed";
			/** @internal */
			payload: WorkerCleanupCompletedPayload;
	  })
	| (Omit<IpcEnvelope, "type" | "payload"> & {
			/** @internal */
			type: "worker.failed";
			/** @internal */
			payload: WorkerFailedPayload;
	  });

/** @internal */
export type AnyIpcMessage = ServerToWorkerMessage | WorkerToServerMessage;
/** @internal */
export type IpcMessageType = AnyIpcMessage["type"];
/** @internal */
export type IpcMessageOfType<TType extends IpcMessageType> = Extract<
	AnyIpcMessage,
	{
		/** @internal */
		type: TType;
	}
>;

/** @internal */
export function createIpcMessage<TMessage extends AnyIpcMessage>(
	args: Omit<TMessage, "protocol" | "sentAt"> & {
		/** @internal */
		sentAt?: string;
	},
): TMessage {
	return {
		protocol: IPC_PROTOCOL_VERSION,
		messageId: args.messageId,
		correlationId: args.correlationId,
		type: args.type,
		instanceId: args.instanceId,
		workerId: args.workerId,
		sentAt: args.sentAt ?? new Date().toISOString(),
		payload: args.payload,
	} as TMessage;
}
