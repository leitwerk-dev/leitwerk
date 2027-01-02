import type { InspectionTraceMessage, TurnTraceToolCallSnapshot } from "@leitwerk-dev/protocol";

/** Index the first retained result for each call. @internal */
export function indexToolResults(messages: readonly InspectionTraceMessage[] = []) {
	const results = new Map<string, InspectionTraceMessage>();
	for (const message of messages) {
		const id = message.toolCallId;
		if (message.role === "toolResult" && id && !results.has(id)) results.set(id, message);
	}
	return results;
}

/** Correlate retained outcomes without inferring success from a missing live projection. @internal */
export function inspectionToolCall(
	call: Extract<InspectionTraceMessage["blocks"][number]["content"], { type: "toolCall" }>,
	timestamp: string,
	result?: InspectionTraceMessage,
	recorded?: TurnTraceToolCallSnapshot,
) {
	if (recorded && !result)
		return {
			...recorded,
			toolName: call.name,
			arguments: call.arguments,
			// A lone result event has its completion timestamp in both fields.
			startedAt: recorded.startedAt === recorded.completedAt ? timestamp : recorded.startedAt,
		};
	return {
		toolCallId: call.id,
		toolName: call.name,
		arguments: call.arguments,
		status: result ? ("completed" as const) : ("unknown" as const),
		startedAt: timestamp,
		completedAt: result?.timestamp ?? null,
		resultText: result
			? result.blocks
					.flatMap((block) => (block.content.type === "text" ? [block.content.text] : []))
					.join("\n")
			: null,
		truncated: result?.truncated ?? false,
		isError: result?.isError ?? false,
	};
}
