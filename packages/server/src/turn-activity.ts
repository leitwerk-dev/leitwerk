import type { ProcessEvent } from "@leitwerk-dev/domain";
import type { PiSessionContentBlock } from "@leitwerk-dev/protocol";
import type { TraceInspectionCapture } from "./db/execution-inspection-repo.js";

/** Correlate a single execution's durable events with retained messages. @internal */
export function indexTurnActivity(
	events: readonly ProcessEvent[],
	captures: readonly TraceInspectionCapture[] = [],
) {
	const streams = new Map<string, string>();
	const streamKey = (lease: string, turn: string) => `stream:${lease}\0${turn}`;
	for (const { fact, workerLeaseId } of captures) {
		if (fact.kind === "entry_link" && fact.piTurnId && !streams.has(fact.entryId))
			streams.set(fact.entryId, streamKey(workerLeaseId, fact.piTurnId));
	}
	const thinking: ProcessEvent[] = [];
	const unlinkedContent = new Set<string>();
	const byIdentity = Map.groupBy(events, (event) => {
		const { eventType, data } = event;
		if (eventType === "pi.stream.delta") {
			const { workerLeaseId, turnId } = data;
			if (data.streamType === "thinking") thinking.push(event);
			if (
				typeof workerLeaseId === "string" &&
				workerLeaseId &&
				typeof turnId === "string" &&
				turnId
			)
				return streamKey(workerLeaseId, turnId);
			return data.streamType === "thinking" ? "unlinked:thinking" : "unlinked:text";
		}
		if (typeof data.toolCallId === "string") {
			if (eventType === "pi.tool.call" || eventType === "pi.tool.started")
				return `call:${data.toolCallId}`;
			if (eventType === "pi.tool.result" || eventType === "pi.tool.completed")
				return `result:${data.toolCallId}`;
		}
		return null;
	});
	const covered = new Set<ProcessEvent>();
	const claim = (matches: readonly ProcessEvent[] = []) => {
		const aliases: string[] = [];
		for (const event of matches) {
			if (covered.has(event)) continue;
			covered.add(event);
			if (event.eventSequence !== undefined) aliases.push(`event:${event.eventSequence}`);
		}
		return aliases;
	};
	return {
		retained(
			entryId: string,
			role: string,
			blocks: readonly PiSessionContentBlock[],
			toolCallId?: string | null,
		) {
			if (role === "toolResult" && toolCallId) return claim(byIdentity.get(`result:${toolCallId}`));
			if (role !== "assistant") return [];
			const stream = streams.get(entryId);
			const aliases = stream ? claim(byIdentity.get(stream)) : [];
			for (const block of blocks) {
				if (!stream) unlinkedContent.add(block.type);
				if (block.type === "toolCall") aliases.push(...claim(byIdentity.get(`call:${block.id}`)));
				// Suppress ambiguous deltas without inventing a link to this entry.
				if (block.type === "thinking" && block.redacted)
					claim((stream ? byIdentity.get("unlinked:thinking") : thinking)?.splice(0));
			}
			return aliases;
		},
		// Once matching streams are claimed, fully linked deltas add distinct activity.
		isSeparateStream: (field: "thinking" | "text") =>
			!unlinkedContent.has(field) && !byIdentity.get(`unlinked:${field}`)?.length,
		remaining: () => events.filter((event) => !covered.has(event)),
	};
}
