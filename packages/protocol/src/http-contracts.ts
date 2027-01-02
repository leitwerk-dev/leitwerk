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
	launchRunId: string;
	instanceId: string | null;
}

/** @internal */
export interface LaunchRunResponseBody {
	launchRun: LaunchRun;
}

/** @internal */
export interface ProcessLaunchRunsResponseBody {
	launchRuns: LaunchRun[];
}

/** Current session only; excluded from bootstrap and worker contracts. @internal */
export interface UserInformationResponseBody {
	providerId: string;
	issuer: string;
	subject: string;
	loginAt: string;
	idTokenClaims: Record<string, unknown>;
	userInfoClaims: Record<string, unknown> | null;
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
	authEnabled: boolean;
	/** OIDC session information is available separately, never embedded here. @internal */
	userInformationAvailable?: boolean;
	actor: Actor | null;
}

/** @internal */
export interface SessionTransferOperationView {
	attemptId: string;
	phase: string;
	blocksManualTurns: boolean;
}

/** @internal */
export interface ProcessListItem {
	process: ProcessInstance;
	projects: ProcessProject[];
	workerLease: WorkerLease | null;
	processDisplayName: string | null;
}

/** @internal */
export type ScheduleMode = "now" | "once" | "cron";

/** @internal */
export type ScheduleConfigInput = {
	mode: ScheduleMode;
	runAt?: string | null;
	cronExpression?: string | null;
};

/** @internal */
export interface FutureExecutionBaseSummary {
	/** @internal */
	id: string;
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
	subtitle: string;
	/** @internal */
	status?: "scheduled" | "blocked";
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
	launcherId: string;
	launcherLabel: string;
	launchTitle: string | null;
	launcherInput: Record<string, unknown>;
	skillIds: string[];
	modelConfig: LauncherModelConfigDefaults;
}

/** @internal */
export interface FutureActionSummary extends FutureExecutionBaseSummary {
	/** @internal */
	kind: "action";
	instanceId: string;
	actionId: string;
	actionLabel: string;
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
	kind: "turn" | "terminal";
	turnId: string | null;
	turnKind: ProcessTurnType | null;
	description: string;
};

/** @internal */
export interface ProcessActionSummary {
	id: string;
	label: string;
	description: string | null;
	preview: ProcessActionPreviewSummary | null;
	supportsScheduling: boolean;
	supportsNextTurnModelOverride: boolean;
	/** @internal Action can abort the process. */
	destructive?: boolean;
	form?: ProcessActionFormDefinition;
}

/** @internal */
export interface ScheduledActionDetail {
	id: string;
	nextRunAt: string;
	actionId: string;
	actionLabel: string;
	input: Record<string, unknown>;
	nextTurnModelProfileId: string | null;
	status?: "scheduled" | "blocked";
	modelSelection?: DurableModelSelection | null;
	blockedReason?: FutureExecutionBlockReason | null;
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
	previousModelProfileId: string;
	compatibleModelProfileIds: readonly string[];
	expiresAt: string;
}

/** @internal */
export interface ProcessActionModelPreview {
	kind: "llm_turn" | "not_applicable" | "unavailable";
	turnId: string | null;
	description: string | null;
	resolvedModel?: ProcessActionModelResolutionPreview;
	warmPromptCache?: ProcessActionWarmPromptCacheContext;
	unavailableReason?:
		| "action_not_found"
		| "action_not_visible"
		| "invalid_action_input"
		| "action_failed";
	unavailableMessage?: string | null;
}

/** @internal */
export type ProcessExternalSourceSummary = {
	id: string;
	kind: string;
	externalActionId?: string;
	sourceKind?: string;
	label: string | null;
	description: string | null;
};

/** @internal */
export type ProcessExternalTriggerSummary = ProcessExternalSourceSummary;

/** @internal */
export interface ProcessSelectedTurnSummary {
	turnId: string;
	kind: ProcessTurnType;
	description: string;
	commentary: string | null;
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
	labels?: readonly string[];
	default?: boolean;
	id: string;
	label: string;
	description: string;
	availability: ModelProfileAvailability;
	safeReason?: string | null;
	checkedAt?: string | null;
};

/** @internal */
export interface ProviderOptionChoiceSummary {
	value: string;
	label: string;
}

/** @internal */
export interface ProviderOptionFieldSummary {
	id: string;
	label: string;
	required: boolean;
	minLength: number | null;
	maxLength: number | null;
	defaultValue: string | null;
	/** Advisory values. Values outside this list can still be valid. @internal */
	choices: readonly ProviderOptionChoiceSummary[];
}

/** @internal */
export interface ModelProviderOptionsResponseBody {
	modelProfileId: string;
	providerId: string;
	fields: readonly ProviderOptionFieldSummary[];
	choicesStatus: "available" | "unavailable";
	choicesUnavailableReason: string | null;
}

/** @internal */
export type ProcessModelConfigPatch = SparseModelConfigPatch;

/** @internal */
export interface ProcessModelConfigResponseBody {
	modelConfiguration: ProcessModelConfigurationView;
}

/** @internal */
export interface ProcessTurnModelConfigurationView {
	/** A system-purpose model cannot be overridden per instance. @internal */
	fixedModelProfileId?: string | null;
	effectiveModelProfileId?: string | null;
	effectiveSource?: ProcessActionModelResolutionSource;
	effectiveError?: string;
	turnId: string;
	description: string;
	pathType: string;
	processConfigModelProfileId: string | null;
	instanceModelProfileId: string | null;
	effectiveConfiguredModelProfileId: string | null;
	source: "instance" | "process_config" | "default";
}

/** @internal */
export type ProcessModelConfigurationIssueView = {
	code: "invalid_turn_configs_json";
	reason: "invalid_json" | "not_object" | "turn_config_not_object";
	turnId?: string;
};

/** @internal */
export interface ProcessModelConfigurationView {
	excludedProfiles?: Readonly<Record<string, readonly ModelProfileOptionSummary[]>>;
	profilesByTurn?: Readonly<Record<string, readonly ModelProfileOptionSummary[]>>;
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
	availableProfiles: readonly ModelProfileOptionSummary[];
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
	turns: readonly ProcessTurnModelConfigurationView[];
}

/** @internal */
export type ProcessRunToolParameterView = {
	name: string;
	type: string;
	description: string;
	required: boolean;
};

/** @internal */
export type ProcessRunToolView = {
	name: string;
	description: string;
	parameters: readonly ProcessRunToolParameterView[];
};

/** @internal */
export type ProcessRunTurnView = {
	/** Current definition schema, not an execution snapshot. @internal */
	definitionContract?: unknown;
	integrationToolNames?: readonly string[];
	turnId: string;
	description: string;
	pathType: string;
	consumedProducts: readonly string[];
	publishedProducts: readonly string[];
	activePiToolNames: readonly string[];
	outcomeActions: readonly ProcessRunToolView[];
};

/** @internal */
export type ProcessRunDetailsView = {
	systemPrompt: string | null;
	appendSystemPrompt: string | null;
	availablePiToolNames: readonly string[];
	turns: readonly ProcessRunTurnView[];
};

/** @internal */
export interface ProcessLaunchConfigurationParameterView {
	/** Presentation-safe original value. @internal */
	rawValue?: unknown;
	fieldId: string;
	label: string;
	value: string | null;
}

/** @internal */
export interface ProcessLaunchConfigurationProjectView {
	key: string;
	repoLocator: string;
	repoLocatorKind: ProcessProject["repoLocatorKind"];
	baseBranch: string;
	workBranch: string | null;
	externalId: string | null;
	externalUrl: string | null;
	pipelineStatus: string | null;
}

/** @internal */
export interface ProcessLaunchConfigurationView {
	launcherId: string | null;
	launcherLabel: string | null;
	launcherSchemaTitle: string | null;
	paramsParseError: string | null;
	parameters: readonly ProcessLaunchConfigurationParameterView[];
	projects: readonly ProcessLaunchConfigurationProjectView[];
}

/** @internal */
export interface PiSessionUsageSnapshot extends UsageTokenCounts {
	cost?: UsageCostSnapshot;
}

/** @internal */
export type PiSessionTextContentBlock = {
	type: "text";
	text: string;
};

/** @internal */
export type PiSessionThinkingContentBlock = {
	type: "thinking";
	thinking: string;
	redacted?: boolean;
};

/** @internal */
export type PiSessionToolCallContentBlock = {
	type: "toolCall";
	id: string;
	name: string;
	arguments: Record<string, unknown>;
};

/** @internal */
export type PiSessionImageContentBlock = {
	type: "image";
	data: string;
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
	role?: string;
	content?: string | PiSessionContentBlock[];
	toolCallId?: string;
	toolName?: string;
	details?: unknown;
	isError?: boolean;
	usage?: PiSessionUsageSnapshot;
	stopReason?: string;
	errorMessage?: string;
	provider?: string;
	model?: string;
	timestamp?: number;
}

/** @internal */
export interface PiSessionEntry {
	type: string;
	id: string;
	parentId: string | null;
	timestamp: string;
	message?: PiSessionMessageRecord;
	targetId?: string;
	label?: string;
}

/** @internal */
export interface ProcessDiagnosticsData {
	process: ProcessInstance;
	projects: ProcessProject[];
	inputs: ProcessInput[];
	events: ProcessEvent[];
	leafOutcomeSnapshots: ProcessLeafOutcomeSnapshot[];
	turnRecords: ProcessTurnRecord[];
	turnAnnotations: ProcessTurnAnnotation[];
	workerLease: WorkerLease | null;
	processDisplayName: string | null;
	processGraph: SerializedProcessGraph;
	processFlow: ProcessFlowView;
	piSessionEntries: PiSessionEntry[];
	definesLeafOutcome: boolean;
	selectedTurn?: ProcessSelectedTurnSummary | null;
	scheduledAction?: ScheduledActionDetail | null;
	modelConfiguration: ProcessModelConfigurationView;
	runDetails: ProcessRunDetailsView;
	launchConfiguration: ProcessLaunchConfigurationView;
	actions: ProcessActionSummary[];
	toolRenderers: ToolCallRendererDefinition[];
}

/** @internal */
export interface ProcessDetailData extends ProcessDiagnosticsData {
	primaryPath: PrimaryPathSnapshot;
}

/** @internal */
export interface LauncherModelConfigSchema {
	/** Empty key denotes process preference; other keys are turn IDs. @internal */
	excludedProfiles?: Readonly<Record<string, readonly ModelProfileOptionSummary[]>>;
	profilesByTurn?: Readonly<Record<string, readonly ModelProfileOptionSummary[]>>;
	availableProfiles: readonly ModelProfileOptionSummary[];
	llmTurns: ReadonlyArray<{
		/** @internal */
		turnId: string;
		/** @internal */
		description: string;
	}>;
}

/** @internal */
export type LauncherDefaultModelPreview = {
	source: "instance_default" | "process_config_default" | "catalog_default" | "none";
	profile: ModelProfileOptionSummary | null;
};

/** @internal */
export interface LauncherTurnModelConfigPreview {
	turnId: string;
	description: string;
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
	settingsSubjectId?: string;
	settingsExplanations?: readonly string[];
	defaultModel: LauncherDefaultModelPreview;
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
	defaultModelProfileId: string | null;
	turnConfigs: Array<{
		/** @internal */
		turnId: string;
		/** @internal */
		modelProfileId: string | null;
	}>;
};

/** @public */
export interface WatcherPresentationField {
	label: string;
	value: string;
	/** @internal */
	format?: "text" | "code";
}

/** @internal */
export type WatcherStatus = "healthy" | "checking" | "failing" | "overdue" | "pending" | "disabled";

/** @internal */
export interface WatcherCheckSummary {
	startedAt: string;
	finishedAt: string;
	durationMs: number | null;
	matched: number | null;
	started: number | null;
	error: string | null;
}

/** @internal */
export interface WatcherTelemetry {
	status: WatcherStatus;
	lastCheckAt: string | null;
	lastSuccessfulCheckAt: string | null;
	lastProcessStartedAt: string | null;
	recentChecks: WatcherCheckSummary[];
}

/** @internal */
export interface WatcherSummary extends WatcherTelemetry {
	pollInterval: string | null;
	processId: string;
	processDisplayName: string;
	watcherId: string;
	label: string;
	description: string;
	sourceId: string;
	sourceLabel: string;
	enabled: boolean;
	configPath: string;
	targetSummary: string;
	details: WatcherPresentationField[];
	launchModel: WatcherLaunchModelSummary;
}

/** @internal */
export interface SkillUsageSummary {
	attachedAllTime: number;
	attachedLast30Days: number;
	invokedAllTime: number;
	invokedLast30Days: number;
}

/** @internal */
export interface SkillRepositorySummary {
	id: string;
	label: string;
	url: string;
	ref: string;
	path: string;
	lastRefreshedAt: string | null;
	error: string | null;
}

/** @internal */
export interface SkillCatalogItem {
	repositoryId: string;
	id: string;
	label: string;
	description: string | null;
	sourcePath: string;
	sourceRevision: string;
	registered: boolean;
	updateAvailable: boolean;
	conflict: boolean;
	stale: boolean;
	modelInvocable: boolean;
	usage: SkillUsageSummary;
}

/** @internal */
export type SkillRegistrationKind = "configuration" | "catalog" | "extension" | "bundled";

/** @internal */
export interface InstalledSkillCatalogItem {
	ownerExtensionId?: string | null;
	provenance?: SkillRevisionProvenance | null;
	id: string;
	label: string;
	description: string | null;
	activeRevisionId: string;
	activeSourceRevision: string | null;
	registrationKind: SkillRegistrationKind;
	/** Owning extension for automatically available bundled skills. @internal */
	sourceExtensionId?: string;
	sourceRepositoryId: string | null;
	updateAvailable: boolean;
	modelInvocable: boolean;
	usage: SkillUsageSummary;
}

/** @internal */
export interface SkillRevisionSummary {
	provenance?: SkillRevisionProvenance | null;
	id: string;
	sourceRevision: string | null;
	importedAt: string;
	active: boolean;
}

/** @internal */
export interface SkillUsageProcessSummary {
	instanceId: string;
	title: string;
	attachedAt: string;
	invocationCount: number;
	lastInvokedAt: string | null;
}

/** @internal */
export interface SkillCatalogDetail extends SkillCatalogItem {
	skillMarkdown: string;
	processes: SkillUsageProcessSummary[];
}

/** @internal */
export interface InstalledSkillCatalogDetail extends InstalledSkillCatalogItem {
	skillMarkdown: string;
	processes: SkillUsageProcessSummary[];
	revisions: SkillRevisionSummary[];
}

/** @internal */
export type ErrorResponseBody = {
	error?: string | null;
	code?: string | null;
};

/** @internal */
export type ProcessesListResponseBody = {
	processes: ProcessListItem[];
	futureExecutions: FutureExecutionSummary[];
};

/** @internal */
export type ProcessAttentionKind =
	| "question"
	| "tool_approval"
	| "decision"
	| "error"
	| "blocked_action"
	| "scheduled_action"
	| "external_wait";

/** @internal */
export interface ProcessOverviewItem extends ProcessRowSlot {
	/** Independent of lifecycle. A running turn may already need an answer. @internal */
	attention?: {
		kind: ProcessAttentionKind;
		group: "needs_attention" | "waiting_on_others" | "scheduled";
		label: string;
	} | null;
	processDisplayName: string | null;
	/** Nullable durable title before external-id/instance-id display fallback. @internal */
	processTitle: string | null;
	initialPromptPreview: string | null;
	createdAt: string;
	updatedAt: string;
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
	launcherId: string;
	launcherLabel: string;
}

/** @internal */
export interface FutureActionOverviewItem extends FutureExecutionOverviewItemBase {
	/** @internal */
	kind: "action";
	/** @internal */
	instanceId: string;
	actionId: string;
	actionLabel: string;
}

/** @internal */
export type FutureExecutionOverviewItem = FutureLaunchOverviewItem | FutureActionOverviewItem;

/** @internal */
export interface ProcessesOverviewResponseBody {
	processes: ProcessOverviewItem[];
	futureExecutions: FutureExecutionOverviewItem[];
	/** True when the bounded overview response omitted rows. @internal */
	truncated: boolean;
}

/** @internal */
export type ProcessSidebarBucket = "error" | "waiting" | "running" | "future";

/** @internal */
export interface ProcessSidebarType {
	processId: string;
	displayName: string;
	counts: Record<ProcessSidebarBucket, number>;
}

/** @internal */
export interface ProcessSidebarSummaryResponseBody {
	types: ProcessSidebarType[];
}

/** @internal */
export interface ProcessSidebarInstance {
	id: string;
	kind: "process" | "action" | "start" | "cron";
	/** Process instance for current work and delayed actions; schedule ID otherwise. @internal */
	targetId: string;
	title: string;
	selectedTurnId: string | null;
	status: "error" | "waiting" | "active" | "discovered" | "blocked" | "scheduled";
	bucket: ProcessSidebarBucket;
	/** Last update for current work; next run for scheduled work. @internal */
	at: string;
}

/** @internal */
export interface ProcessSidebarInstancesResponseBody {
	items: ProcessSidebarInstance[];
	/** Null on the final page. @internal */
	nextOffset: number | null;
}

/** @internal */
export interface ProcessBrowsePagination {
	limit: number;
	offset: number;
	total: number;
	processTotal: number;
	futureExecutionTotal: number;
	hasMore: boolean;
}

/** @internal */
export interface ProcessBrowseFacets {
	statusCounts: Record<
		| "all"
		| "running"
		| "scheduled"
		| "needs_attention"
		| "waiting_on_others"
		| "completed"
		| "aborted",
		number
	>;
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
export type ProcessBrowseItem = {
	/** Time used by the server to order the selected list, including open requests and blocks. @internal */
	timelineAt: string;
} & (
	| { kind: "process"; item: ProcessOverviewItem }
	| { kind: "future"; item: FutureExecutionOverviewItem }
);

/** @internal */
export interface ProcessBrowseResponseBody {
	/** Globally sorted page. The browser must preserve this server-owned order. @internal */
	items: ProcessBrowseItem[];
	pagination: ProcessBrowsePagination;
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
	role: TurnPiInputPartRole;
	text: string;
	createdAt: string;
}

/** @internal */
export interface TurnPiInputSnapshot {
	parts: TurnPiInputPart[];
	fullPrompt: string;
	createdAt: string;
	userInput?: string | null;
}

/** @internal */
export interface TurnTraceSnapshot {
	assistant: PrimaryPathStreamingAssistantSnapshot;
	toolCalls: TurnTraceToolCallSnapshot[];
	traceItems: PrimaryPathTraceItemSnapshot[];
	usage: TurnUsageSnapshot | null;
	piInput: TurnPiInputSnapshot | null;
}

/** @internal */
export interface TurnTracePreview {
	turnRecordId: string;
	assistantTextPreview: string;
	assistantTextTruncated: boolean;
	thinkingPreview: string;
	thinkingPreviewTruncated: boolean;
	toolCallCount: number;
	traceItemCount: number;
	hasReasoningDetails: boolean;
	usage: TurnUsageSnapshot | null;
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
	runId: string;
	itemKey: string;
	/** Zero-based position in the frozen order. @internal */
	index: number;
	count: number;
	label: string;
}

/** @internal */
export interface ProcessTimelineTurnSummary {
	id: string;
	turnId: string;
	turnType: ProcessTurnType;
	displayTurn: string;
	outcome: string;
	summary: string;
	output: string;
	turnResultMarkdown: string;
	resultSummary?: string;
	reviewedTurnRecordId?: string;
	resources?: import("@leitwerk-dev/domain").TurnProgressLink[];
	pathType: ProcessTurnRecord["pathType"];
	createdAt: string;
	presentation: ProcessTimelineTurnPresentation;
	status: "completed" | "in_progress";
	modelProfileId: string | null;
	/** Durable lineage needed by the chronicle rail and input correlation. @internal */
	attemptNumber: number;
	parentTurnRecordId: string | null;
	startedAt: string;
	endedAt: string | null;
	actionSource: "ui" | "external" | "scheduled" | null;
	progress?: TurnProgressReport | null;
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
	summary: string;
	links?: import("@leitwerk-dev/domain").TurnProgressLink[];
	observedAt: string;
	subject: string;
	revision: string;
}

/** @internal */
export interface ProcessExternalTriggerSignal {
	observation?: ProcessExternalObservation;
	refreshError?: string | null;
	refreshedAt?: string;
	triggerId: string;
	state: "error" | "armed" | "triggered" | "waiting";
	occurredAt: string | null;
	secondaryDetail: string | null;
}

/** @internal */
export interface ProcessTimelineSnapshot {
	/** Older retained turns are read in bounded pages. Missing means an unpaged snapshot. @internal */
	history?: {
		/** Cursor for the next older page; null when the beginning is reached. @internal */
		beforeTurnRecordId: string | null;
	};
	prompt: {
		/** @internal */
		text: string | null;
		/** @internal */
		createdAt: string | null;
	};
	turns: ProcessTimelineTurnSummary[];
	tracePreviewsByTurnRecordId: Record<string, TurnTracePreview>;
	inputs: ProcessTimelineInputSummary[];
	externalTriggerSignals: ProcessExternalTriggerSignal[];
}

/** @internal */
export interface CurrentErrorSummary {
	title: string;
	summary: string;
	guidance?: string;
	technicalDetail?: string | null;
}

/** @internal */
export interface CurrentTurnRecoverySummary extends CurrentErrorSummary {
	turnRecordId: string;
	defaultContinuePrompt: string;
	canContinue: boolean;
	supportsModelOverride: boolean;
	defaultModelProfileId: string | null;
	providerOptions: Record<string, string>;
}

/** @internal */
export interface StartupRecoverySummary extends CurrentErrorSummary {
	/** Automatic recovery policy for this current failed start. @internal */
	automaticRetry?: AutomaticStartupRecoverySummary;
	startRecordId: string;
	kind: "preparation_failed" | "bootstrap_failed";
	action: "choose_model" | "retry_startup";
	defaultModelProfileId: string | null;
	providerOptions: Record<string, string>;
}

/** @internal */
export type StartupAttemptStatus = "starting" | "failed" | "succeeded" | "recovered" | "superseded";

/** @internal */
export interface StartupAttemptStepSummary {
	/** Observed phase interval; absent for older servers or unavailable evidence. @internal */
	startedAt?: string | null;
	endedAt?: string | null;
	detail?: string;
	id: "start_worker" | "connect_worker" | "prepare_workspace" | "start_first_turn";
	label: string;
	status: "pending" | "in_progress" | "completed" | "failed" | "superseded";
	occurredAt: string | null;
}

/** Worker-start history derived from correlated start, lease, readiness, and turn records. @internal */
export interface StartupAttemptSummary {
	startRecordId: string;
	workerLeaseId: string | null;
	status: StartupAttemptStatus;
	startedAt: string;
	readyAt: string | null;
	durationMs: number | null;
	summary: string | null;
	recoveredByStartRecordId: string | null;
	steps: StartupAttemptStepSummary[];
}

/** @internal */
export interface ProcessStartupSummary {
	workerStarts?: import("@leitwerk-dev/domain").PhysicalWorkerStart[];
	authoritativeAttemptId: string | null;
	attempts: StartupAttemptSummary[];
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
	usage: TurnUsageSnapshot;
	includesLiveTurn: boolean;
	totalLlmTurnCount: number;
	coveredTurnCount: number;
	missingUsageTurnCount: number;
	missingCostTurnCount: number;
	isPartial: boolean;
}

/** @internal */
export interface PrimaryPathUiSnapshot extends Omit<PrimaryPathSnapshot, "turnState"> {
	throughEventSequence: number;
	turnState: Omit<PrimaryPathSnapshot["turnState"], "activeTurn"> & {
		/** @internal */
		activeTurn: CompactActiveTurnSnapshot | null;
	};
	entryCount: number;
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

/** Earlier Chronicle rows and their snapshot identity. The live process owns current state. @internal */
export interface ProcessHistoryPage
	extends Pick<
		ProcessDetailUiSnapshotResponseBody,
		"questionRequests" | "toolApprovalRequests" | "leafOutcomeSnapshots" | "session"
	> {
	process: Pick<ProcessUiSnapshotProcess, "id" | "planRevision">;
	primaryPath: Pick<PrimaryPathUiSnapshot, "throughEventSequence">;
	timeline: Pick<
		ProcessTimelineSnapshot,
		"turns" | "inputs" | "history" | "tracePreviewsByTurnRecordId"
	>;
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
	/** A paged snapshot cannot describe links across pages. Read the process context map. @internal */
	partial?: boolean;
	currentLeafId: string | null;
	nodes: InstanceTreeNodeSummary[];
	edges: InstanceTreeEdgeSummary[];
}

/** @internal */
export interface TurnReasoningDetailResponseBody {
	state: "live" | "committed";
	throughEventSequence: number;
	instanceId: string;
	turnRecordId: string;
	sessionSignature: string | null;
	reasoning: TurnTraceSnapshot;
}

/** @internal */
export interface SubmitQuestionAnswersRequestBody {
	draft: QuestionAnswerDraft[];
}

/** @internal */
export type QuestionRequestMutationResponseBody = {
	request: ProcessQuestionRequest;
};

/** @internal */
export type FutureExecutionDetailResponseBody = FutureExecutionSummary;

/** @internal */
export type LaunchersResponseBody = {
	launchers: UiLauncherSummary[];
};

/** @internal */
export type WatchersResponseBody = {
	watchers: WatcherSummary[];
};
/** @internal */
export type SkillCatalogDetailResponseBody = {
	skill: SkillCatalogDetail;
};
/** @internal */
export type InstalledSkillCatalogDetailResponseBody = {
	skill: InstalledSkillCatalogDetail;
};
/** @internal */
export type SkillsCatalogResponseBody = {
	repositories: SkillRepositorySummary[];
	availableSkills: SkillCatalogItem[];
	installedSkills: InstalledSkillCatalogItem[];
};

/** @internal */
export interface LauncherDefaultsResponseBody {
	defaults: Record<string, unknown>;
	title: string | null;
	modelConfig: LauncherModelConfigDefaults;
	warnings?: LauncherValidationError[];
}

/** @internal */
export type LauncherReadinessResponseBody = {
	readiness: LauncherReadiness;
};

/** @internal */
export type LauncherOptionsResponseBody = {
	options: Record<string, readonly FormFieldOptionDefinition[]>;
};

/** @internal */
export type LauncherRecentValuesResponseBody = {
	values: Record<string, readonly string[]>;
};

/** @internal */
export interface LauncherValidationResponseBody {
	/** Empty when the current launch request passes validation. @internal */
	errors: readonly LauncherValidationError[];
}

/** @internal */
export interface LauncherDraftResponseBody extends LauncherValidationResponseBody {
	/** Field errors can still yield a model preview. @internal */
	preview: LauncherModelConfigPreview | null;
}

/** @internal */
export type LauncherModelConfigPreviewResponseBody = {
	preview: LauncherModelConfigPreview;
};

/** @internal */
export interface LauncherMutationResponseBody {
	kind?: "scheduled";
	process?: ProcessInstance | null;
	futureExecution?: FutureLaunchSummary | null;
	projects?: ProcessProject[];
	errors?: LauncherValidationError[];
	error?: string | null;
}

/** @internal */
export interface FutureLaunchMutationResponseBody {
	kind: "scheduled";
	futureExecution: FutureLaunchSummary | null;
	error?: string | null;
}

/** @internal */
export type ScheduledActionMutationResponseBody = {
	kind?: "scheduled";
	scheduledAction?: ScheduledActionDetail | null;
	error?: string | null;
};

/** @internal */
export type ProcessRetryConfigResponseBody = ProcessRetryConfig;

/** @internal */
export type ProcessActionModelPreviewResponseBody = {
	preview: ProcessActionModelPreview;
};

/** @internal */
export type ProcessDiagnosticsResponseBody = ProcessDiagnosticsData;

/** @internal */
export type PrimaryPathSnapshotResponseBody = PrimaryPathSnapshot;

/** @internal */
export type CronPreviewResponseBody = {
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
