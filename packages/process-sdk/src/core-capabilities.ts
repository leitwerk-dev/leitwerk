import type {
	Actor,
	AutomaticStartupRecoverySummary,
	InputKind,
	InputSource,
	LaunchModelConfigInput,
	ProcessEvent,
	ProcessInputTarget,
	ProcessInstance,
	ProcessLifecycleStatus,
	ProcessProject,
	TurnFailureCode,
	TurnId,
} from "@leitwerk-dev/domain";
import type {
	LauncherModelConfigPreview,
	LauncherModelConfigSchema,
	ModelProfileOptionSummary,
	ProcessActionModelPreview,
} from "@leitwerk-dev/protocol";
import { createCapabilityToken } from "./capabilities.js";
import type {
	ExternalActionSource,
	FormDefinition,
	LauncherContext,
	LaunchPreparationCheck,
	ProcessLaunchConfig,
	ProcessLauncherService,
	ProcessLaunchPlan,
	ProcessWatcherPresentation,
	ProcessWatcherSource,
	RepositoryCredentialRegistrar,
} from "./extension-api.js";
import type { ExternalWriteLogRepoLike, PublicationStore } from "./external-writes.js";

/** @internal */
export interface ProcessCreateInputLike {
	processId: ProcessInstance["processId"];
	selectedTurnId?: ProcessInstance["selectedTurnId"];
	lifecycleStatus?: ProcessInstance["lifecycleStatus"];
	title?: string | null;
	externalId?: string | null;
	externalUrl?: string | null;
	metadata?: Record<string, unknown> | null;
	defaultModelProfileId?: string | null;
	turnConfigsJson?: string | null;
	selectedTurnModelProfileId?: string | null;
	paramsJson?: string | null;
	stateJson?: string | null;
}

/** @public */
export interface ProcessRepoLike {
	/** @internal */
	create(input: ProcessCreateInputLike): ProcessInstance;
	/** @internal */
	getById(id: string): ProcessInstance | null;
	listAll(): ProcessInstance[];
	/** Startup-only compatibility migrations may rewrite persisted process position and state. @public */
	update(
		id: string,
		input: {
			/** @public */
			selectedTurnId?: TurnId | null;
			/** Lifecycle accompanying a startup compatibility migration. @public */
			lifecycleStatus?: ProcessLifecycleStatus;
			/** Encoded params rewritten by a startup compatibility migration. @public */
			paramsJson?: string | null;
			/** @public */
			currentExecution?: ProcessInstance["currentExecution"];
			/** @public */
			stateJson?: string | null;
			/** Scheduling metadata rewritten by a startup migration. @internal */
			metadata?: ProcessInstance["metadata"];
		},
	): ProcessInstance | null;
}

/** @public */
export interface ProcessProjectRepoLike {
	/** Server-provided project mutation service. Implementations should emit project.updated after committed writes. @internal */
	create(input: {
		/** @internal */
		instanceId: string;
		/** @internal */
		key: string;
		/** @internal */
		repoLocator: string;
		/** @internal */
		baseBranch: string;
		/** @internal */
		workBranch?: string | null;
		/** @internal */
		externalId?: string | null;
		/** @internal */
		externalUrl?: string | null;
		/** @internal */
		metadata?: Record<string, unknown> | null;
		/** @internal */
		pipelineStatus?: string | null;
	}): ProcessProject;
	/** @internal */
	getByInstanceAndKey(instanceId: string, key: string): ProcessProject | null;
	update(
		id: string,
		input: {
			/** @internal */
			baseBranch?: string;
			/** @internal */
			workBranch?: string | null;
			/** @internal */
			externalId?: string | null;
			/** @internal */
			externalUrl?: string | null;
			/** @public */
			metadata?: Record<string, unknown> | null;
			/** @internal */
			pipelineStatus?: string | null;
		},
	): ProcessProject | null;
	/** @internal */
	listByInstance(instanceId: string): ProcessProject[];
}

/** @public */
export interface ProcessEventRepoLike {
	create(input: {
		/** @public */
		instanceId: string;
		/** @public */
		eventType: string;
		/** @public */
		data?: Record<string, unknown>;
	}): unknown;
	/** @internal */
	listByInstance(instanceId: string, limit?: number): ProcessEvent[];
}

/** @internal */
export interface LauncherModelConfigServiceLike {
	getSchema(launcherId: string): Promise<LauncherModelConfigSchema | null>;
	preview(
		launcherId: string,
		launcherInput: Record<string, unknown>,
		opts?: {
			/** @internal */
			modelConfig?: LaunchModelConfigInput;
		},
	): Promise<LauncherModelConfigPreview | null>;
}

/** Stable, machine-readable codes returned while preparing a launch. @internal */
export type LaunchPlanPreparationIssueCode =
	| "process_id_mismatch"
	| "invalid_turn_configs_json"
	| "unknown_model_profile"
	| "model_profile_not_allowed"
	| "unknown_llm_turn"
	| "selected_turn_model_requires_selected_turn"
	| "selected_turn_model_requires_llm_turn"
	| "model_required";

/** Complete, presentation-safe diagnostic returned while preparing a launch. @internal */
export interface LaunchPlanPreparationIssue {
	readonly code: LaunchPlanPreparationIssueCode;
	readonly message: string;
}

/** @internal */
export type LaunchPlanPreparationResultLike =
	| {
			/** @internal */
			ok: true;
			/** @internal */
			launchPlan: ProcessLaunchPlan;
			/** @internal */
			modelConfig: LaunchModelConfigInput;
			/** @internal */
			warnings: readonly LaunchPlanPreparationIssue[];
	  }
	| {
			/** @internal */
			ok: false;
			/** Normalized durable plan retained when a scheduled launch is blocked. @internal */
			launchPlan: ProcessLaunchPlan;
			/** @internal */
			modelConfig: LaunchModelConfigInput;
			/** @internal */
			errors: readonly LaunchPlanPreparationIssue[];
	  };

/** @internal */
export interface ProcessLaunchPlanServiceLike {
	prepare(
		launchPlan: ProcessLaunchPlan,
		opts?: {
			/** @internal */
			modelConfig?: LaunchModelConfigInput;
			/** @internal */
			replaceModelConfig?: boolean;
			/** @internal */
			invalidModelConfig?: "reject" | "retain";
		},
	): Promise<LaunchPlanPreparationResultLike>;
}

/** @public */
export interface ProcessEngineResultLike {
	ok: boolean;
	/** @internal */
	code?: string;
	/** @internal */
	message?: string;
	/** @internal */
	process?: ProcessInstance | null;
	/** @internal */
	stage?: "pre_commit" | "post_commit";
	/** @internal */
	data?: unknown;
}

/** @internal */
export interface ProcessActionSummaryLike {
	id: string;
	label: string;
	description?: string | null;
	form?: FormDefinition;
}

/** @internal */
export type ProcessActionExecutionSource = "ui" | "external" | "scheduled";
/** @internal */
export type ProcessActionExecutionOrigin = "web_ui" | "external_interface" | "scheduled";

/** @public */
export type ActionExecutionResultLike =
	| {
			/** @public */
			ok: true;
			/** @internal */
			process: ProcessInstance | null;
			/** @internal */
			data?: Record<string, unknown>;
			/** @internal */
			error?: undefined;
			/** @internal */
			code?: undefined;
			/** @internal */
			stage?: undefined;
	  }
	| {
			/** @public */
			ok: false;
			/** @internal */
			stage: "pre_commit";
			/** @internal */
			error: string;
			/** @internal */
			code?: string;
			/** @internal */
			process?: undefined;
			/** @internal */
			data?: undefined;
	  }
	| {
			/** @public */
			ok: false;
			/** @internal */
			stage: "post_commit";
			/** @internal */
			process: ProcessInstance;
			/** @internal */
			error: string;
			/** @internal */
			code?: string;
			/** @internal */
			data?: Record<string, unknown>;
	  };

/** @internal */
export interface ProcessActionServiceLike {
	listVisibleActions(instanceId: string): readonly ProcessActionSummaryLike[];
	executeAction(
		instanceId: string,
		actionId: string,
		input: Record<string, unknown>,
		opts?: {
			/** @internal */
			source?: ProcessActionExecutionSource;
			/** @internal */
			origin?: ProcessActionExecutionOrigin;
			/** @internal */
			nextTurnModelProfileId?: string | null;
			/** @internal */
			actor?: Actor;
		},
	): Promise<ActionExecutionResultLike>;
}

/** @public */
export interface ExternalObservationInput {
	instanceId: string;
	armingId: string;
	generation: string;
	observation?: {
		/** @public */
		summary: string;
		/** @internal */
		links?: import("@leitwerk-dev/domain").TurnProgressLink[];
		/** @public */
		observedAt: string;
		/** @public */
		subject: string;
		/** @public */
		revision: string;
	};
	refreshError?: string;
	/** Validated business state committed with this subscription generation, without a transition. @internal */
	state?: unknown;
}

/** @public */
export interface ExternalSourceArmingLike {
	/** Process-local arming id. Durable arming identity is { instanceId, id }. @public */
	id: string;
	instanceId: string;
	/** @internal */
	processId: string;
	/** @internal */
	turnId: string;
	/** @internal */
	externalActionId: string;
	/** @internal */
	source: ExternalActionSource;
	resolved: unknown;
	/** Opaque identity of this resolved subscription. @public */
	generation?: string;
}

/** @public */
export interface ExternalSourceFireInput {
	instanceId: string;
	armingId: string;
	/** Reject a superseded subscription instead of queuing its event for a later turn. @internal */
	generation?: string;
	/** @internal */
	input?: Record<string, unknown>;
	event?: Record<string, unknown>;
	mergeKey?: string | null;
}

/** @public */
export interface ExternalSourceServiceLike {
	listArmed(kind: string): readonly ExternalSourceArmingLike[];
	fire(input: ExternalSourceFireInput): Promise<ActionExecutionResultLike>;
	/** Records facts without firing an action or changing lifecycle state. @public */
	observe?(input: ExternalObservationInput): Promise<ActionExecutionResultLike>;
}

/** @internal */
export interface LauncherRecentValuesServiceLike {
	list(launcherId: string): Record<string, readonly string[]>;
	record(launcherId: string, launcherInput: Record<string, unknown>): void;
}

/** @internal */
export interface QueuedProcessInputLike {
	source: InputSource;
	kind: InputKind;
	bodyMarkdown: string;
	target?: ProcessInputTarget | null;
	/** Stable principal that queued this input. Defaults to SYSTEM_ACTOR at persist time. @internal */
	actor?: Actor;
}

/** A prepared restart committed only while the captured waiting position is current. @public */
export interface WaitingProcessRestart {
	expected: {
		/** @public */
		turnId: TurnId;
		/** @public */
		paramsJson: string | null;
		/** @public */
		stateJson: string | null;
	};
	stateJson: string;
	/** Optional repository base change committed with state and turn selection. @public */
	project?: {
		/** @public */
		key: string;
		/** @public */
		expectedBaseBranch: string;
		/** @public */
		baseBranch: string;
	};
}

/** @public */
export interface ProcessEngineLike {
	/** Commit background facts against the snapshot that was read, without a turn attempt. @internal */
	applyProcessObservation(
		instanceId: string,
		input: ProcessObservationUpdate,
	): Promise<ProcessEngineResultLike>;
	/** @internal */
	startProcess(
		instanceId: string,
		startTurnId: TurnId,
		opts?: {
			/** @internal */
			restart?: WaitingProcessRestart;
		},
	): Promise<ProcessEngineResultLike>;
	abortProcess(
		instanceId: string,
		opts?: {
			/** @internal */
			actor?: Actor;
		},
	): Promise<ProcessEngineResultLike>;
	/** Retries the current failed startup or accepted turn; startup retries consume no attempt. @public */
	retryProcess(
		instanceId: string,
		opts?: {
			/** @internal */
			nextTurnModelProfileId?: string | null;
			/** @internal */
			actor?: Actor;
		},
	): Promise<ProcessEngineResultLike>;
	/** Retry a specific accepted failed turn and commit the caller's retry budget with the restart. @internal */
	retryFailedTurnAutomatically?(
		instanceId: string,
		input: AutomaticFailedTurnRetry,
	): Promise<ProcessEngineResultLike>;
	/** Recover only the expected unaccepted startup, using the server's durable retry budget. @public */
	retryStartupAutomatically(
		instanceId: string,
		startRecordId: string,
		options?: {
			/** Guard maintenance decisions against concurrent process or project edits. @internal */
			observation?: ProcessObservationGuard;
		},
	): Promise<
		Omit<ProcessEngineResultLike, "data"> & {
			/** Recovery disposition when the request succeeds. @public */
			data?: AutomaticStartupRecoverySummary;
		}
	>;
	/** @internal */
	continueFailedTurn(
		instanceId: string,
		turnRecordId: string,
		options?: {
			/** @internal */
			prompt?: string | null;
			/** @internal */
			nextTurnModelProfileId?: string | null;
			/** @internal */
			actor?: Actor;
		},
	): Promise<ProcessEngineResultLike>;
	/** @internal */
	queueInputs(
		instanceId: string,
		inputs: readonly QueuedProcessInputLike[],
		opts?: {
			/** @internal */
			dispatchErrorMessage?: string;
			/** @internal */
			actor?: Actor;
		},
	): Promise<ProcessEngineResultLike>;
}

/** @internal */
export interface AutomaticFailedTurnRetry {
	/** Process snapshot on which the watcher based its eligibility and budget checks. @internal */
	expected: ProcessInstance;
	turnRecordId: string;
	/** Namespaced budget entries to compare against the snapshot and commit only with a retry. @internal */
	metadata: Record<string, unknown>;
}

/** Rechecked under the process lock before applying an integration's decision. @internal */
export interface ProcessObservationGuard {
	/** @internal */ expected: ProcessInstance;
	/** @internal */ projectsJson?: string;
	/** Exclusive deadline in milliseconds since the Unix epoch. @internal */
	expiresAt?: number;
}

/** Server-owned compare-and-set for integration maintenance, including running turns. @internal */
export interface ProcessObservationUpdate extends ProcessObservationGuard {
	/** Update coordinates and the process URL atomically against projectsJson. @internal */
	project?: {
		/** @internal */
		id: string;
		/** @internal */
		repoLocator: string;
		/** @internal */
		baseBranch: string;
		/** @internal */
		externalUrl: string;
	};
	/** @internal */ state?: unknown;
	/** Namespaced metadata merged with current scheduling metadata. @internal */ metadata?: Record<
		string,
		unknown
	>;
	/** @internal */ lifecycleStatus?: "completed" | "aborted";
	/** Supersede an accepted or pending execution and return to an existing gated turn. @internal */ interrupt?: ProcessObservationInterruption;
	/** @internal */ preserveUpdatedAt?: boolean;
}

/** @internal */
export interface ProcessObservationInterruption {
	turnId: string;
	reason: string;
}

/** @public */
export interface RegisteredProcessWatcherLike<TConfig = unknown, TEvent = unknown> {
	readonly processId: string;
	/** @internal */
	readonly processDisplayName: string;
	readonly watcherId: string;
	/** @internal */
	readonly watcherLabel: string;
	/** @internal */
	readonly watcherDescription: string;
	/** @internal */
	readonly sourceId: string;
	/** @internal */
	readonly sourceLabel: string;
	readonly enabled: boolean;
	/** @internal */
	readonly configPath: string;
	readonly config: TConfig;
	/** @internal */
	readonly presentation: ProcessWatcherPresentation;
	/** @internal */
	readonly launchModelConfig: LaunchModelConfigInput;
	/** @internal */
	resolveLaunchAttempt(
		event: TEvent,
		ctx?: LauncherContext,
	): Promise<{
		/** @internal */
		launchConfig: ProcessLaunchConfig;
		/** @internal */
		launchPlan: ProcessLaunchPlan;
		/** @internal */
		preparationChecks: readonly LaunchPreparationCheck[];
	} | null>;
}

/** @public */
export interface WatcherLaunchResultLike extends ProgrammaticLaunchResultLike {
	/** This call committed a new process, even if its startup subsequently failed. @public */
	committedNewProcess?: boolean;
}

/** @internal */
export interface ProgrammaticLaunchRequestLike {
	launcherId: string;
	launcherInput: Record<string, unknown>;
	title?: string | null;
	modelConfig?: LaunchModelConfigInput;
	skillIds?: readonly string[];
	/** Trusted, non-secret process metadata merged after launcher resolution. @internal */
	processMetadata?: Record<string, unknown>;
}

/** @public */
export interface ProgrammaticLaunchResultLike {
	launchRunId: string;
	process: ProcessInstance | null;
	error: string | null;
}

/** @public */
export interface LaunchRunServiceLike {
	/** @internal */
	startProgrammatic(
		request: ProgrammaticLaunchRequestLike,
		opts: {
			/** @internal */
			idempotencyKey: string;
			/** @internal */
			actor?: Actor;
		},
	): Promise<ProgrammaticLaunchResultLike>;
	startWatcher<TConfig, TEvent>(
		watcher: RegisteredProcessWatcherLike<TConfig, TEvent>,
		event: TEvent,
		opts: {
			/** @public */
			idempotencyKey: string;
			/** @internal */
			actor?: Actor;
		},
	): Promise<WatcherLaunchResultLike>;
}

/** @public */
export interface ProcessWatcherServiceLike {
	/** @internal */
	listAll(): readonly RegisteredProcessWatcherLike[];
	listBySource<TConfig, TEvent>(
		source: ProcessWatcherSource<TConfig, TEvent>,
	): readonly RegisteredProcessWatcherLike<TConfig, TEvent>[];
}

/** Server-owned telemetry for one due discovery pass. @public */
export interface WatcherCheckReporter {
	/** Returns null when a check for this watcher is already active. @public */
	begin(watcher: Pick<RegisteredProcessWatcherLike, "processId" | "watcherId">): {
		/** Record the creation time of a newly committed process, not a replay. @public */
		started(createdAt: string): void;
		/** Complete this attempt. Errors must be safe to display to operators. @public */
		finish(result: {
			/** @public */ matched: number | null;
			/** @public */ started: number | null;
			/** @public */ error: string | null;
		}): void;
	} | null;
	/** Publish effective criteria resolved by the source outside the overview request. @public */
	present(
		watcher: Pick<RegisteredProcessWatcherLike, "processId" | "watcherId">,
		presentation: ProcessWatcherPresentation,
	): void;
}

/** @public */
export interface PollResultLike {
	/** @internal */
	readonly errors: readonly string[];
}

/** @public */
export interface PollingServiceLike {
	create<T extends PollResultLike>(options: {
		/** @public */
		id: string;
		/** The server aborts the signal on shutdown and waits for the pass to finish. @public */
		pollOnce(signal?: AbortSignal): Promise<T>;
		/** @public */
		isEnabled(): boolean;
		/** @public */
		pollInterval(): string;
		/** @public */
		defaultIntervalMs?: number;
	}): {
		/** @public */
		poll(): Promise<T>;
	};
}

/** @internal */
export interface ProcessQuestionServiceLike {
	listOpen(instanceId?: string): readonly import("@leitwerk-dev/domain").ProcessQuestionRequest[];
	submitAnswers(
		instanceId: string,
		requestId: string,
		draft: readonly import("@leitwerk-dev/domain").QuestionAnswerDraft[],
		actor: Actor,
	): Promise<
		| {
				/** @internal */
				ok: true;
				/** @internal */
				request: import("@leitwerk-dev/domain").ProcessQuestionRequest;
		  }
		| {
				/** @internal */
				ok: false;
				/** @internal */
				code: "not_found" | "not_current" | "invalid";
				/** @internal */
				message: string;
				/** @internal */
				request?: import("@leitwerk-dev/domain").ProcessQuestionRequest;
		  }
	>;
}

/** Current unaccepted worker start, with no worker configuration or credentials. @internal */
export interface CurrentStartupFailureEvidence {
	/** @internal */ startRecordId: string;
	/** @internal */ turnId: TurnId;
	/** @internal */ code: string;
	/** @internal */ episodeStartedAt: string;
	/** @internal */ automaticRetry: AutomaticStartupRecoverySummary;
}

/** Server-verified evidence for the current accepted, failed LLM attempt. @internal */
export interface CurrentTurnFailureEvidence {
	/** Execution includes any evidence of preparation completing, prompting or a result. @internal */
	phase: "preparation" | "execution";
	/** @internal */ startRecordId: string;
	/** @internal */ turnId: TurnId;
	/** @internal */ errorSummary: string | null;
	/** @internal */ failureCode: TurnFailureCode | null;
}

/** @public */
export interface CoreServerSetupDeps {
	/** Trusted server maintenance may reuse project-bound durable operations without a worker. @internal */
	callIntegrationTool?(
		process: ProcessInstance,
		projectKey: string,
		name: string,
		args: Record<string, unknown>,
		signal: AbortSignal,
	): Promise<unknown>;
	/** Inspect server-owned evidence for the currently parked failed turn attempt, if any. @internal */
	inspectCurrentTurnFailure?(instanceId: string): CurrentTurnFailureEvidence | null;
	/** Inspect a failed bootstrap before the selected turn was accepted. @internal */
	inspectCurrentStartupFailure?(instanceId: string): CurrentStartupFailureEvidence | null;
	/** Enumerate current failures without loading process state or prompts. @internal */
	listCurrentStartupFailures?(processId: string): Array<{
		/** @internal */ instanceId: string;
		/** @internal */ startRecordId: string;
		/** @internal */ turnId: TurnId;
	}>;
	/** @internal */
	serverBaseUrl: string;
	/** @internal */
	processWorkspacesDir?: string;
	/** Durable external write deduplication log supplied by the server. @public */
	externalWrites: ExternalWriteLogRepoLike;
	/** Cross-process publication reservations and receipts. @internal */
	publications: PublicationStore;
	processes: ProcessRepoLike;
	projects: ProcessProjectRepoLike;
	events: ProcessEventRepoLike;
	commands: ProcessEngineLike;
	externalSources: ExternalSourceServiceLike;
	processWatchers?: ProcessWatcherServiceLike;
	watcherChecks?: WatcherCheckReporter;
	launchRuns: LaunchRunServiceLike;
	polling: PollingServiceLike;
	/** Registration boundary for secret-backed repository credential extensions. @internal */
	repositoryCredentials: RepositoryCredentialRegistrar;
}

/** Host capabilities exposed to operator-channel extensions. @internal */
export interface OperatorChannelDeps {
	processActions: ProcessActionServiceLike;
	launcherService: ProcessLauncherService;
	launcherRecentValues: LauncherRecentValuesServiceLike;
	launcherModelConfigs: LauncherModelConfigServiceLike;
	launchPlans: ProcessLaunchPlanServiceLike;
	processModelSelection?: ProcessModelSelectionServiceLike;
	/** Durable active-turn questions for trusted operator-channel extensions. @internal */
	processQuestions?: ProcessQuestionServiceLike;
	/** Server-owned managed result images, available to trusted delivery extensions. @internal */
	resultImages?: {
		/** @internal */
		get(instanceId: string, turnRecordId: string, imageId: string): Promise<Uint8Array | null>;
	};
}

/** @internal */
export type ProcessModelSelectionPreviewFailureCode =
	| "process_not_found"
	| "instance_tree_unavailable";

/** @internal */
export type ProcessModelSelectionPreviewResultLike =
	| ProcessActionModelPreview
	| {
			/** @internal */
			kind: "operational_failure";
			/** @internal */
			code: ProcessModelSelectionPreviewFailureCode;
	  };

/** @internal */
export interface ProcessModelSelectionServiceLike {
	listAvailableProfiles(instanceId: string): readonly ModelProfileOptionSummary[] | null;
	preview(
		instanceId: string,
		actionId: string,
		input: Record<string, unknown>,
	): Promise<ProcessModelSelectionPreviewResultLike>;
}

/** @public */
export const coreHostCapabilities = {
	/** @public */
	serverSetup: createCapabilityToken<CoreServerSetupDeps>("core:serverSetup"),
	/** @internal */
	operatorChannel: createCapabilityToken<OperatorChannelDeps>("core:operatorChannel"),
} as const;
