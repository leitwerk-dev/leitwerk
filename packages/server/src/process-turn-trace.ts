import {
	asUnknownRecord,
	type ProcessEvent,
	type ProcessTurnRecord,
	readNonBlankString,
	trimToNull,
} from "@leitwerk-dev/domain";
import {
	asWsEventPayloadRecord,
	buildPrimaryPathOperationalTraceItem,
	type CompactTurnSummary,
	compareTimestampStrings,
	createLiveTurnProjection,
	createTurnContinuationIndex,
	extractPiSessionMessageText,
	isPiSessionMessageEntryWithRecord,
	isToolResultTruncated,
	mergeUsageSnapshots,
	normalizeUsageSnapshot,
	type PiSessionContentBlock,
	type PiSessionEntry,
	type PiSessionMessageRecord,
	type PrimaryPathOperationalTraceItemSnapshot,
	type PrimaryPathStreamingAssistantSnapshot,
	type PrimaryPathTraceItemSnapshot,
	REASONING_PREVIEW_MAX_CHARS,
	reasoningPreviewTail,
	type TurnPiInputPart,
	type TurnPiInputSnapshot,
	type TurnTracePreview,
	type TurnTraceSnapshot,
	type TurnTraceToolCallSnapshot,
	truncateTextPreview,
} from "@leitwerk-dev/protocol";
import type { TraceInspectionCapture } from "./db/execution-inspection-repo.js";
import type { ReadonlyPiSessionTree } from "./pi-session-tree.js";
import { indexTurnActivity } from "./turn-activity.js";

const MULTI_PART_PI_INPUT_SEPARATOR =
	"\n\n--- UI-added separator between Pi input messages ---\n\n";
const PREVIEW_MAX_LENGTH = 520;

function buildTurnPiInputSnapshot(parts: readonly TurnPiInputPart[]): TurnPiInputSnapshot | null {
	const firstPart = parts[0];
	if (!firstPart) {
		return null;
	}
	return {
		parts: [...parts],
		fullPrompt: parts.map((part) => part.text).join(MULTI_PART_PI_INPUT_SEPARATOR),
		createdAt: firstPart.createdAt,
		userInput: null,
	};
}

function isContentBlock(value: unknown): value is PiSessionContentBlock {
	return typeof value === "object" && value !== null && !Array.isArray(value) && "type" in value;
}

function normalizeContentBlocks(content: unknown): PiSessionContentBlock[] {
	if (typeof content === "string") {
		return [{ type: "text", text: content }];
	}
	if (!Array.isArray(content)) {
		return [];
	}
	return content.filter(isContentBlock);
}

function normalizeToolArguments(value: unknown): Record<string, unknown> | null {
	const record = asUnknownRecord(value);
	return record ? { ...record } : null;
}

function extractToolResultValue(message: PiSessionMessageRecord): unknown {
	if ("details" in message && message.details !== undefined) {
		return message.details;
	}
	const text = extractPiSessionMessageText(message.content).trim();
	if (text !== "") {
		return text;
	}
	return message.content ?? null;
}

/** @internal */
type TraceTurnRecord = Pick<
	ProcessTurnRecord,
	"id" | "turnType" | "forkPiEntryId" | "resultPiEntryId" | "startedAt" | "endedAt" | "status"
>;

/** Pi sends custom messages to the model as user input; their details stay out of context. */
function traceSessionEntries(tree: ReadonlyPiSessionTree): PiSessionEntry[] {
	return tree.entries.map((entry) =>
		entry.type === "custom_message"
			? {
					id: entry.id,
					parentId: entry.parentId,
					timestamp: entry.timestamp,
					type: "message",
					message: { role: "user", content: entry.content },
				}
			: (entry as unknown as PiSessionEntry),
	);
}

function indexEventsByTurnRecordId(
	events: readonly ProcessEvent[] = [],
): Map<string, ProcessEvent[]> {
	const index = new Map<string, ProcessEvent[]>();
	for (const event of events) {
		const turnRecordId = eventTurnRecordId(event);
		if (turnRecordId) {
			const turnEvents = index.get(turnRecordId) ?? [];
			turnEvents.push(event);
			index.set(turnRecordId, turnEvents);
		}
	}
	return index;
}

function appendOperationalTraceItem(
	traceItems: PrimaryPathTraceItemSnapshot[],
	item: PrimaryPathOperationalTraceItemSnapshot | null,
): void {
	if (!item) {
		return;
	}
	if (
		traceItems.some(
			(existing) =>
				existing.kind === "operational_event" &&
				existing.eventType === item.eventType &&
				existing.message === item.message &&
				existing.timestamp === item.timestamp,
		)
	) {
		return;
	}
	traceItems.push(item);
}

function buildAssistantErrorTraceItem(
	entry: PiSessionEntry,
	message: PiSessionMessageRecord,
): PrimaryPathOperationalTraceItemSnapshot | null {
	if (message.role !== "assistant" || message.stopReason !== "error") {
		return null;
	}
	const errorMessage = readNonBlankString(message.errorMessage);
	if (!errorMessage) {
		return null;
	}
	return buildPrimaryPathOperationalTraceItem({
		eventType: "pi.error",
		data: asWsEventPayloadRecord({
			message: errorMessage,
			errorMessage,
			provider: readNonBlankString(message.provider),
			model: readNonBlankString(message.model),
			timestamp: entry.timestamp,
		}),
		fallbackTimestamp: entry.timestamp,
	});
}

function buildCompactionEntryTraceItem(
	entry: PiSessionEntry,
): PrimaryPathOperationalTraceItemSnapshot | null {
	if (entry.type !== "compaction") {
		return null;
	}
	const record = asUnknownRecord(entry);
	const summary = typeof record?.summary === "string" ? record.summary.trim() : "";
	return {
		kind: "operational_event",
		eventType: "pi.compaction.end",
		severity: "success",
		title: "Context compacted",
		message: summary ? `Pi compacted context. Summary:\n${summary}` : "Pi compacted context.",
		timestamp: entry.timestamp,
	};
}

function eventTurnRecordId(event: ProcessEvent): string | null {
	return readNonBlankString(event.data.turnRecordId);
}

function compareOperationalTraceItems(
	left: PrimaryPathOperationalTraceItemSnapshot,
	right: PrimaryPathOperationalTraceItemSnapshot,
): number {
	return (
		compareTimestampStrings(left.timestamp, right.timestamp) ||
		left.eventType.localeCompare(right.eventType) ||
		left.message.localeCompare(right.message)
	);
}

function ensureSortedTraceItems(
	traceItems: PrimaryPathTraceItemSnapshot[],
): PrimaryPathTraceItemSnapshot[] {
	const operationalTraceItems = traceItems
		.filter(
			(traceItem): traceItem is PrimaryPathOperationalTraceItemSnapshot =>
				traceItem.kind === "operational_event",
		)
		.sort(compareOperationalTraceItems);
	let nextOperationalIndex = 0;
	return traceItems.map((traceItem) => {
		if (traceItem.kind !== "operational_event") {
			return traceItem;
		}
		const nextOperationalTraceItem = operationalTraceItems[nextOperationalIndex];
		nextOperationalIndex += 1;
		return nextOperationalTraceItem ?? traceItem;
	});
}

function buildTurnTraceFromSlice(input: {
	turnRecordId: string;
	turnSlice: readonly PiSessionEntry[];
	activity?: ReturnType<typeof indexTurnActivity>;
	events?: readonly ProcessEvent[];
}): TurnTraceSnapshot | undefined {
	const { turnSlice } = input;

	const promptParts: TurnPiInputPart[] = [];
	const assistant: PrimaryPathStreamingAssistantSnapshot = {
		text: "",
		thinking: "",
		lastUpdatedAt: null,
	};
	const toolCalls: TurnTraceToolCallSnapshot[] = [];
	const toolCallsById = new Map<string, TurnTraceToolCallSnapshot>();
	const traceItems: PrimaryPathTraceItemSnapshot[] = [];
	let usage: TurnTraceSnapshot["usage"] = null;

	const ensureToolCall = (toolInput: {
		toolCallId: string;
		toolName: string;
		startedAt: string;
		arguments: Record<string, unknown> | null;
	}): TurnTraceToolCallSnapshot => {
		const existing = toolCallsById.get(toolInput.toolCallId);
		if (existing) {
			if (!existing.arguments && toolInput.arguments) {
				existing.arguments = toolInput.arguments;
			}
			return existing;
		}
		const toolCall: TurnTraceToolCallSnapshot = {
			toolCallId: toolInput.toolCallId,
			toolName: toolInput.toolName,
			status: "running",
			startedAt: toolInput.startedAt,
			completedAt: null,
			arguments: toolInput.arguments,
			isError: false,
			resultText: null,
			truncated: false,
		};
		toolCalls.push(toolCall);
		toolCallsById.set(toolInput.toolCallId, toolCall);
		traceItems.push({ kind: "tool_call", toolCallId: toolInput.toolCallId });
		return toolCall;
	};

	for (const entry of turnSlice) {
		if (!isPiSessionMessageEntryWithRecord(entry)) {
			appendOperationalTraceItem(traceItems, buildCompactionEntryTraceItem(entry));
			continue;
		}
		const message = entry.message as PiSessionMessageRecord;
		appendOperationalTraceItem(traceItems, buildAssistantErrorTraceItem(entry, message));
		const role = trimToNull(message.role);
		if (role === "user") {
			const promptText = extractPiSessionMessageText(message.content);
			if (promptText.trim() !== "") {
				promptParts.push({
					role: "user",
					text: promptText,
					createdAt: entry.timestamp,
				});
			}
			continue;
		}
		if (role === "assistant") {
			const blocks = normalizeContentBlocks(message.content);
			input.activity?.retained(entry.id, role, blocks);
			for (const block of blocks) {
				if (block.type === "thinking" && typeof block.thinking === "string") {
					if (block.thinking.length > 0) {
						assistant.thinking += block.thinking;
						assistant.lastUpdatedAt = entry.timestamp;
						traceItems.push({ kind: "thinking", text: block.thinking });
					}
					continue;
				}
				if (block.type === "toolCall") {
					const toolCallId = trimToNull(block.id);
					const toolName = trimToNull(block.name);
					if (!toolCallId || !toolName) {
						continue;
					}
					ensureToolCall({
						toolCallId,
						toolName,
						startedAt: entry.timestamp,
						arguments: normalizeToolArguments(block.arguments),
					});
					continue;
				}
				if (block.type === "text" && typeof block.text === "string") {
					assistant.text += block.text;
					assistant.lastUpdatedAt = entry.timestamp;
				}
			}
			usage = mergeUsageSnapshots(usage, normalizeUsageSnapshot(message.usage));
			continue;
		}
		if (role !== "toolResult") {
			continue;
		}
		const toolCallId = trimToNull(message.toolCallId);
		const toolName = trimToNull(message.toolName) ?? "tool";
		if (!toolCallId) {
			continue;
		}
		input.activity?.retained(entry.id, role, [], toolCallId);
		const toolCall = ensureToolCall({
			toolCallId,
			toolName,
			startedAt: entry.timestamp,
			arguments: null,
		});
		const resultValue = extractToolResultValue(message);
		const resultContent = message.content ?? null;
		const rawResultText = extractPiSessionMessageText(resultContent);
		const resultText = rawResultText.trim() === "" ? null : rawResultText;
		const resultDetails = "details" in message ? message.details : null;
		const truncated = isToolResultTruncated({ resultText, resultDetails, resultValue });
		toolCall.status = "completed";
		toolCall.completedAt = entry.timestamp;
		toolCall.isError = message.isError === true;
		toolCall.resultText = resultText;
		toolCall.truncated = truncated;
	}

	for (const event of input.events ?? []) {
		if (eventTurnRecordId(event) === input.turnRecordId) {
			appendOperationalTraceItem(
				traceItems,
				buildPrimaryPathOperationalTraceItem({
					eventType: event.eventType,
					data: asWsEventPayloadRecord(event.data),
					fallbackTimestamp: event.createdAt,
				}),
			);
		}
	}

	if (
		assistant.text === "" &&
		assistant.thinking === "" &&
		toolCalls.length === 0 &&
		usage === null &&
		promptParts.length === 0 &&
		traceItems.length === 0
	) {
		return undefined;
	}

	return {
		assistant,
		toolCalls,
		traceItems: ensureSortedTraceItems(traceItems),
		usage,
		piInput: buildTurnPiInputSnapshot(promptParts),
	};
}

function turnSlice(tree: ReadonlyPiSessionTree, record: TraceTurnRecord) {
	return createTurnContinuationIndex(traceSessionEntries(tree)).buildSlice(record, {
		endedAt: record.endedAt,
	});
}

/** Unassigned messages can rule out raw event fallback. They never establish ownership or aliases. @internal */
export function protectUnassignedTurnActivity(
	tree: ReadonlyPiSessionTree,
	record: TraceTurnRecord,
	owner: (entryId: string) => string | null,
	activity: ReturnType<typeof indexTurnActivity>,
) {
	if (record.turnType !== "llm") return;
	// Use the same fork, time and failure bounds as committed reasoning, even
	// when the worker saved a partial session but never reported a result.
	for (const entry of turnSlice(tree, record)) {
		if (!isPiSessionMessageEntryWithRecord(entry) || owner(entry.id) !== null) continue;
		const message = entry.message as PiSessionMessageRecord;
		const role = trimToNull(message.role);
		if (role === "assistant")
			activity.retained(entry.id, role, normalizeContentBlocks(message.content));
		if (role === "toolResult")
			activity.retained(entry.id, role, [], trimToNull(message.toolCallId));
	}
}

export function buildTurnTraceFromSession(input: {
	tree: ReadonlyPiSessionTree;
	turnRecord: TraceTurnRecord;
	activity?: ReturnType<typeof indexTurnActivity>;
	events?: readonly ProcessEvent[];
}): TurnTraceSnapshot | undefined {
	if (input.turnRecord.turnType !== "llm") {
		return undefined;
	}
	return buildTurnTraceFromSlice({
		turnRecordId: input.turnRecord.id,
		activity: input.activity,
		turnSlice: turnSlice(input.tree, input.turnRecord),
		events: input.events,
	});
}

/** Complete a retained turn without replacing unrelated messages or richer tool results. */
export function buildCommittedTurnTrace(input: {
	tree: ReadonlyPiSessionTree;
	turnRecord: TraceTurnRecord;
	events: readonly ProcessEvent[];
	links?: readonly TraceInspectionCapture[];
}): TurnTraceSnapshot {
	const activity = indexTurnActivity(
		input.events.filter((event) => eventTurnRecordId(event) === input.turnRecord.id),
		input.links,
	);
	const retained = buildTurnTraceFromSession({ ...input, activity });
	const recorded = createLiveTurnProjection(activity.remaining()).snapshot();
	if (!retained) return recorded;
	retained.usage ??= recorded.usage;
	const tools = new Map(retained.toolCalls.map((tool) => [tool.toolCallId, tool]));
	for (const tool of recorded.toolCalls) {
		const saved = tools.get(tool.toolCallId);
		if (!saved) {
			retained.toolCalls.push(tool);
			continue;
		}
		if (tool.arguments && !saved.arguments) {
			saved.arguments = tool.arguments;
			saved.startedAt = tool.startedAt;
		}
		if (saved.status !== "completed" && tool.status === "completed") {
			saved.status = "completed";
			saved.completedAt = tool.completedAt;
			saved.resultText = tool.resultText;
			saved.truncated = tool.truncated;
			saved.isError = tool.isError;
		}
	}
	// Without positive stream identities, only extend an exact prefix.
	let thinkingOffset: number | null = null;
	for (const field of ["text", "thinking"] as const) {
		const previous = retained.assistant[field];
		const streamed = recorded.assistant[field];
		const prefix = activity.isSeparateStream(field) ? "" : previous;
		if (streamed.length > prefix.length && streamed.startsWith(prefix)) {
			retained.assistant[field] += streamed.slice(prefix.length);
			retained.assistant.lastUpdatedAt = recorded.assistant.lastUpdatedAt;
			if (field === "thinking") thinkingOffset = prefix.length;
		}
	}
	for (const item of recorded.traceItems) {
		if (item.kind === "tool_call" && !tools.has(item.toolCallId)) retained.traceItems.push(item);
		if (item.kind === "thinking" && thinkingOffset !== null) {
			const text = item.text.slice(thinkingOffset);
			if (text) retained.traceItems.push({ kind: "thinking", text });
			thinkingOffset = Math.max(0, thinkingOffset - item.text.length);
		}
	}
	return retained;
}

/** @internal */
export function buildTurnTracePreview(
	turnRecordId: string,
	trace: TurnTraceSnapshot | undefined,
): TurnTracePreview {
	const assistantText = truncateTextPreview(trace?.assistant.text.trim() ?? "", PREVIEW_MAX_LENGTH);
	const thinkingPreview = {
		text: reasoningPreviewTail(trace?.assistant.thinking ?? ""),
		truncated: (trace?.assistant.thinking.length ?? 0) > 1024,
	};
	const piInput = trace?.piInput ?? null;
	const userInputPreview = piInput?.fullPrompt
		? truncateTextPreview(piInput.fullPrompt.trim(), PREVIEW_MAX_LENGTH).text
		: null;
	return {
		turnRecordId,
		assistantTextPreview: assistantText.text,
		assistantTextTruncated: assistantText.truncated,
		thinkingPreview: thinkingPreview.text,
		thinkingPreviewTruncated: thinkingPreview.truncated,
		toolCallCount: trace?.toolCalls.length ?? 0,
		traceItemCount: trace?.traceItems.length ?? 0,
		hasReasoningDetails: Boolean(
			trace &&
				(trace.assistant.thinking.trim() !== "" ||
					trace.toolCalls.length > 0 ||
					trace.traceItems.length > 0 ||
					trace.piInput ||
					trace.usage),
		),
		usage: trace?.usage ?? null,
		piInput: piInput
			? {
					createdAt: piInput.createdAt,
					partCount: piInput.parts.length,
					userInputPreview,
				}
			: null,
	};
}

/** @internal */
export function buildTurnTracePreviewFromCompactSummary(
	turnRecordId: string,
	summary: CompactTurnSummary,
): TurnTracePreview {
	return {
		turnRecordId,
		assistantTextPreview: summary.assistant.text,
		assistantTextTruncated: summary.assistant.text.length >= REASONING_PREVIEW_MAX_CHARS,
		thinkingPreview: summary.assistant.thinking,
		thinkingPreviewTruncated: summary.assistant.thinking.length >= REASONING_PREVIEW_MAX_CHARS,
		toolCallCount: summary.toolCallCount,
		traceItemCount: summary.traceItemCount,
		hasReasoningDetails: Boolean(
			summary.assistant.thinking || summary.traceItemCount || summary.usage,
		),
		usage: summary.usage,
		piInput: null,
	};
}

/** @internal */
interface TurnTraceCollectionInput {
	tree: ReadonlyPiSessionTree;
	turnRecords: readonly TraceTurnRecord[];
	events?: readonly ProcessEvent[];
}

function visitTurnTraces(
	input: TurnTraceCollectionInput,
	visit: (turnRecordId: string, trace: TurnTraceSnapshot) => void,
): void {
	const continuationIndex = createTurnContinuationIndex(traceSessionEntries(input.tree));
	const eventsByTurnRecordId = indexEventsByTurnRecordId(input.events);
	for (const turnRecord of input.turnRecords) {
		if (turnRecord.turnType !== "llm") {
			continue;
		}
		const trace = buildTurnTraceFromSlice({
			turnRecordId: turnRecord.id,
			turnSlice: continuationIndex.buildSlice(turnRecord, { endedAt: turnRecord.endedAt }),
			events: eventsByTurnRecordId.get(turnRecord.id),
		});
		if (trace) {
			visit(turnRecord.id, trace);
		}
	}
}

export function buildTurnTracePreviewsFromSession(
	input: TurnTraceCollectionInput,
): Record<string, TurnTracePreview> {
	const previews: Record<string, TurnTracePreview> = {};
	visitTurnTraces(input, (turnRecordId, trace) => {
		previews[turnRecordId] = buildTurnTracePreview(turnRecordId, trace);
	});
	return previews;
}

/** @internal */
export function buildTurnTraceIndexFromSession(
	input: TurnTraceCollectionInput,
): Record<string, TurnTraceSnapshot> {
	const traces: Record<string, TurnTraceSnapshot> = {};
	visitTurnTraces(input, (turnRecordId, trace) => {
		traces[turnRecordId] = trace;
	});
	return traces;
}
