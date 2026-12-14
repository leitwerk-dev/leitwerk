import type {
	Actor,
	AutomaticStartupRecoverySummary,
	DurableModelSelection,
	FutureExecutionBlockReason,
	LaunchModelConfigInput,
	LaunchRun,
	ProcessEvent,
	ProcessFlowView,
	ProcessInput,
	ProcessInstance,
	ProcessLeafOutcomeSnapshot,
	ProcessProject,
	ProcessQuestionRequest,
	ProcessRowSlot,
	ProcessSelectedTurnModelSource,
	ProcessToolApprovalRequest,
	ProcessTurnAnnotation,
	ProcessTurnRecord,
	ProcessTurnType,
	QuestionAnswerDraft,
	SerializedProcessGraph,
	SparseModelConfigPatch,
	TurnProgressReport,
	WorkerLease,
} from "@leitwerk-dev/domain";
import type { CompactActiveTurnSnapshot } from "./compact-turn-summary.js";
import type {
	ActionFormDefinition,
	ActionFormFieldDefinition,
	FormFieldOptionDefinition,
} from "./form-contract.js";
import type {
	LauncherReadiness,
	LauncherValidationError,
	UiLauncherSummaryBase,
} from "./launcher-contract.js";
import type {
	PrimaryPathSnapshot,
	PrimaryPathStreamingAssistantSnapshot,
	PrimaryPathToolCallSnapshot,
	PrimaryPathTraceItemSnapshot,
	TurnUsageSnapshot,
} from "./primary-path-snapshot.js";
import type { SkillRevisionProvenance } from "./skill-pack.js";
import type { ToolCallRendererDefinition } from "./tool-renderer-contract.js";
import type { UsageCostSnapshot, UsageTokenCounts } from "./usage-snapshot.js";

/** @internal */
export interface StartLaunchRunResponseBody {
	/** @internal */
	launchRunId: string;
	/** @internal */
	instanceId: string | null;
}

/** @internal */
export interface LaunchRunResponseBody {
	/** @internal */
	launchRun: LaunchRun;
}

/** @internal */
export interface ProcessLaunchRunsResponseBody {
	/** @internal */
	launchRuns: LaunchRun[];
}

/** Current session only; excluded from bootstrap and worker contracts. @internal */
export interface UserInformationResponseBody {
	/** @internal */
	providerId: string;
	/** @internal */
	issuer: string;
	/** @internal */
	subject: string;
	/** @internal */
	loginAt: string;
	/** @internal */
	idTokenClaims: Record<string, unknown>;
	/** @internal */
	userInfoClaims: Record<string, unknown> | null;
	/** @internal */
	facts: {
		/** @internal */
		identity: string;
		/** @internal */
		email: string | null;
		/** @internal */
		emailVerified: boolean;
		/** @internal */
		groups: string[];
	};
}

/** @internal */
export interface AuthMeResponseBody {
	/** @internal */
	authEnabled: boolean;
	/** OIDC session information is available separately, never embedded here. @internal */
	userInformationAvailable?: boolean;
	/** @internal */
	actor: Actor | null;
}

/** @internal */
export interface SessionTransferOperationView {
	/** @internal */
	attemptId: string;
	/** @internal */
	phase: string;
	/** @internal */
	blocksManualTurns: boolean;
}

/** @internal */
export interface ProcessListItem {
	/** @internal */
	process: ProcessInstance;
	/** @internal */
	projects: ProcessProject[];
	/** @internal */
	workerLease: WorkerLease | null;
	/** @internal */
	processDisplayName: string | null;
}

/** @internal */
export type ScheduleMode = "now" | "once" | "cron";

/** @internal */
export type ScheduleConfigInput = {
	/** @internal */
	mode: ScheduleMode;
	/** @internal */
	runAt?: string | null;
	/** @internal */
	cronExpression?: string | null;
};

/** @internal */
export interface FutureExecutionBaseSummary {
	/** @internal */
	id: string;
	/** @internal */
	kind: "launch" | "action";
	/** @internal */
	scheduleKind: "once" | "cron";
	/** @internal */
	processId: string;
	/** @internal */
	nextRunAt: string;
	/** @internal */
	cronExpression: string | null;
	/** @internal */
	title: string;
	/** @internal */
	subtitle: string;
	/** @internal */
	status?: "scheduled" | "blocked";
	/** @internal */
	modelSelection?: DurableModelSelection | null;
	/** @internal */
	blockedReason?: FutureExecutionBlockReason | null;
}

/** @internal */
export type LauncherModelConfigDefaults = LaunchModelConfigInput;

/** @internal */
export interface FutureLaunchSummary extends FutureExecutionBaseSummary {
	/** @internal */
	kind: "launch";
	/** @internal */
	launcherId: string;
	/** @internal */
	launcherLabel: string;
	/** @internal */
	launchTitle: string | null;
	/** @internal */
	launcherInput: Record<string, unknown>;
	/** @internal */
	skillIds: string[];
	/** @internal */
	modelConfig: LauncherModelConfigDefaults;
}

/** @internal */
export interface FutureActionSummary extends FutureExecutionBaseSummary {
	/** @internal */
	kind: "action";
	/** @internal */
	instanceId: string;
	/** @internal */
	actionId: string;
	/** @internal */
	actionLabel: string;
	/** @internal */
	nextTurnModelProfileId: string | null;
}

/** @internal */
export type FutureExecutionSummary = FutureLaunchSummary | FutureActionSummary;

/** @internal */
export type ProcessActionFieldDefinition = ActionFormFieldDefinition;
/** @internal */
export type ProcessActionFormDefinition = ActionFormDefinition;

/** @internal */
export type ProcessActionPreviewSummary = {
	/** @internal */
	kind: "turn" | "terminal";
	/** @internal */
	turnId: string | null;
	/** @internal */
	turnKind: ProcessTurnType | null;
	/** @internal */
	description: string;
};

/** @internal */
export interface ProcessActionSummary {
	/** @internal */
	id: string;
	/** @internal */
	label: string;
	/** @internal */
	description: string | null;
	/** @internal */
	preview: ProcessActionPreviewSummary | null;
	/** @internal */
	supportsScheduling: boolean;
	/** @internal */
	supportsNextTurnModelOverride: boolean;
	/** @internal Action can abort the process. */
	destructive?: boolean;
	/** @internal */
	form?: ProcessActionFormDefinition;
}

/** @internal */
export interface ScheduledActionDetail {
	/** @internal */
	id: string;
	/** @internal */
	nextRunAt: string;
	/** @internal */
	actionId: string;
	/** @internal */
	actionLabel: string;
	/** @internal */
	input: Record<string, unknown>;
	/** @internal */
	nextTurnModelProfileId: string | null;
	/** @internal */
	status?: "scheduled" | "blocked";
	/** @internal */
	modelSelection?: DurableModelSelection | null;
	/** @internal */
	blockedReason?: FutureExecutionBlockReason | null;
	/** @internal */
	action: ProcessActionSummary;
}

/** @internal */
export type ProcessActionModelResolutionSource =
	| ProcessSelectedTurnModelSource
	| "persisted_selection"
	| "none";

/** @internal */
export interface ProcessActionModelResolutionPreview {
	/** @internal */
	status: "resolved" | "none" | "error";
	/** @internal */
	modelProfileId: string | null;
	/** @internal */
	source: ProcessActionModelResolutionSource | null;
	/** @internal */
	error: string | null;
}

/** @internal */
export interface ProcessActionWarmPromptCacheContext {
	/** @internal */
	previousModelProfileId: string;
	/** @internal */
	compatibleModelProfileIds: readonly string[];
	/** @internal */
	expiresAt: string;
}

/** @internal */
export interface ProcessActionModelPreview {
	/** @internal */
	kind: "llm_turn" | "not_applicable" | "unavailable";
	/** @internal */
	turnId: string | null;
	/** @internal */
	description: string | null;
	/** @internal */
	resolvedModel?: ProcessActionModelResolutionPreview;
	/** @internal */
	warmPromptCache?: ProcessActionWarmPromptCacheContext;
	/** @internal */
	unavailableReason?:
		| "action_not_found"
		| "action_not_visible"
		| "invalid_action_input"
		| "action_failed";
	/** @internal */
	unavailableMessage?: string | null;
}

/** @internal */
export type ProcessExternalSourceSummary = {
	/** @internal */
	id: string;
	/** @internal */
	kind: string;
	/** @internal */
	externalActionId?: string;
	/** @internal */
	sourceKind?: string;
	/** @internal */
	label: string | null;
	/** @internal */
	description: string | null;
};

/** @internal */
export type ProcessExternalTriggerSummary = ProcessExternalSourceSummary;

/** @internal */
export interface ProcessSelectedTurnSummary {
	/** @internal */
	turnId: string;
	/** @internal */
	kind: ProcessTurnType;
	/** @internal */
	description: string;
	/** @internal */
	commentary: string | null;
	/** @internal */
	externalTriggers: ProcessExternalSourceSummary[];
	/** Present while a server-side condition is holding this turn. @internal */
	readiness?: {
		/** @internal */
		message: string | null;
		/** @internal */
		nextCheckAt: string | null;
	};
}

/** @internal */
export type ModelProfileAvailability = "available" | "unavailable" | "stale";

/** @internal */
export type ModelProfileOptionSummary = {
	/** Independent of cached availability; includes failed requirement origins. @internal */
	policyReason?: string;
	/** @internal */
	labels?: readonly string[];
	/** @internal */
	default?: boolean;
	/** @internal */
	id: string;
	/** @internal */
	label: string;
	/** @internal */
	description: string;
	/** @internal */
	availability: ModelProfileAvailability;
	/** @internal */
	safeReason?: string | null;
	/** @internal */
	checkedAt?: string | null;
};

/** @internal */
export interface ProviderOptionChoiceSummary {
	/** @internal */
	value: string;
	/** @internal */
	label: string;
}

/** @internal */
export interface ProviderOptionFieldSummary {
	/** @internal */
	id: string;
	/** @internal */
	label: string;
	/** @internal */
	required: boolean;
	/** @internal */
	minLength: number | null;
	/** @internal */
	maxLength: number | null;
	/** @internal */
	defaultValue: string | null;
	/** Advisory values. Values outside this list can still be valid. @internal */
	choices: readonly ProviderOptionChoiceSummary[];
}

/** @internal */
export interface ModelProviderOptionsResponseBody {
	/** @internal */
	modelProfileId: string;
	/** @internal */
	providerId: string;
	/** @internal */
	fields: readonly ProviderOptionFieldSummary[];
	/** @internal */
	choicesStatus: "available" | "unavailable";
	/** @internal */
	choicesUnavailableReason: string | null;
}

/** @internal */
export type ProcessModelConfigPatch = SparseModelConfigPatch;

/** @internal */
export interface ProcessModelConfigResponseBody {
	/** @internal */
	modelConfiguration: ProcessModelConfigurationView;
}

/** @internal */
export interface ProcessTurnModelConfigurationView {
	/** A system-purpose model cannot be overridden per instance. @internal */
	fixedModelProfileId?: string | null;
	/** @internal */
	effectiveModelProfileId?: string | null;
	/** @internal */
	effectiveSource?: ProcessActionModelResolutionSource;
	/** @internal */
	effectiveError?: string;
	/** @internal */
	turnId: string;
	/** @internal */
	description: string;
	/** @internal */
	pathType: string;
	/** @internal */
	processConfigModelProfileId: string | null;
	/** @internal */
	instanceModelProfileId: string | null;
	/** @internal */
	effectiveConfiguredModelProfileId: string | null;
	/** @internal */
	source: "instance" | "process_config" | "default";
}

/** @internal */
export type ProcessModelConfigurationIssueView = {
	/** @internal */
	code: "invalid_turn_configs_json";
	/** @internal */
	reason: "invalid_json" | "not_object" | "turn_config_not_object";
	/** @internal */
	turnId?: string;
};

/** @internal */
export interface ProcessModelConfigurationView {
	/** @internal */
	excludedProfiles?: Readonly<Record<string, readonly ModelProfileOptionSummary[]>>;
	/** @internal */
	profilesByTurn?: Readonly<Record<string, readonly ModelProfileOptionSummary[]>>;
	/** @internal */
	state:
		| {
				/** @internal */
				kind: "ready";
		  }
		| {
				/** @internal */
				kind: "blocked";
				/** @internal */
				issues: readonly ProcessModelConfigurationIssueView[];
		  };
	/** @internal */
	availableProfiles: readonly ModelProfileOptionSummary[];
	/** @internal */
	effectiveSelectedTurn: {
		/** @internal */
		turnId: string;
		/** @internal */
		description: string;
		/** @internal */
		modelProfileId: string;
		/** @internal */
		source: ProcessActionModelResolutionSource;
	} | null;
	/** @internal */
	defaultModel: {
		/** @internal */
		processConfigModelProfileId: string | null;
		/** @internal */
		instanceModelProfileId: string | null;
		/** @internal */
		effectiveModelProfileId: string | null;
		/** @internal */
		source: "instance" | "process_config" | "catalog_default" | "none";
	};
	/** @internal */
	turns: readonly ProcessTurnModelConfigurationView[];
}

/** @internal */
export type ProcessRunToolParameterView = {
	/** @internal */
	name: string;
	/** @internal */
	type: string;
	/** @internal */
	description: string;
	/** @internal */
	required: boolean;
};

/** @internal */
export type ProcessRunToolView = {
	/** @internal */
	name: string;
	/** @internal */
	description: string;
	/** @internal */
	parameters: readonly ProcessRunToolParameterView[];
};

/** @internal */
export type ProcessRunTurnView = {
	/** Current definition schema, not an execution snapshot. @internal */
	definitionContract?: unknown;
	/** @internal */
	integrationToolNames?: readonly string[];
	/** @internal */
	turnId: string;
	/** @internal */
	description: string;
	/** @internal */
	pathType: string;
	/** @internal */
	consumedProducts: readonly string[];
	/** @internal */
	publishedProducts: readonly string[];
	/** @internal */
	activePiToolNames: readonly string[];
	/** @internal */
	outcomeActions: readonly ProcessRunToolView[];
};

/** @internal */
export type ProcessRunDetailsView = {
	/** @internal */
	systemPrompt: string | null;
	/** @internal */
	appendSystemPrompt: string | null;
	/** @internal */
	availablePiToolNames: readonly string[];
	/** @internal */
	turns: readonly ProcessRunTurnView[];
};

/** @internal */
export interface ProcessLaunchConfigurationParameterView {
	/** Presentation-safe original value. @internal */
	rawValue?: unknown;
	/** @internal */
	fieldId: string;
	/** @internal */
	label: string;
	/** @internal */
	value: string | null;
}

/** @internal */
export interface ProcessLaunchConfigurationProjectView {
	/** @internal */
	key: string;
	/** @internal */
	repoLocator: string;
	/** @internal */
	repoLocatorKind: ProcessProject["repoLocatorKind"];
	/** @internal */
	baseBranch: string;
	/** @internal */
	workBranch: string | null;
	/** @internal */
	externalId: string | null;
	/** @internal */
	externalUrl: string | null;
	/** @internal */
	pipelineStatus: string | null;
}

/** @internal */
export interface ProcessLaunchConfigurationView {
	/** @internal */
	launcherId: string | null;
	/** @internal */
	launcherLabel: string | null;
	/** @internal */
	launcherSchemaTitle: string | null;
	/** @internal */
	paramsParseError: string | null;
	/** @internal */
	parameters: readonly ProcessLaunchConfigurationParameterView[];
	/** @internal */
	projects: readonly ProcessLaunchConfigurationProjectView[];
}

/** @internal */
export interface PiSessionUsageSnapshot extends UsageTokenCounts {
	/** @internal */
	cost?: UsageCostSnapshot;
}

/** @internal */
export type PiSessionTextContentBlock = {
	/** @internal */
	type: "text";
	/** @internal */
	text: string;
};

/** @internal */
export type PiSessionThinkingContentBlock = {
	/** @internal */
	type: "thinking";
	/** @internal */
	thinking: string;
	/** @internal */
	redacted?: boolean;
};

/** @internal */
export type PiSessionToolCallContentBlock = {
	/** @internal */
	type: "toolCall";
	/** @internal */
	id: string;
	/** @internal */
	name: string;
	/** @internal */
	arguments: Record<string, unknown>;
};

/** @internal */
export type PiSessionImageContentBlock = {
	/** @internal */
	type: "image";
	/** @internal */
	data: string;
	/** @internal */
	mimeType: string;
};

/** @internal */
export type PiSessionContentBlock =
	| PiSessionTextContentBlock
	| PiSessionThinkingContentBlock
	| PiSessionToolCallContentBlock
	| PiSessionImageContentBlock;

/** @internal */
export interface PiSessionMessageRecord {
	/** @internal */
	role?: string;
	/** @internal */
	content?: string | PiSessionContentBlock[];
	/** @internal */
	toolCallId?: string;
	/** @internal */
	toolName?: string;
	/** @internal */
	details?: unknown;
	/** @internal */
	isError?: boolean;
	/** @internal */
	usage?: PiSessionUsageSnapshot;
	/** @internal */
	stopReason?: string;
	/** @internal */
	errorMessage?: string;
	/** @internal */
	provider?: string;
	/** @internal */
	model?: string;
	/** @internal */
	timestamp?: number;
}

/** @internal */
export interface PiSessionEntry {
	/** @internal */
	type: string;
	/** @internal */
	id: string;
	/** @internal */
	parentId: string | null;
	/** @internal */
	timestamp: string;
	/** @internal */
	message?: PiSessionMessageRecord;
	/** @internal */
	targetId?: string;
	/** @internal */
	label?: string;
}

/** @internal */
export interface ProcessDiagnosticsData {
	/** @internal */
	process: ProcessInstance;
	/** @internal */
	projects: ProcessProject[];
	/** @internal */
	inputs: ProcessInput[];
	/** @internal */
	events: ProcessEvent[];
	/** @internal */
	leafOutcomeSnapshots: ProcessLeafOutcomeSnapshot[];
	/** @internal */
	turnRecords: ProcessTurnRecord[];
	/** @internal */
	turnAnnotations: ProcessTurnAnnotation[];
	/** @internal */
	workerLease: WorkerLease | null;
	/** @internal */
	processDisplayName: string | null;
	/** @internal */
	processGraph: SerializedProcessGraph;
	/** @internal */
	processFlow: ProcessFlowView;
	/** @internal */
	piSessionEntries: PiSessionEntry[];
	/** @internal */
	definesLeafOutcome: boolean;
	/** @internal */
	selectedTurn?: ProcessSelectedTurnSummary | null;
	/** @internal */
	scheduledAction?: ScheduledActionDetail | null;
	/** @internal */
	modelConfiguration: ProcessModelConfigurationView;
	/** @internal */
	runDetails: ProcessRunDetailsView;
	/** @internal */
	launchConfiguration: ProcessLaunchConfigurationView;
	/** @internal */
	actions: ProcessActionSummary[];
	/** @internal */
	toolRenderers: ToolCallRendererDefinition[];
}

/** @internal */
export interface ProcessDetailData extends ProcessDiagnosticsData {
	/** @internal */
	primaryPath: PrimaryPathSnapshot;
}

/** @internal */
export interface LauncherModelConfigSchema {
	/** Empty key denotes process preference; other keys are turn IDs. @internal */
	excludedProfiles?: Readonly<Record<string, readonly ModelProfileOptionSummary[]>>;
	/** @internal */
	profilesByTurn?: Readonly<Record<string, readonly ModelProfileOptionSummary[]>>;
	/** @internal */
	availableProfiles: readonly ModelProfileOptionSummary[];
	/** @internal */
	llmTurns: ReadonlyArray<{
		/** @internal */
		turnId: string;
		/** @internal */
		description: string;
	}>;
}

/** @internal */
export type LauncherDefaultModelPreview = {
	/** @internal */
	source: "instance_default" | "process_config_default" | "catalog_default" | "none";
	/** @internal */
	profile: ModelProfileOptionSummary | null;
};

/** @internal */
export interface LauncherTurnModelConfigPreview {
	/** @internal */
	turnId: string;
	/** @internal */
	description: string;
	/** @internal */
	effective: {
		/** @internal */
		explanation?: string;
		/** @internal */
		error?: string;
		/** @internal */
		source: ProcessActionModelResolutionSource;
		/** @internal */
		profile: ModelProfileOptionSummary | null;
	};
}

/** @internal */
export type LauncherModelConfigPreview = {
	/** @internal */
	settingsSubjectId?: string;
	/** @internal */
	settingsExplanations?: readonly string[];
	/** @internal */
	defaultModel: LauncherDefaultModelPreview;
	/** @internal */
	turns: readonly LauncherTurnModelConfigPreview[];
};

/** @internal */
export type UiLauncherSummary = UiLauncherSummaryBase & {
	/** @internal */
	modelConfigSchema?: LauncherModelConfigSchema;
	/** @internal */
	processFlow?: ProcessFlowView;
};

/** @internal */
export type ProcessRetryConfig = {
	/** @internal */
	launcherId: string;
	/** @internal */
	title: string | null;
	/** @internal */
	launcherInput: Record<string, unknown>;
	/** @internal */
	skillIds: string[];
	/** @internal */
	modelConfig: LauncherModelConfigDefaults;
};

/** @internal */
export type WatcherLaunchModelSummary = {
	/** @internal */
	defaultModelProfileId: string | null;
	/** @internal */
	turnConfigs: Array<{
		/** @internal */
		turnId: string;
		/** @internal */
		modelProfileId: string | null;
	}>;
};

/** @public */
export interface WatcherPresentationField {
	/** @public */
	label: string;
	/** @public */
	value: string;
	/** @internal */
	format?: "text" | "code";
}

/** @internal */
export type WatcherStatus = "healthy" | "checking" | "failing" | "overdue" | "pending" | "disabled";

/** @internal */
export interface WatcherCheckSummary {
	/** @internal */
	startedAt: string;
	/** @internal */
	finishedAt: string;
	/** @internal */
	durationMs: number | null;
	/** @internal */
	matched: number | null;
	/** @internal */
	started: number | null;
	/** @internal */
	error: string | null;
}

/** @internal */
export interface WatcherTelemetry {
	/** @internal */
	status: WatcherStatus;
	/** @internal */
	lastCheckAt: string | null;
	/** @internal */
	lastSuccessfulCheckAt: string | null;
	/** @internal */
	lastProcessStartedAt: string | null;
	/** @internal */
	recentChecks: WatcherCheckSummary[];
}

/** @internal */
export interface WatcherSummary extends WatcherTelemetry {
	/** @internal */
	pollInterval: string | null;
	/** @internal */
	processId: string;
	/** @internal */
	processDisplayName: string;
	/** @internal */
	watcherId: string;
	/** @internal */
	label: string;
	/** @internal */
	description: string;
	/** @internal */
	sourceId: string;
	/** @internal */
	sourceLabel: string;
	/** @internal */
	enabled: boolean;
	/** @internal */
	configPath: string;
	/** @internal */
	targetSummary: string;
	/** @internal */
	details: WatcherPresentationField[];
	/** @internal */
	launchModel: WatcherLaunchModelSummary;
}

/** @internal */
export interface SkillUsageSummary {
	/** @internal */
	attachedAllTime: number;
	/** @internal */
	attachedLast30Days: number;
	/** @internal */
	invokedAllTime: number;
	/** @internal */
	invokedLast30Days: number;
}

/** @internal */
export interface SkillRepositorySummary {
	/** @internal */
	id: string;
	/** @internal */
	label: string;
	/** @internal */
	url: string;
	/** @internal */
	ref: string;
	/** @internal */
	path: string;
	/** @internal */
	lastRefreshedAt: string | null;
	/** @internal */
	error: string | null;
}

/** @internal */
export interface SkillCatalogItem {
	/** @internal */
	repositoryId: string;
	/** @internal */
	id: string;
	/** @internal */
	label: string;
	/** @internal */
	description: string | null;
	/** @internal */
	sourcePath: string;
	/** @internal */
	sourceRevision: string;
	/** @internal */
	registered: boolean;
	/** @internal */
	updateAvailable: boolean;
	/** @internal */
	conflict: boolean;
	/** @internal */
	stale: boolean;
	/** @internal */
	modelInvocable: boolean;
	/** @internal */
	usage: SkillUsageSummary;
}

/** @internal */
export type SkillRegistrationKind = "configuration" | "catalog" | "extension" | "bundled";

/** @internal */
export interface InstalledSkillCatalogItem {
	/** @internal */
	ownerExtensionId?: string | null;
	/** @internal */
	provenance?: SkillRevisionProvenance | null;
	/** @internal */
	id: string;
	/** @internal */
	label: string;
	/** @internal */
	description: string | null;
	/** @internal */
	activeRevisionId: string;
	/** @internal */
	activeSourceRevision: string | null;
	/** @internal */
	registrationKind: SkillRegistrationKind;
	/** Owning extension for automatically available bundled skills. @internal */
	sourceExtensionId?: string;
	/** @internal */
	sourceRepositoryId: string | null;
	/** @internal */
	updateAvailable: boolean;
	/** @internal */
	modelInvocable: boolean;
	/** @internal */
	usage: SkillUsageSummary;
}

/** @internal */
export interface SkillRevisionSummary {
	/** @internal */
	provenance?: SkillRevisionProvenance | null;
	/** @internal */
	id: string;
	/** @internal */
	sourceRevision: string | null;
	/** @internal */
	importedAt: string;
	/** @internal */
	active: boolean;
}

/** @internal */
export interface SkillUsageProcessSummary {
	/** @internal */
	instanceId: string;
	/** @internal */
	title: string;
	/** @internal */
	attachedAt: string;
	/** @internal */
	invocationCount: number;
	/** @internal */
	lastInvokedAt: string | null;
}

/** @internal */
export interface SkillCatalogDetail extends SkillCatalogItem {
	/** @internal */
	skillMarkdown: string;
	/** @internal */
	processes: SkillUsageProcessSummary[];
}

/** @internal */
export interface InstalledSkillCatalogDetail extends InstalledSkillCatalogItem {
	/** @internal */
	skillMarkdown: string;
	/** @internal */
	processes: SkillUsageProcessSummary[];
	/** @internal */
	revisions: SkillRevisionSummary[];
}

/** @internal */
export type ErrorResponseBody = {
	/** @internal */
	error?: string | null;
	/** @internal */
	code?: string | null;
};

/** @internal */
export type ProcessesListResponseBody = {
	/** @internal */
	processes: ProcessListItem[];
	/** @internal */
	futureExecutions: FutureExecutionSummary[];
};

/** @internal */
export interface ProcessOverviewItem extends ProcessRowSlot {
	/** @internal */
	processDisplayName: string | null;
	/** Nullable durable title before external-id/instance-id display fallback. @internal */
	processTitle: string | null;
	/** @internal */
	initialPromptPreview: string | null;
	/** @internal */
	createdAt: string;
	/** @internal */
	updatedAt: string;
	/** @internal */
	closedAt: string | null;
}

/** @internal */
interface FutureExecutionOverviewItemBase
	extends Omit<FutureExecutionBaseSummary, "kind" | "subtitle" | "modelSelection"> {
	/** @internal */
	initialPromptPreview: string | null;
}

/** @internal */
export interface FutureLaunchOverviewItem extends FutureExecutionOverviewItemBase {
	/** @internal */
	kind: "launch";
	/** @internal */
	instanceId: null;
	/** @internal */
	launcherId: string;
	/** @internal */
	launcherLabel: string;
}

/** @internal */
export interface FutureActionOverviewItem extends FutureExecutionOverviewItemBase {
	/** @internal */
	kind: "action";
	/** @internal */
	instanceId: string;
	/** @internal */
	actionId: string;
	/** @internal */
	actionLabel: string;
}

/** @internal */
export type FutureExecutionOverviewItem = FutureLaunchOverviewItem | FutureActionOverviewItem;

/** @internal */
export interface ProcessesOverviewResponseBody {
	/** @internal */
	processes: ProcessOverviewItem[];
	/** @internal */
	futureExecutions: FutureExecutionOverviewItem[];
	/** True when the bounded overview response omitted rows. @internal */
	truncated: boolean;
}

/** @internal */
export type ProcessSidebarBucket = "error" | "waiting" | "running" | "future";

/** @internal */
export interface ProcessSidebarType {
	/** @internal */
	processId: string;
	/** @internal */
	displayName: string;
	/** @internal */
	counts: Record<ProcessSidebarBucket, number>;
}

/** @internal */
export interface ProcessSidebarSummaryResponseBody {
	/** @internal */
	types: ProcessSidebarType[];
}

/** @internal */
export interface ProcessSidebarInstance {
	/** @internal */
	id: string;
	/** @internal */
	kind: "process" | "action" | "start" | "cron";
	/** Process instance for current work and delayed actions; schedule ID otherwise. @internal */
	targetId: string;
	/** @internal */
	title: string;
	/** @internal */
	selectedTurnId: string | null;
	/** @internal */
	status: "error" | "waiting" | "active" | "discovered" | "blocked" | "scheduled";
	/** @internal */
	bucket: ProcessSidebarBucket;
	/** Last update for current work; next run for scheduled work. @internal */
	at: string;
}

/** @internal */
export interface ProcessSidebarInstancesResponseBody {
	/** @internal */
	items: ProcessSidebarInstance[];
	/** Null on the final page. @internal */
	nextOffset: number | null;
}

/** @internal */
export interface ProcessBrowsePagination {
	/** @internal */
	limit: number;
	/** @internal */
	offset: number;
	/** @internal */
	total: number;
	/** @internal */
	processTotal: number;
	/** @internal */
	futureExecutionTotal: number;
	/** @internal */
	hasMore: boolean;
}

/** @internal */
export interface ProcessBrowseFacets {
	/** @internal */
	statusCounts: Record<
		"all" | "running" | "scheduled" | "needs_attention" | "completed" | "aborted",
		number
	>;
	/** @internal */
	processTypes: Array<{
		/** @internal */
		value: string;
		/** @internal */
		label: string;
		/** @internal */
		count: number;
	}>;
}

/** @internal */
export type ProcessBrowseItem =
	| {
			/** @internal */
			kind: "process";
			/** @internal */
			item: ProcessOverviewItem;
	  }
	| {
			/** @internal */
			kind: "future";
			/** @internal */
			item: FutureExecutionOverviewItem;
	  };

/** @internal */
export interface ProcessBrowseResponseBody {
	/** Globally sorted page. The browser must preserve this server-owned order. @internal */
	items: ProcessBrowseItem[];
	/** @internal */
	pagination: ProcessBrowsePagination;
	/** @internal */
	facets: ProcessBrowseFacets;
}

/** @internal */
export type TurnTraceToolCallSnapshot = Omit<PrimaryPathToolCallSnapshot, "result"> & {
	/** @internal */
	resultText: string | null;
	/** @internal */
	truncated: boolean;
};

/** @internal */
export type TurnPiInputPartRole = "user" | "system" | "unknown";

/** @internal */
export interface TurnPiInputPart {
	/** @internal */
	role: TurnPiInputPartRole;
	/** @internal */
	text: string;
	/** @internal */
	createdAt: string;
}

/** @internal */
export interface TurnPiInputSnapshot {
	/** @internal */
	parts: TurnPiInputPart[];
	/** @internal */
	fullPrompt: string;
	/** @internal */
	createdAt: string;
	/** @internal */
	userInput?: string | null;
}

/** @internal */
export interface TurnTraceSnapshot {
	/** @internal */
	assistant: PrimaryPathStreamingAssistantSnapshot;
	/** @internal */
	toolCalls: TurnTraceToolCallSnapshot[];
	/** @internal */
	traceItems: PrimaryPathTraceItemSnapshot[];
	/** @internal */
	usage: TurnUsageSnapshot | null;
	/** @internal */
	piInput: TurnPiInputSnapshot | null;
}

/** @internal */
export interface TurnTracePreview {
	/** @internal */
	turnRecordId: string;
	/** @internal */
	assistantTextPreview: string;
	/** @internal */
	assistantTextTruncated: boolean;
	/** @internal */
	thinkingPreview: string;
	/** @internal */
	thinkingPreviewTruncated: boolean;
	/** @internal */
	toolCallCount: number;
	/** @internal */
	traceItemCount: number;
	/** @internal */
	hasReasoningDetails: boolean;
	/** @internal */
	usage: TurnUsageSnapshot | null;
	/** @internal */
	piInput: {
		/** @internal */
		createdAt: string | null;
		/** @internal */
		partCount: number;
		/** @internal */
		userInputPreview: string | null;
	} | null;
}

/** @internal */
export type ProcessTimelineTurnPresentation =
	| "llm_turn"
	| "automatic_turn"
	| "operator_decision"
	| "external_trigger";

/** Item identity of one mapped LLM turn execution. @internal */
export interface ProcessTimelineIteration {
	/** @internal */
	runId: string;
	/** @internal */
	itemKey: string;
	/** Zero-based position in the frozen order. @internal */
	index: number;
	/** @internal */
	count: number;
	/** @internal */
	label: string;
}

/** @internal */
export interface ProcessTimelineTurnSummary {
	/** @internal */
	id: string;
	/** @internal */
	turnId: string;
	/** @internal */
	turnType: ProcessTurnType;
	/** @internal */
	displayTurn: string;
	/** @internal */
	outcome: string;
	/** @internal */
	summary: string;
	/** @internal */
	output: string;
	/** @internal */
	turnResultMarkdown: string;
	/** @internal */
	resultSummary?: string;
	/** @internal */
	reviewedTurnRecordId?: string;
	/** @internal */
	resources?: import("@leitwerk-dev/domain").TurnProgressLink[];
	/** @internal */
	pathType: ProcessTurnRecord["pathType"];
	/** @internal */
	createdAt: string;
	/** @internal */
	presentation: ProcessTimelineTurnPresentation;
	/** @internal */
	status: "completed" | "in_progress";
	/** @internal */
	modelProfileId: string | null;
	/** Durable lineage needed by the chronicle rail and input correlation. @internal */
	attemptNumber: number;
	/** @internal */
	parentTurnRecordId: string | null;
	/** @internal */
	startedAt: string;
	/** @internal */
	endedAt: string | null;
	/** @internal */
	actionSource: "ui" | "external" | "scheduled" | null;
	/** @internal */
	progress?: TurnProgressReport | null;
	/** @internal */
	progressRecordedAt?: string;
	/** Present when this record executed one item of a mapped LLM turn. @internal */
	iteration?: ProcessTimelineIteration;
}

/** @internal */
export type ProcessTimelineInputSummary = Pick<
	ProcessInput,
	"id" | "sequence" | "source" | "kind" | "bodyMarkdown" | "receivedAt" | "consumedAt"
>;

/** @internal */
export interface ProcessExternalObservation {
	/** @internal */
	summary: string;
	/** @internal */
	links?: import("@leitwerk-dev/domain").TurnProgressLink[];
	/** @internal */
	observedAt: string;
	/** @internal */
	subject: string;
	/** @internal */
	revision: string;
}

/** @internal */
export interface ProcessExternalTriggerSignal {
	/** @internal */
	observation?: ProcessExternalObservation;
	/** @internal */
	refreshError?: string | null;
	/** @internal */
	refreshedAt?: string;
	/** @internal */
	triggerId: string;
	/** @internal */
	state: "error" | "armed" | "triggered" | "waiting";
	/** @internal */
	occurredAt: string | null;
	/** @internal */
	secondaryDetail: string | null;
}

/** @internal */
export interface ProcessTimelineSnapshot {
	/** Older retained turns are read in bounded pages. Missing means an unpaged snapshot. @internal */
	history?: {
		/** Cursor for the next older page; null when the beginning is reached. @internal */
		beforeTurnRecordId: string | null;
	};
	/** @internal */
	prompt: {
		/** @internal */
		text: string | null;
		/** @internal */
		createdAt: string | null;
	};
	/** @internal */
	turns: ProcessTimelineTurnSummary[];
	/** @internal */
	tracePreviewsByTurnRecordId: Record<string, TurnTracePreview>;
	/** @internal */
	inputs: ProcessTimelineInputSummary[];
	/** @internal */
	externalTriggerSignals: ProcessExternalTriggerSignal[];
}

/** @internal */
export interface CurrentErrorSummary {
	/** @internal */
	title: string;
	/** @internal */
	summary: string;
	/** @internal */
	guidance?: string;
	/** @internal */
	technicalDetail?: string | null;
}

/** @internal */
export interface CurrentTurnRecoverySummary extends CurrentErrorSummary {
	/** @internal */
	turnRecordId: string;
	/** @internal */
	defaultContinuePrompt: string;
	/** @internal */
	canContinue: boolean;
	/** @internal */
	supportsModelOverride: boolean;
	/** @internal */
	defaultModelProfileId: string | null;
	/** @internal */
	providerOptions: Record<string, string>;
}

/** @internal */
export interface StartupRecoverySummary extends CurrentErrorSummary {
	/** Automatic recovery policy for this current failed start. @internal */
	automaticRetry?: AutomaticStartupRecoverySummary;
	/** @internal */
	startRecordId: string;
	/** @internal */
	kind: "preparation_failed" | "bootstrap_failed";
	/** @internal */
	action: "choose_model" | "retry_startup";
	/** @internal */
	defaultModelProfileId: string | null;
	/** @internal */
	providerOptions: Record<string, string>;
}

/** @internal */
export type StartupAttemptStatus = "starting" | "failed" | "succeeded" | "recovered" | "superseded";

/** @internal */
export interface StartupAttemptStepSummary {
	/** Observed phase interval; absent for older servers or unavailable evidence. @internal */
	startedAt?: string | null;
	/** @internal */
	endedAt?: string | null;
	/** @internal */
	detail?: string;
	/** @internal */
	id: "start_worker" | "connect_worker" | "prepare_workspace" | "start_first_turn";
	/** @internal */
	label: string;
	/** @internal */
	status: "pending" | "in_progress" | "completed" | "failed" | "superseded";
	/** @internal */
	occurredAt: string | null;
}

/** Worker-start history derived from correlated start, lease, readiness, and turn records. @internal */
export interface StartupAttemptSummary {
	/** @internal */
	startRecordId: string;
	/** @internal */
	workerLeaseId: string | null;
	/** @internal */
	status: StartupAttemptStatus;
	/** @internal */
	startedAt: string;
	/** @internal */
	readyAt: string | null;
	/** @internal */
	durationMs: number | null;
	/** @internal */
	summary: string | null;
	/** @internal */
	recoveredByStartRecordId: string | null;
	/** @internal */
	steps: StartupAttemptStepSummary[];
}

/** @internal */
export interface ProcessStartupSummary {
	/** @internal */
	workerStarts?: import("@leitwerk-dev/domain").PhysicalWorkerStart[];
	/** @internal */
	authoritativeAttemptId: string | null;
	/** @internal */
	attempts: StartupAttemptSummary[];
	/** @internal */
	recovery: StartupRecoverySummary | null;
}

/** @internal */
export interface CurrentProcessErrorSummary extends CurrentErrorSummary {
	/** Retry the waiting condition before starting an execution. @internal */
	canRetry?: boolean;
}

/** @internal */
export interface ProcessUsageEstimateSnapshot {
	/** Totals cover the initial history page only. @internal */
	historyLimited?: boolean;
	/** @internal */
	usage: TurnUsageSnapshot;
	/** @internal */
	includesLiveTurn: boolean;
	/** @internal */
	totalLlmTurnCount: number;
	/** @internal */
	coveredTurnCount: number;
	/** @internal */
	missingUsageTurnCount: number;
	/** @internal */
	missingCostTurnCount: number;
	/** @internal */
	isPartial: boolean;
}

/** @internal */
export interface PrimaryPathUiSnapshot extends Omit<PrimaryPathSnapshot, "turnState"> {
	/** @internal */
	throughEventSequence: number;
	/** @internal */
	turnState: Omit<PrimaryPathSnapshot["turnState"], "activeTurn"> & {
		/** @internal */
		activeTurn: CompactActiveTurnSnapshot | null;
	};
	/** @internal */
	entryCount: number;
	/** @internal */
	entriesOmitted: true;
}

/** @internal */
export type ProcessUiSnapshotProcess = Pick<
	ProcessInstance,
	| "id"
	| "processId"
	| "selectedTurnId"
	| "lifecycleStatus"
	| "currentExecution"
	| "planRevision"
	| "title"
	| "externalId"
	| "externalUrl"
	| "initialDefaultModelProfileId"
	| "createdAt"
	| "updatedAt"
	| "closedAt"
>;

/**
 * Initial render contract for process detail. Raw process events, inputs,
 * session entries, projects, and full durable records belong to diagnostics;
 * this DTO carries only browser-facing projections.
 */
/** @internal */
export interface ProcessDetailUiSnapshotResponseBody {
	/** @internal */
	process: ProcessUiSnapshotProcess;
	/** Next turn on the declared happy path, including human decisions. @internal */
	plannedNextTurn?:
		| (Pick<ProcessSelectedTurnSummary, "turnId" | "description"> & {
				/** Next frozen item when the selected mapped turn has items left. @internal */
				iteration?: ProcessTimelineIteration;
		  })
		| null;
	/** Durable requests in Chronicle order; at most one is open for the current turn. @internal */
	questionRequests: ProcessQuestionRequest[];
	/** @internal */
	toolApprovalRequests: ProcessToolApprovalRequest[];
	/** @internal */
	leafOutcomeSnapshots: ProcessLeafOutcomeSnapshot[];
	/** @internal */
	processDisplayName: string | null;
	/** @internal */
	processFlow: ProcessFlowView;
	/** @internal */
	definesLeafOutcome: boolean;
	/** @internal */
	selectedTurn: ProcessSelectedTurnSummary | null;
	/** @internal */
	scheduledAction: ScheduledActionDetail | null;
	/** @internal */
	modelConfiguration: ProcessModelConfigurationView;
	/** @internal */
	runDetails: ProcessRunDetailsView;
	/** @internal */
	launchConfiguration: ProcessLaunchConfigurationView;
	/** @internal */
	actions: ProcessActionSummary[];
	/** @internal */
	toolRenderers: ToolCallRendererDefinition[];
	/** @internal */
	primaryPath: PrimaryPathUiSnapshot;
	/** @internal */
	timeline: ProcessTimelineSnapshot;
	/** @internal */
	instanceTree: ProcessInstanceTreeResponseBody;
	/** @internal */
	recovery: CurrentTurnRecoverySummary | null;
	/** Authoritative startup history and current remediation. @internal */
	startup: ProcessStartupSummary;
	/** Compatibility alias for startup.recovery. @internal */
	startupRecovery: StartupRecoverySummary | null;
	/** @internal */
	processError: CurrentProcessErrorSummary | null;
	/** @internal */
	usageEstimate: ProcessUsageEstimateSnapshot | null;
	/** @internal */
	persistedModelSelectionWarning: string | null;
	/** @internal */
	session: {
		/** @internal */
		signature: string | null;
	};
	/** @internal */
	sessionTransfer: SessionTransferOperationView | null;
}

/** @internal */
export type InstanceTreeTurnResultState = "succeeded" | "failed" | "aborted" | "pending";

/** Redacted, semantic process history. Pi message/activity categories are never exposed. @internal */
export interface InstanceTreeNodeSummary {
	/** @internal */
	turnId?: string;
	/** @internal */
	turnType?: ProcessTurnRecord["turnType"];
	/** @internal */
	origin?: import("./execution-inspection.js").ExecutionContextOrigin;
	/** @internal */
	id: string;
	/** @internal */
	parentId: string | null;
	/** @internal */
	label: string;
	/** @internal */
	pathType: "primary" | "root_branch" | "leaf_branch";
	/** @internal */
	resultState: InstanceTreeTurnResultState;
	/** @internal */
	timestamp: string;
}

/** @internal */
export interface InstanceTreeEdgeSummary {
	/** @internal */
	id: string;
	/** @internal */
	sourceNodeId: string;
	/** @internal */
	targetNodeId: string | null;
	/** @internal */
	hasContext: boolean;
	/** @internal */
	productLabels: readonly string[];
	/** @internal */
	actionLabel: string | null;
	/** @internal */
	endState: "not_applied" | "completed" | null;
}

/** @internal */
export interface ProcessInstanceTreeResponseBody {
	/** @internal */
	currentLeafId: string | null;
	/** @internal */
	nodes: InstanceTreeNodeSummary[];
	/** @internal */
	edges: InstanceTreeEdgeSummary[];
}

/** @internal */
export interface TurnReasoningDetailResponseBody {
	/** @internal */
	state: "live" | "committed";
	/** @internal */
	throughEventSequence: number;
	/** @internal */
	instanceId: string;
	/** @internal */
	turnRecordId: string;
	/** @internal */
	sessionSignature: string | null;
	/** @internal */
	reasoning: TurnTraceSnapshot;
}

/** @internal */
export interface SubmitQuestionAnswersRequestBody {
	/** @internal */
	draft: QuestionAnswerDraft[];
}

/** @internal */
export type QuestionRequestMutationResponseBody = {
	/** @internal */
	request: ProcessQuestionRequest;
};

/** @internal */
export type FutureExecutionDetailResponseBody = FutureExecutionSummary;

/** @internal */
export type LaunchersResponseBody = {
	/** @internal */
	launchers: UiLauncherSummary[];
};

/** @internal */
export type WatchersResponseBody = {
	/** @internal */
	watchers: WatcherSummary[];
};
/** @internal */
export type SkillCatalogDetailResponseBody = {
	/** @internal */
	skill: SkillCatalogDetail;
};
/** @internal */
export type InstalledSkillCatalogDetailResponseBody = {
	/** @internal */
	skill: InstalledSkillCatalogDetail;
};
/** @internal */
export type SkillsCatalogResponseBody = {
	/** @internal */
	repositories: SkillRepositorySummary[];
	/** @internal */
	availableSkills: SkillCatalogItem[];
	/** @internal */
	installedSkills: InstalledSkillCatalogItem[];
};

/** @internal */
export interface LauncherDefaultsResponseBody {
	/** @internal */
	defaults: Record<string, unknown>;
	/** @internal */
	title: string | null;
	/** @internal */
	modelConfig: LauncherModelConfigDefaults;
	/** @internal */
	warnings?: LauncherValidationError[];
}

/** @internal */
export type LauncherReadinessResponseBody = {
	/** @internal */
	readiness: LauncherReadiness;
};

/** @internal */
export type LauncherOptionsResponseBody = {
	/** @internal */
	options: Record<string, readonly FormFieldOptionDefinition[]>;
};

/** @internal */
export type LauncherRecentValuesResponseBody = {
	/** @internal */
	values: Record<string, readonly string[]>;
};

/** @internal */
export interface LauncherValidationResponseBody {
	/** Empty when the current launch request passes validation. @internal */
	errors: readonly LauncherValidationError[];
}

/** @internal */
export type LauncherModelConfigPreviewResponseBody = {
	/** @internal */
	preview: LauncherModelConfigPreview;
};

/** @internal */
export interface LauncherMutationResponseBody {
	/** @internal */
	kind?: "scheduled";
	/** @internal */
	process?: ProcessInstance | null;
	/** @internal */
	futureExecution?: FutureLaunchSummary | null;
	/** @internal */
	projects?: ProcessProject[];
	/** @internal */
	errors?: LauncherValidationError[];
	/** @internal */
	error?: string | null;
}

/** @internal */
export interface FutureLaunchMutationResponseBody {
	/** @internal */
	kind: "scheduled";
	/** @internal */
	futureExecution: FutureLaunchSummary | null;
	/** @internal */
	error?: string | null;
}

/** @internal */
export type ScheduledActionMutationResponseBody = {
	/** @internal */
	kind?: "scheduled";
	/** @internal */
	scheduledAction?: ScheduledActionDetail | null;
	/** @internal */
	error?: string | null;
};

/** @internal */
export type ProcessRetryConfigResponseBody = ProcessRetryConfig;

/** @internal */
export type ProcessActionModelPreviewResponseBody = {
	/** @internal */
	preview: ProcessActionModelPreview;
};

/** @internal */
export type ProcessDiagnosticsResponseBody = ProcessDiagnosticsData;

/** @internal */
export type PrimaryPathSnapshotResponseBody = PrimaryPathSnapshot;

/** @internal */
export type CronPreviewResponseBody = {
	/** @internal */
	nextRunAt: string;
};

export type * from "./api-token-contracts.js";
export type * from "./dashboard-contracts.js";
export type * from "./execution-inspection.js";
export type {
	FutureActionPayload,
	FutureLaunchPayload,
	ParsedActionRequestBody,
	ParsedLauncherRequestBody,
	ParsedScheduleRequest,
} from "./http-request-parsers.js";
export type { PromptCacheSwitchResolution } from "./prompt-cache.js";
export type * from "./scoped-settings.js";
