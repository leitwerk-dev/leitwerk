import type {
	InspectionEvidence,
	InspectionModelInput,
	InspectionProduct,
	PreparedTurnStart,
	ProcessEvent,
	ProcessQuestionRequest,
	ProcessTurnAnnotation,
	ProcessTurnRecord,
	TurnStartKind,
} from "@leitwerk-dev/domain";
import type { PiSessionContentBlock, TurnReasoningDetailResponseBody } from "./http-contracts.js";
import type { TurnUsageSnapshot } from "./primary-path-snapshot.js";

/** Exact source boundary; a null source means ownership was not recorded unambiguously. @internal */
export interface InspectionBoundary {
	entryId: string;
	turnRecordId: string | null;
}

/** Independent context dimensions, never inferred from the current workflow. @internal */
export interface ExecutionContextOrigin {
	authoredMode: InspectionEvidence<PreparedTurnStart["contextMode"]>;
	startTarget: InspectionEvidence<PreparedTurnStart["startTarget"]>;
	/** A recorded null means no inherited conversation, not no supplied inputs. @internal */
	conversation: InspectionEvidence<InspectionBoundary | null>;
	structuralPath: ProcessTurnRecord["pathType"];
	summary: string;
}

/** Compact execution facts can render independently of expanded reads. @internal */
export interface ExecutionInspectionSummary {
	instanceId: string;
	execution: Omit<ProcessTurnRecord, "turnResultMarkdown">;
	origin: ExecutionContextOrigin;
	startKind: InspectionEvidence<TurnStartKind>;
	model: InspectionEvidence<InspectionModelInput["model"]>;
	usage: TurnUsageSnapshot | null;
	previousTurnRecordId: string | null;
	nextTurnRecordId: string | null;
	modelInputCount: number;
}

/** Stable opaque block identities do not encode transcript text or array indexes. @internal */
export interface InspectionTraceBlock {
	id: string;
	content: PiSessionContentBlock;
}

/** One recorded message, preserving role and block order. @internal */
export interface InspectionTraceMessage {
	id: string;
	entryId: string | null;
	/** Durable live event targets that resolve to this committed message. @internal */
	aliases: string[];
	role: string;
	timestamp: string;
	blocks: InspectionTraceBlock[];
	toolCallId: string | null;
	toolName: string | null;
	isError: boolean;
	/** Retained tool result metadata without the renderer's private details. @internal */
	truncated?: boolean;
}

/** Target validation never substitutes another execution. @internal */
export type InspectionTargetState =
	| {
			/** @internal */
			state: "available";
			/** @internal */
			itemId: string;
	  }
	| {
			/** @internal */
			state: "unavailable";
			/** @internal */
			reason: string;
	  };

/** Expanded trace reuses the existing sequenced live-history contract. @internal */
export interface ExecutionInspectionTrace extends TurnReasoningDetailResponseBody {
	/** Include questions even when the execution is outside the visible history page. @internal */
	questionRequests?: ProcessQuestionRequest[];
	/** Retained branch messages with unknown execution ownership, never inherited-context claims. @internal */
	unassignedMessages?: InspectionTraceMessage[];
	/** Durable events retain addressable evidence even without a committed session. @internal */
	events: ProcessEvent[];
	/** Applicable input, decision, and result evidence, including non-model executions. @internal */
	annotations: ProcessTurnAnnotation[];
	output: string | null;
	messages: InspectionTraceMessage[];
	target: InspectionTargetState | null;
	inheritedBoundary: InspectionBoundary | null;
}

/** @internal */
export interface InspectionProductVersion extends InspectionProduct {
	supplyId: string;
	consumed: boolean;
}

/** @internal */
export interface InspectionContextMessage {
	entryId: string | null;
	sourceTurnRecordId: string | null;
	role: string;
	/** Inherited messages link to their source; only local or transformed content is expanded. @internal */
	content: InspectionEvidence<unknown> | null;
}

/** @internal */
export interface InspectionInputRevision
	extends Pick<InspectionConfigurationRevision, "id" | "timestamp" | "boundaryEntryId" | "model"> {
	messages: InspectionContextMessage[];
}

/** @internal */
export interface InspectionCompaction {
	entryId: string;
	firstKeptEntryId: string;
	summary: string;
}

/** @internal */
export interface ExecutionInspectionContext {
	/** Recorded local input messages also remain available for legacy executions. @internal */
	inputMessages: InspectionTraceMessage[];
	instanceId: string;
	turnRecordId: string;
	origin: ExecutionContextOrigin;
	/** Compact ancestry only; ancestor transcripts are never recursively loaded. @internal */
	ancestry: Array<{
		/** @internal */
		turnRecordId: string;
		/** @internal */
		turnId: string;
		/** @internal */
		boundaryEntryId: string;
	}>;
	products: InspectionEvidence<InspectionProductVersion[]>;
	modelInputs: InspectionEvidence<InspectionInputRevision[]>;
	compactions: InspectionCompaction[];
}

/** @internal */
export interface InspectionConfigurationRevision
	extends Omit<InspectionModelInput, "messages" | "kind"> {
	id: string;
	timestamp: string;
}

/** @internal */
export interface ExecutionInspectionConfiguration {
	instanceId: string;
	turnRecordId: string;
	revisions: InspectionEvidence<InspectionConfigurationRevision[]>;
	/** Only a navigation reference to the current workflow, never historical configuration. @internal */
	currentWorkflowTurnId: string;
}
