import {
	type CompactActiveTurnSnapshot,
	emptyCompactTurnSummary,
	type ProcessTimelineTurnSummary,
	type TurnTracePreview,
	timelinePresentationForTurnType,
} from "@leitwerk-dev/protocol";
/** @internal */
export function makeTurnRecord(
	overrides: Partial<ProcessTimelineTurnSummary> = {},
): ProcessTimelineTurnSummary {
	return {
		id: "trn_1",
		turnId: "run_single_prompt",
		turnType: "llm",
		displayTurn: overrides.turnId ?? "run_single_prompt",
		outcome: "completed",
		summary: "Summary",
		output: "Output",
		turnResultMarkdown: "",
		pathType: "primary",
		createdAt: "2026-04-18T10:00:00.000Z",
		presentation: timelinePresentationForTurnType(overrides.turnType ?? "llm"),
		status: "completed",
		modelProfileId: null,
		attemptNumber: 1,
		parentTurnRecordId: null,
		startedAt: "2026-04-18T10:00:00.000Z",
		endedAt: "2026-04-18T10:01:00.000Z",
		actionSource: null,
		progress: null,
		...overrides,
	};
}

/** @internal */
export function makeTracePreview(overrides: Partial<TurnTracePreview> = {}): TurnTracePreview {
	return {
		turnRecordId: "trn_1",
		assistantTextPreview: "",
		assistantTextTruncated: false,
		thinkingPreview: "",
		thinkingPreviewTruncated: false,
		toolCallCount: 0,
		traceItemCount: 0,
		hasReasoningDetails: false,
		usage: null,
		piInput: null,
		...overrides,
	};
}

/** @internal */
export function makeActiveTurn(
	overrides: Partial<CompactActiveTurnSnapshot> = {},
): CompactActiveTurnSnapshot {
	return {
		...emptyCompactTurnSummary(),
		turnRecordId: "trn_live",
		turnId: "run_single_prompt",
		turnType: "llm",
		pathType: "primary",
		startedAt: "2026-04-18T10:02:30.000Z",
		summaryPending: false,
		...overrides,
	};
}
