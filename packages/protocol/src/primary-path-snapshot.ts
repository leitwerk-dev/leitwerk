import type {
	ProcessSemanticEntryRefs,
	ProcessTurnAnnotation,
	ProcessTurnRecord,
	SemanticEntryRef,
	WorkerLease,
} from "@leitwerk-dev/domain";
import type { UsageSnapshot } from "./usage-snapshot.js";

/** @internal */
export interface PrimaryPathEntrySnapshot extends Record<string, unknown> {
	id: string;
	parentId: string | null;
	type: string;
	timestamp: string;
}

/** @internal */
export interface PrimaryPathDetailRailSnapshot {
	keyPoints: [];
	futureTurns: [];
	currentPosition: null;
}

/** @internal */
export interface PrimaryPathStreamingAssistantSnapshot {
	text: string;
	thinking: string;
	lastUpdatedAt: string | null;
}

/** @internal */
export interface PrimaryPathThinkingTraceItemSnapshot {
	kind: "thinking";
	text: string;
}

/** @internal */
export interface PrimaryPathToolCallTraceItemSnapshot {
	kind: "tool_call";
	toolCallId: string;
}

/** @internal */
export type PrimaryPathOperationalTraceSeverity = "info" | "success" | "warning" | "error";

/** @internal */
export interface PrimaryPathOperationalTraceItemSnapshot {
	kind: "operational_event";
	eventType: string;
	severity: PrimaryPathOperationalTraceSeverity;
	title: string;
	message: string;
	timestamp: string;
}

/** @internal */
export type PrimaryPathTraceItemSnapshot =
	| PrimaryPathThinkingTraceItemSnapshot
	| PrimaryPathToolCallTraceItemSnapshot
	| PrimaryPathOperationalTraceItemSnapshot;

/** @internal */
export interface PrimaryPathToolCallSnapshot {
	toolCallId: string;
	toolName: string;
	status: "running" | "completed";
	startedAt: string;
	completedAt: string | null;
	arguments: Record<string, unknown> | null;
	result: unknown;
	isError: boolean;
}

/** @internal */
export type TurnUsageSnapshot = UsageSnapshot;

/** @internal */
export interface PrimaryPathActiveTurnSnapshot {
	turnRecordId: string;
	turnId: string;
	turnType: ProcessTurnRecord["turnType"];
	pathType: ProcessTurnRecord["pathType"];
	startedAt: string;
	assistant: PrimaryPathStreamingAssistantSnapshot;
	toolCalls: PrimaryPathToolCallSnapshot[];
	traceItems: PrimaryPathTraceItemSnapshot[];
	usage: TurnUsageSnapshot | null;
	eventWindowTruncated: boolean;
}

/** @internal */
export interface PrimaryPathTurnStateSnapshot {
	currentTurnRecordId: string | null;
	workerState: WorkerLease["state"] | null;
	isStreaming: boolean;
	activeTurn: PrimaryPathActiveTurnSnapshot | null;
}

/** @internal */
export interface PrimaryPathSnapshot {
	instanceId: string;
	rebuiltAt: string;
	primaryPathEntries: PrimaryPathEntrySnapshot[];
	currentLeaf: SemanticEntryRef | null;
	semanticEntryRefs: ProcessSemanticEntryRefs;
	labels: Record<string, string>;
	turnAnnotations: ProcessTurnAnnotation[];
	detailRail: PrimaryPathDetailRailSnapshot;
	turnState: PrimaryPathTurnStateSnapshot;
}
