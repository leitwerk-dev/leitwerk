import type {
	ProcessInstance,
	ProcessLeafOutcomeSnapshot,
	ProcessProject,
	ProcessQuestionRequest,
	ProcessTurnRecord,
	WorkerErrorClass,
} from "@leitwerk-dev/domain";

/** @internal */
export interface ProcessCreatedEvent {
	instanceId: string;
	process: ProcessInstance;
	projects: readonly ProcessProject[];
	launcherId?: string | null;
}

/** @internal */
export interface ProcessUpdatedEvent {
	instanceId: string;
	process: ProcessInstance;
	changedFields: readonly string[];
}

/** @internal */
export interface TurnStartedEvent {
	instanceId: string;
	turnRecord: ProcessTurnRecord;
}

/** @internal */
export interface TurnFailedEvent {
	instanceId: string;
	turnRecord: ProcessTurnRecord;
	errorSummary: string;
	errorClass?: WorkerErrorClass | null;
}

/** @internal */
export interface LeafOutcomeCapturedEvent {
	instanceId: string;
	snapshot: ProcessLeafOutcomeSnapshot;
}

/** @internal */
export interface ReviewRequestedEvent {
	instanceId: string;
	workerId?: string;
	changedProjects: string[];
}

/** @internal */
export interface QuestionRequestedEvent {
	instanceId: string;
	request: ProcessQuestionRequest;
}

/** @internal */
export interface TurnOutcomeEvent {
	instanceId: string;
	turnRecordId: string;
	turnId: string;
	outcome: string;
	params: Record<string, unknown>;
	turnResultMarkdown?: string | null;
}

/** @internal */
export interface PlanApprovedEvent {
	instanceId: string;
	externalId: string | null;
	planRevision: number;
}

/** @internal */
export interface PlanRevisionRequestedEvent {
	instanceId: string;
	message: string;
}

/** @internal */
export interface PlanSavedEvent {
	instanceId: string;
	planRevision: number;
	summary: string;
	planMarkdown: string;
	acceptanceCriteria: string[];
}

/** @internal */
export interface ReviewCompletedEvent {
	instanceId: string;
	hasIssues: boolean;
	issueCount: number;
	reviewMarkdown?: string;
}

/** @internal */
export interface ServerExtensionEventMap {
	process_created: ProcessCreatedEvent;
	process_updated: ProcessUpdatedEvent;
	turn_started: TurnStartedEvent;
	turn_failed: TurnFailedEvent;
	leaf_outcome_captured: LeafOutcomeCapturedEvent;
	question_requested: QuestionRequestedEvent;
	review_requested: ReviewRequestedEvent;
	turn_outcome: TurnOutcomeEvent;
	plan_approved: PlanApprovedEvent;
	plan_revision_requested: PlanRevisionRequestedEvent;
	plan_saved: PlanSavedEvent;
	review_completed: ReviewCompletedEvent;
}

/** @internal */
export type ServerExtensionEventName = keyof ServerExtensionEventMap;

/** @internal */
export type ServerExtensionEventPayloadInputMap = {
	[K in keyof ServerExtensionEventMap]: Omit<ServerExtensionEventMap[K], "instanceId">;
};
