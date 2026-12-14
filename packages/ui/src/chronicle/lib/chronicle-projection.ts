import type {
	ProcessInput,
	ProcessLeafOutcomeSnapshot,
	ProcessQuestionRequest,
	ProcessTurnRecord,
	TurnProgressReport,
} from "@leitwerk-dev/domain";
import {
	type CompactActiveTurnSnapshot,
	type ProcessTimelineTurnSummary,
	REASONING_PREVIEW_MAX_CHARS,
	reasoningPreviewTail,
	type TurnTracePreview,
	type TurnUsageSnapshot,
} from "@leitwerk-dev/protocol";

type ChronicleInput = Pick<
	ProcessInput,
	"id" | "sequence" | "source" | "kind" | "bodyMarkdown" | "receivedAt" | "consumedAt"
>;

import { formatDefinition } from "../../lib/format";
import { getProcessTerminalRailTitle, type ProcessTerminalStatus } from "../../lib/format.js";
import { truncateText } from "../../lib/markdown";
import { hasDisplayableText } from "../../lib/pi-stream.js";

type TurnRecordView = ProcessTimelineTurnSummary;

import {
	buildChronicleTurnRailItem,
	type ChronicleTurnPresentation,
	type ChronicleTurnRailItem,
	formatChronicleTurnTitle,
	formatOperatorDecisionLabel,
	getChronicleTurnPreview,
} from "./chronicle-view-model.js";

export type ChronicleProjectedTurnRailItem = ChronicleTurnRailItem & {
	anchorId: string;
	retryLineageRootTurnRecordId?: string;
};

export interface ChronicleTerminalRailItem {
	terminalStatus: ProcessTerminalStatus;
	anchorId: string;
	title: string;
}

export interface ChronicleThinkingSection {
	kind: "thinking_preview";
	text: string;
	preview: string;
	previewTruncated: boolean;
	toolCallCount: number;
	traceItemCount: number;
}

export interface ChroniclePiInputSummary {
	fullPrompt: string;
	createdAt: string;
}

export interface ChronicleTurnFacts {
	startedAt: string | null;
	endedAt: string | null;
}

export interface ChronicleOperatorDecisionSection {
	kind: "operator_decision";
	text: string;
}

export interface ChronicleTurnResultSection {
	kind: "turn_result";
	markdown: string;
	resultSummary?: string;
}

export interface ChronicleTurnProgressSection {
	kind: "turn_progress";
	report: TurnProgressReport;
	attemptStatus?: string;
	recordedAt?: string;
}

export type ChronicleTurnClusterSection =
	| ChronicleThinkingSection
	| ChronicleOperatorDecisionSection
	| ChronicleTurnProgressSection
	| ChronicleTurnResultSection;

export interface ChronicleTurnClusterItem {
	kind: "turn_cluster";
	parentTurnRecordId?: string | null;
	reviewedTurnRecordId?: string;
	resources?: TurnRecordView["resources"];
	actionLabel?: string | null;
	chronologyAt: string;
	anchorId: string;
	turnRecordId: string;
	turnId: string;
	title: string;
	iteration?: TurnRecordView["iteration"];
	createdAt: string;
	turnPresentation: ChronicleTurnPresentation;
	sections: ChronicleTurnClusterSection[];
	modelProfileId: string | null;
	usage: TurnUsageSnapshot | null;
	piInput: ChroniclePiInputSummary | null;
	facts: ChronicleTurnFacts;
	failure?: { summary: string };
}

export interface ChroniclePromptItem {
	kind: "prompt";
	anchorId: string;
	createdAt: string | null;
	text: string;
	preview: string;
}

export interface ChronicleOperatorInputItem {
	kind: "operator_input";
	chronologyAt: string;
	inputId: string;
	source: ProcessInput["source"];
	sourceLabel: string;
	bodyMarkdown: string;
	receivedAt: string;
}

export interface ChronicleLeafOutcomeItem {
	kind: "leaf_outcome";
	chronologyAt: string;
	anchorId: string;
	instanceId: string;
	snapshotId: string;
	leafEntryId: string;
	turnRecordId: string | null;
	title: string;
	ownerTurnTitle: string | null;
	rendererId: string | null;
	schemaVersion: number | null;
	props: ProcessLeafOutcomeSnapshot["props"];
	fallbackMarkdown: string | null;
	status: ProcessLeafOutcomeSnapshot["status"];
	warningCode: string | null;
	warningMessage: string | null;
	anchoredAt: string;
	createdAt: string;
	processLifecycleStatus: string | null;
	processSelectedTurnId: string | null;
	processUpdatedAt: string | null;
}

export interface ChronicleLeafOutcomePlaceholderItem {
	kind: "leaf_outcome_placeholder";
	latestTurnTitle: string | null;
}

export interface ChronicleLiveTailItem {
	progress?: TurnRecordView["progress"];
	progressRecordedAt?: string;
	kind: "live_tail";
	parentTurnRecordId?: string | null;
	anchorId: string;
	turnRecordId: string;
	turnId: string;
	turnType?: ProcessTurnRecord["turnType"];
	title: string;
	iteration?: TurnRecordView["iteration"];
	state: "tool_running" | "thinking" | "streaming" | "waiting";
	stateLabel: string;
	activitySummary?: string;
	copy: string;
	assistantTextPreview: string;
	reasoningSection: ChronicleThinkingSection | null;
	toolCall: CompactActiveTurnSnapshot["currentTool"];
	usage: TurnUsageSnapshot | null;
	modelProfileId: string | null;
	piInput: ChroniclePiInputSummary | null;
	facts: ChronicleTurnFacts;
}

export type ChronicleTimelineItem =
	| ChroniclePromptItem
	| ChronicleTurnClusterItem
	| ChronicleOperatorInputItem
	| ChronicleLeafOutcomeItem
	| ChronicleLeafOutcomePlaceholderItem
	| ChronicleLiveTailItem;

export interface ChronicleProjection {
	promptItem: ChroniclePromptItem | null;
	turnRailItems: ChronicleProjectedTurnRailItem[];
	terminalRailItem: ChronicleTerminalRailItem | null;
	timelineItems: ChronicleTimelineItem[];
	initialAnchorId: string | null;
	initialFocusedTurnId: string | null;
	liveTail: ChronicleLiveTailItem | null;
}

export interface BuildChronicleProjectionInput {
	turnRecords: readonly TurnRecordView[];
	turnTracePreviewIndex?: Record<string, TurnTracePreview | undefined>;
	initialUserInputText?: string | null;
	inputs: readonly ChronicleInput[];
	leafOutcomeSnapshots: readonly ProcessLeafOutcomeSnapshot[];
	definesLeafOutcome: boolean;
	activeTurn: CompactActiveTurnSnapshot | null | undefined;
	lifecycleStatus?: string | null;
	selectedTurnId?: string | null;
	processUpdatedAt?: string | null;
	promptText?: string | null;
	promptCreatedAt?: string | null;
}

// Tunable inline reasoning window: keep the preview calm, recent, and line-based.
export const THINKING_PREVIEW_LINE_COUNT = 4;

function sanitizeDomToken(value: string): string {
	return value.replace(/[^a-zA-Z0-9_-]/g, "_");
}

function buildTurnAnchorId(turnRecordId: string): string {
	return `chronicle-turn-${sanitizeDomToken(turnRecordId)}`;
}

function buildLiveTailAnchorId(turnRecordId: string): string {
	return `chronicle-live-${sanitizeDomToken(turnRecordId)}`;
}

function buildPromptAnchorId(): string {
	return "chronicle-prompt";
}

function buildLeafOutcomeAnchorId(snapshotId: string): string {
	return `chronicle-leaf-outcome-${sanitizeDomToken(snapshotId)}`;
}

function buildTerminalAnchorId(status: ProcessTerminalStatus): string {
	return `chronicle-terminal-${sanitizeDomToken(status)}`;
}

function buildEmptyReasoningSection(
	preview: TurnTracePreview | undefined,
): ChronicleThinkingSection {
	return {
		kind: "thinking_preview",
		text: "",
		preview: "",
		previewTruncated: preview?.thinkingPreviewTruncated ?? false,
		toolCallCount: preview?.toolCallCount ?? 0,
		traceItemCount: preview?.traceItemCount ?? 0,
	};
}

function buildReasoningSectionFromPreview(
	preview: TurnTracePreview | undefined,
): ChronicleThinkingSection | null {
	if (!preview) return null;
	const thinkingText = preview.thinkingPreview ?? "";
	if (!hasDisplayableText(thinkingText) && preview.hasReasoningDetails !== true) {
		return null;
	}
	return {
		kind: "thinking_preview",
		text: thinkingText,
		preview: thinkingText,
		previewTruncated: preview.thinkingPreviewTruncated,
		toolCallCount: preview.toolCallCount,
		traceItemCount: preview.traceItemCount,
	};
}

function buildLiveReasoningSection(
	activeTurn: CompactActiveTurnSnapshot,
	preview: TurnTracePreview | undefined,
): ChronicleThinkingSection | null {
	const thinkingText = activeTurn.assistant.thinking;
	const toolCallCount = Math.max(
		activeTurn.toolCallCount,
		activeTurn.currentTool ? 1 : 0,
		preview?.toolCallCount ?? 0,
	);
	const traceItemCount = Math.max(activeTurn.traceItemCount, preview?.traceItemCount ?? 0);
	if (hasDisplayableText(thinkingText)) {
		return {
			kind: "thinking_preview",
			text: thinkingText,
			preview: reasoningPreviewTail(thinkingText),
			previewTruncated:
				thinkingText.length >= REASONING_PREVIEW_MAX_CHARS ||
				Boolean(preview?.thinkingPreviewTruncated),
			toolCallCount,
			traceItemCount,
		};
	}
	const section = buildReasoningSectionFromPreview(preview);
	if (!section && !toolCallCount && !traceItemCount && !activeTurn.usage) return null;
	return { ...(section ?? buildEmptyReasoningSection(preview)), toolCallCount, traceItemCount };
}

function sourceLabel(source: ProcessInput["source"]): string {
	switch (source) {
		case "app_steer":
			return "Operator note";
		case "external_comment":
			return "External comment";
		case "action_prompt":
			return "Action prompt";
		default:
			return "Input";
	}
}

function toPiInputSummary(preview: TurnTracePreview | undefined): ChroniclePiInputSummary | null {
	const previewInput = preview?.piInput;
	const fullPrompt = previewInput?.userInputPreview ?? "";
	if (fullPrompt.trim() === "") {
		return null;
	}
	return {
		fullPrompt,
		createdAt: previewInput?.createdAt ?? "",
	};
}

function hasChronicleInputBody(input: ChronicleInput): boolean {
	return hasDisplayableText(input.bodyMarkdown);
}

function isStandaloneChronicleOperatorInput(input: ChronicleInput): boolean {
	if (!hasChronicleInputBody(input)) {
		return false;
	}
	return input.source === "app_steer" || input.source === "external_comment";
}

function hasRenderableLeafOutcomeForTurn(
	turnRecordId: string,
	leafOutcomeSnapshots: readonly ProcessLeafOutcomeSnapshot[],
): boolean {
	return leafOutcomeSnapshots.some(
		(snapshot) =>
			snapshot.turnRecordId === turnRecordId &&
			snapshot.status === "ready" &&
			((typeof snapshot.rendererId === "string" && snapshot.rendererId.trim() !== "") ||
				hasDisplayableText(snapshot.fallbackMarkdown ?? "")),
	);
}

function shouldExposeEmptyReasoningDetails(
	turnRecord: Pick<TurnRecordView, "turnType" | "modelProfileId">,
	preview: TurnTracePreview | undefined,
): boolean {
	return (
		turnRecord.turnType === "llm" &&
		(preview?.hasReasoningDetails === true || turnRecord.modelProfileId !== null)
	);
}

function buildTurnClusterItem(input: {
	turnRecord: TurnRecordView;
	turnTracePreview: TurnTracePreview | undefined;
	hasRenderableLeafOutcome: boolean;
}): ChronicleTurnClusterItem {
	const { turnRecord, turnTracePreview } = input;
	const sections: ChronicleTurnClusterSection[] = [];
	const { presentation: turnPresentation } = turnRecord;
	const reasoningSection =
		buildReasoningSectionFromPreview(turnTracePreview) ??
		(shouldExposeEmptyReasoningDetails(turnRecord, turnTracePreview)
			? buildEmptyReasoningSection(turnTracePreview)
			: null);
	if (reasoningSection) {
		sections.push(reasoningSection);
	}

	const assistantText = turnTracePreview?.assistantTextPreview.trim() ?? "";
	const fallbackText =
		!hasDisplayableText(turnRecord.turnResultMarkdown) && hasDisplayableText(turnRecord.output)
			? turnRecord.output.trim()
			: "";

	if (turnRecord.progress) {
		sections.push({
			kind: "turn_progress",
			report: turnRecord.progress,
			recordedAt: turnRecord.progressRecordedAt,
			attemptStatus:
				turnRecord.status === "in_progress"
					? "in_progress"
					: turnRecord.outcome === "failed" || turnRecord.outcome === "superseded"
						? turnRecord.outcome
						: "succeeded",
		});
	}

	if (assistantText.length === 0 && fallbackText.length > 0) {
		sections.push({
			kind: "operator_decision",
			text: fallbackText,
		});
	}

	if (!input.hasRenderableLeafOutcome && hasDisplayableText(turnRecord.turnResultMarkdown)) {
		sections.push({
			kind: "turn_result",
			markdown: turnRecord.turnResultMarkdown,
			resultSummary: turnRecord.resultSummary,
		});
	}

	return {
		kind: "turn_cluster",
		parentTurnRecordId: turnRecord.parentTurnRecordId,
		reviewedTurnRecordId: turnRecord.reviewedTurnRecordId,
		resources: turnRecord.resources,
		actionLabel:
			turnPresentation === "operator_decision"
				? formatOperatorDecisionLabel(turnRecord.outcome)
				: null,
		chronologyAt: turnRecord.createdAt,
		anchorId: buildTurnAnchorId(turnRecord.id),
		turnRecordId: turnRecord.id,
		turnId: turnRecord.turnId,
		title: formatChronicleTurnTitle(turnRecord),
		...(turnRecord.iteration ? { iteration: turnRecord.iteration } : {}),
		createdAt: turnRecord.createdAt,
		turnPresentation,
		sections,
		modelProfileId: turnRecord.modelProfileId,
		usage: turnTracePreview?.usage ?? null,
		piInput: toPiInputSummary(turnTracePreview),
		facts: { startedAt: turnRecord.startedAt, endedAt: turnRecord.endedAt },
		failure:
			turnRecord.outcome === "failed"
				? { summary: turnRecord.output || turnRecord.summary || "This turn failed." }
				: undefined,
	};
}

function buildLeafOutcomeItems(
	snapshots: readonly ProcessLeafOutcomeSnapshot[],
	turnTitlesByTurnRecordId: ReadonlyMap<string, string>,
	processState: {
		lifecycleStatus: string | null;
		selectedTurnId: string | null;
		updatedAt: string | null;
	},
): ChronicleLeafOutcomeItem[] {
	return snapshots.map((snapshot) => ({
		kind: "leaf_outcome",
		chronologyAt: snapshot.anchoredAt,
		anchorId: buildLeafOutcomeAnchorId(snapshot.id),
		instanceId: snapshot.instanceId,
		snapshotId: snapshot.id,
		leafEntryId: snapshot.leafEntryId,
		turnRecordId: snapshot.turnRecordId,
		title: "Result",
		ownerTurnTitle: snapshot.turnRecordId
			? (turnTitlesByTurnRecordId.get(snapshot.turnRecordId) ?? null)
			: null,
		rendererId: snapshot.rendererId,
		schemaVersion: snapshot.schemaVersion,
		props: snapshot.props,
		fallbackMarkdown: snapshot.fallbackMarkdown,
		status: snapshot.status,
		warningCode: snapshot.warningCode,
		warningMessage: snapshot.warningMessage,
		anchoredAt: snapshot.anchoredAt,
		createdAt: snapshot.createdAt,
		processLifecycleStatus: processState.lifecycleStatus,
		processSelectedTurnId: processState.selectedTurnId,
		processUpdatedAt: processState.updatedAt,
	}));
}

function promptOrNull(value: string | null | undefined): string | null {
	return value?.trim() ? value : null;
}

function buildPromptItem(
	text: string | null | undefined,
	createdAt: string | null | undefined,
): ChroniclePromptItem {
	const resolvedText = promptOrNull(text) ?? "";
	return {
		kind: "prompt",
		anchorId: buildPromptAnchorId(),
		createdAt: typeof createdAt === "string" && createdAt.trim() !== "" ? createdAt : null,
		text: resolvedText,
		preview: truncateText(resolvedText || "No prompt recorded.", 120),
	};
}

function buildLiveTail(input: {
	turnRecord: TurnRecordView | null;
	activeTurn: CompactActiveTurnSnapshot | null | undefined;
	turnTracePreview: TurnTracePreview | undefined;
}): ChronicleLiveTailItem | null {
	const { turnRecord, activeTurn, turnTracePreview } = input;
	if (!turnRecord) {
		return null;
	}
	const runningToolCall =
		activeTurn?.currentTool?.status === "running" ? activeTurn.currentTool : null;
	const thinkingText = activeTurn?.assistant.thinking ?? "";
	const assistantText = activeTurn?.assistant.text.trim() ?? "";
	const hasThinkingText = thinkingText.trim().length > 0;
	const reasoningSection = activeTurn
		? buildLiveReasoningSection(activeTurn, turnTracePreview)
		: null;
	const state = runningToolCall
		? "tool_running"
		: hasThinkingText
			? "thinking"
			: assistantText.length > 0
				? "streaming"
				: "waiting";
	const progressSummary = turnRecord.progress?.summary?.trim();
	const preparationCompleted = Boolean(
		turnRecord.progress?.steps.length &&
			turnRecord.progress.steps.every((step) => step.status === "completed"),
	);
	const hasModelActivity = Boolean(
		hasThinkingText ||
			assistantText ||
			activeTurn?.currentTool ||
			reasoningSection?.traceItemCount ||
			reasoningSection?.toolCallCount ||
			activeTurn?.usage,
	);
	const activitySummary =
		progressSummary &&
		(turnRecord.turnType === "automatic" ||
			(turnRecord.turnType === "llm" && !preparationCompleted && !hasModelActivity))
			? progressSummary
			: undefined;
	const copy =
		state === "tool_running"
			? `Running ${formatDefinition(runningToolCall?.toolName ?? "tool")}…`
			: state === "thinking"
				? (reasoningSection?.preview ?? "")
				: state === "streaming"
					? truncateText(assistantText, 320)
					: getChronicleTurnPreview(turnRecord, 220) || "Waiting for more activity…";
	const stateLabel =
		activitySummary ??
		(state === "tool_running"
			? "Running action"
			: state === "thinking"
				? "Reasoning"
				: state === "streaming"
					? "Writing response"
					: turnRecord.turnType === "automatic"
						? "Running…"
						: "Waiting for activity");

	return {
		kind: "live_tail",
		progress: turnRecord.progress,
		progressRecordedAt: turnRecord.progressRecordedAt,
		parentTurnRecordId: turnRecord.parentTurnRecordId,
		anchorId: buildLiveTailAnchorId(turnRecord.id),
		turnRecordId: turnRecord.id,
		turnId: turnRecord.turnId,
		turnType: turnRecord.turnType,
		title: formatChronicleTurnTitle(turnRecord),
		...(turnRecord.iteration ? { iteration: turnRecord.iteration } : {}),
		state,
		stateLabel,
		activitySummary,
		copy,
		assistantTextPreview: reasoningPreviewTail(assistantText),
		reasoningSection:
			reasoningSection ??
			(activeTurn && turnRecord.turnType === "llm" && assistantText.length === 0
				? buildEmptyReasoningSection(turnTracePreview)
				: null),
		toolCall: runningToolCall,
		usage: activeTurn?.usage ?? null,
		modelProfileId: turnRecord.modelProfileId,
		piInput: toPiInputSummary(turnTracePreview),
		facts: {
			startedAt: turnRecord.startedAt ?? activeTurn?.startedAt ?? null,
			endedAt: turnRecord.endedAt,
		},
	};
}

function buildRetryLineageRootIndex(turnRecords: readonly TurnRecordView[]): Map<string, string> {
	const durableById = new Map(turnRecords.map((turnRecord) => [turnRecord.id, turnRecord]));
	const rootByTurnRecordId = new Map<string, string>();

	const resolveRootTurnRecordId = (turnRecordId: string): string => {
		const cached = rootByTurnRecordId.get(turnRecordId);
		if (cached) {
			return cached;
		}
		let currentTurnRecordId = turnRecordId;
		const seenTurnRecordIds = new Set<string>();
		while (!seenTurnRecordIds.has(currentTurnRecordId)) {
			seenTurnRecordIds.add(currentTurnRecordId);
			const currentTurnRecord = durableById.get(currentTurnRecordId);
			const parentTurnRecordId = currentTurnRecord?.parentTurnRecordId ?? null;
			if (!parentTurnRecordId) {
				break;
			}
			currentTurnRecordId = parentTurnRecordId;
		}
		rootByTurnRecordId.set(turnRecordId, currentTurnRecordId);
		return currentTurnRecordId;
	};

	for (const turnRecord of turnRecords) {
		resolveRootTurnRecordId(turnRecord.id);
	}

	return rootByTurnRecordId;
}

function buildTurnRailItems(
	turnRecords: readonly TurnRecordView[],
	liveTail: ChronicleLiveTailItem | null,
): ChronicleProjectedTurnRailItem[] {
	const retryLineageRootByTurnRecordId = buildRetryLineageRootIndex(turnRecords);
	return turnRecords.map((turnRecord) => ({
		...buildChronicleTurnRailItem(turnRecord),
		anchorId:
			turnRecord.status === "in_progress" && liveTail
				? liveTail.anchorId
				: buildTurnAnchorId(turnRecord.id),
		retryLineageRootTurnRecordId:
			retryLineageRootByTurnRecordId.get(turnRecord.id) ?? turnRecord.id,
	}));
}

function buildTerminalRailItem(
	terminalStatus: ProcessTerminalStatus | null,
): ChronicleTerminalRailItem | null {
	if (!terminalStatus) {
		return null;
	}
	return {
		terminalStatus,
		anchorId: buildTerminalAnchorId(terminalStatus),
		title: getProcessTerminalRailTitle(terminalStatus),
	};
}

function chronicleItemOrder(item: ChronicleTimelineItem): number {
	switch (item.kind) {
		case "prompt":
			return -1;
		case "operator_input":
			return 0;
		case "turn_cluster":
			return 1;
		case "leaf_outcome":
			return 2;
		default:
			return 3;
	}
}

function compareChronicleItems(left: ChronicleTimelineItem, right: ChronicleTimelineItem): number {
	if (!("chronologyAt" in left) || !("chronologyAt" in right)) {
		return 0;
	}
	const timestampComparison = left.chronologyAt.localeCompare(right.chronologyAt);
	if (timestampComparison !== 0) {
		return timestampComparison;
	}
	return chronicleItemOrder(left) - chronicleItemOrder(right);
}

export function extractChronicleReasoningTurnRecordIds(
	projection: ChronicleProjection,
	questionRequests: readonly ProcessQuestionRequest[] = [],
): string[] {
	const questionTurnRecordIds = new Set(questionRequests.map((request) => request.turnRecordId));
	return projection.timelineItems.flatMap((item) => {
		if (item.kind !== "turn_cluster" && item.kind !== "live_tail") return [];
		const hasReasoning =
			item.kind === "turn_cluster"
				? item.sections.some((section) => section.kind === "thinking_preview")
				: item.reasoningSection || item.turnType === "llm";
		return hasReasoning || questionTurnRecordIds.has(item.turnRecordId) ? [item.turnRecordId] : [];
	});
}

export function buildChronicleProjection(
	input: BuildChronicleProjectionInput,
): ChronicleProjection {
	const isTerminal = input.lifecycleStatus === "completed" || input.lifecycleStatus === "aborted";
	const resolvedTerminalStatus: ProcessTerminalStatus | null = isTerminal
		? (input.lifecycleStatus as ProcessTerminalStatus)
		: null;
	const displayPromptText =
		promptOrNull(input.initialUserInputText) ?? promptOrNull(input.promptText);
	const promptItem = displayPromptText
		? buildPromptItem(displayPromptText, input.promptCreatedAt)
		: null;
	const completedTurnRecords = input.turnRecords.filter(
		(turnRecord) => turnRecord.status === "completed",
	);
	const completedTurnClusters = completedTurnRecords.map((turnRecord) =>
		buildTurnClusterItem({
			turnRecord,
			turnTracePreview: input.turnTracePreviewIndex?.[turnRecord.id],
			hasRenderableLeafOutcome: hasRenderableLeafOutcomeForTurn(
				turnRecord.id,
				input.leafOutcomeSnapshots,
			),
		}),
	);
	const operatorInputs = input.inputs
		.filter(isStandaloneChronicleOperatorInput)
		.map<ChronicleOperatorInputItem>((processInput) => ({
			kind: "operator_input",
			chronologyAt: processInput.receivedAt,
			inputId: processInput.id,
			source: processInput.source,
			sourceLabel: sourceLabel(processInput.source),
			bodyMarkdown: processInput.bodyMarkdown,
			receivedAt: processInput.receivedAt,
		}));
	const turnTitlesByTurnRecordId = new Map(
		input.turnRecords.map((turnRecord) => [turnRecord.id, formatChronicleTurnTitle(turnRecord)]),
	);
	const leafOutcomeItems = buildLeafOutcomeItems(
		input.leafOutcomeSnapshots,
		turnTitlesByTurnRecordId,
		{
			lifecycleStatus: input.lifecycleStatus ?? null,
			selectedTurnId: input.selectedTurnId ?? null,
			updatedAt: input.processUpdatedAt ?? null,
		},
	);
	const activeTurnRecord =
		input.turnRecords.find((turnRecord) => turnRecord.status === "in_progress") ?? null;
	const liveTail = buildLiveTail({
		turnRecord: activeTurnRecord,
		activeTurn: input.activeTurn,
		turnTracePreview: activeTurnRecord
			? input.turnTracePreviewIndex?.[activeTurnRecord.id]
			: undefined,
	});
	const terminalRailItem = buildTerminalRailItem(resolvedTerminalStatus);
	const timelineItems: ChronicleTimelineItem[] = [
		...(promptItem ? [promptItem] : []),
		...completedTurnClusters,
		...operatorInputs,
		...leafOutcomeItems,
	].sort(compareChronicleItems);

	if (liveTail) {
		timelineItems.push(liveTail);
	} else if (
		input.definesLeafOutcome &&
		completedTurnClusters.length > 0 &&
		leafOutcomeItems.length === 0
	) {
		timelineItems.push({
			kind: "leaf_outcome_placeholder",
			latestTurnTitle: completedTurnClusters.at(-1)?.title ?? null,
		});
	}

	const latestAnchorableTimelineItem = timelineItems.findLast((item) => "anchorId" in item);
	const latestFocusedTurnId = timelineItems.findLast((item) => {
		return (
			((item.kind === "turn_cluster" || item.kind === "live_tail") &&
				typeof item.turnRecordId === "string") ||
			item.kind === "leaf_outcome"
		);
	});

	return {
		promptItem,
		turnRailItems: buildTurnRailItems(input.turnRecords, liveTail),
		terminalRailItem,
		timelineItems,
		initialAnchorId: terminalRailItem?.anchorId ?? latestAnchorableTimelineItem?.anchorId ?? null,
		initialFocusedTurnId:
			activeTurnRecord?.id ??
			(latestFocusedTurnId && "turnRecordId" in latestFocusedTurnId
				? latestFocusedTurnId.turnRecordId
				: (input.turnRecords.at(-1)?.id ?? null)),
		liveTail,
	};
}
