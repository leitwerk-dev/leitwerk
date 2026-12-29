import { createReadStream, existsSync } from "node:fs";
import { createInterface } from "node:readline";
import type { SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import type { PiTreeHandle } from "../pi-adapter.js";
import type { PreparedLlmSession, PreparedWorkerSession } from "./bootstrap-session.js";
import type { SelectedTurnExecutionResult } from "./turn-execution.js";

/** @internal */
export type RecordedOutcome = Extract<SelectedTurnExecutionResult, { kind: "outcome" }>;
const marker = "leitwerk.validated-outcome.v1";
interface Evidence {
	instanceId: string;
	startRecordId: string;
	result: RecordedOutcome;
}

// Capture only the post-validation representation. Tool arguments can differ from
// the submitted params (for example when Markdown is extracted into the result).
/** @internal */
export function recordOutcome(
	pi: PiTreeHandle,
	session: PreparedWorkerSession,
	result: SelectedTurnExecutionResult,
) {
	if (
		result.kind !== "outcome" ||
		!("appendRecoveryEntry" in pi) ||
		typeof pi.appendRecoveryEntry !== "function"
	)
		return;
	const evidence: Evidence = {
		instanceId: session.processSnapshot.id,
		startRecordId: session.startRecordId,
		result,
	};
	pi.appendRecoveryEntry(marker, evidence);
}

// Read the durable session before activating Pi or delivering queued inputs. In
// particular, adding an input here would invalidate the recorded snapshot digest.
/** @internal */
export async function readRetainedOutcome(session: PreparedLlmSession) {
	const { SessionManager } = await import("@earendil-works/pi-coding-agent");
	// Pi's tolerant reader skips malformed lines. Never infer absence of a
	// completion from a torn session.
	if (existsSync(session.treeFile)) {
		const lines = createInterface({
			input: createReadStream(session.treeFile),
			crlfDelay: Infinity,
		});
		for await (const line of lines)
			if (line.trim()) {
				try {
					JSON.parse(line);
				} catch {
					throw new Error("Incomplete Pi history; automatic recovery blocked");
				}
			}
	}
	return reconstruct(SessionManager.open(session.treeFile), session);
}

// Tool details and the successful tool result are one Pi write. No revalidation,
// tool invocation, or snapshot mutation is needed if the later marker is absent.
function toolEvidence(
	entries: readonly SessionEntry[],
	pi: SessionManager,
	session: PreparedLlmSession,
) {
	const candidates: Evidence[] = [];
	const definition = session.resolvedWorkerProcess?.turns.get(session.selectedTurnId)?.definition;
	const outcomes =
		session.outcomeContract?.outcomes ??
		(definition?.kind === "llm" ? definition.outcomes : undefined);
	const prompt = (entry: SessionEntry) =>
		entry.type === "custom_message" &&
		entry.customType === "leitwerk" &&
		(entry.details as { kind?: string })?.kind === "turn_prompt"
			? (entry.details as { startRecordId?: string })
			: undefined;
	const hasPrompt = entries.some((e) => prompt(e)?.startRecordId === session.startRecordId);
	const ambiguous = () => {
		throw new Error("Ambiguous outcome tool completion; automatic recovery blocked");
	};
	for (const entry of entries) {
		if (entry.type !== "message" || entry.message?.role !== "toolResult") continue;
		const msg = entry.message;
		const details = msg.details as
			| {
					status?: string;
					outcome?: string;
					ok?: boolean;
					leitwerkOutcome?: Evidence & { incomplete?: boolean; toolCallId?: string };
			  }
			| undefined;
		if (msg.isError || details?.ok === false) continue;
		const evidence = details?.leitwerkOutcome;
		if (
			!evidence &&
			!(outcomes && Object.hasOwn(outcomes, msg.toolName)) &&
			!(details?.status === "ok" && details.outcome === msg.toolName)
		)
			continue;
		if (
			evidence &&
			evidence.startRecordId !== session.startRecordId &&
			evidence.result?.meta?.turnRecordId !== session.proposedTurnRecordId
		)
			continue;
		if (!entry.id || pi.getEntry(entry.id) !== entry) return ambiguous();
		const branch = pi.getBranch(entry.id);
		const start = branch.map(prompt).findLast(Boolean)?.startRecordId;
		if (!evidence) {
			if (start === session.startRecordId || (!start && !hasPrompt)) ambiguous();
			continue;
		}
		const assistant = branch.findLast(
			(e) => e.type === "message" && e.message?.role === "assistant",
		);
		if (
			evidence.startRecordId !== session.startRecordId ||
			(hasPrompt && start !== session.startRecordId) ||
			evidence.toolCallId !== msg.toolCallId ||
			evidence.incomplete ||
			details?.status !== "ok" ||
			details.outcome !== msg.toolName ||
			evidence.result?.outcome !== msg.toolName ||
			!msg.toolCallId ||
			assistant?.type !== "message" ||
			assistant.message.role !== "assistant" ||
			!Array.isArray(assistant.message.content) ||
			!assistant.message.content.some(
				(c) => c.type === "toolCall" && c.id === msg.toolCallId && c.name === msg.toolName,
			)
		)
			return ambiguous();
		let leaf = entry.id;
		// A terminal acknowledgement may have been persisted before the crash.
		for (const next of entries) {
			if (next.parentId !== leaf) continue;
			if (
				!next.id ||
				next.type !== "message" ||
				next.message?.role !== "assistant" ||
				entries.some((other) => other !== next && other.parentId === leaf)
			)
				return ambiguous();
			leaf = next.id;
		}
		candidates.push({
			...evidence,
			result: { ...evidence.result, meta: { ...evidence.result.meta, resultPiEntryId: leaf } },
		});
	}
	return candidates;
}

function reconstruct(pi: SessionManager, session: PreparedLlmSession): RecordedOutcome | undefined {
	let found: RecordedOutcome | undefined;
	const entries = pi.getEntries();
	const records = entries.flatMap((e) =>
		e.type === "custom" &&
		e.customType === marker &&
		(e.data as Evidence)?.startRecordId === session.startRecordId
			? [e.data as Evidence]
			: [],
	);
	const candidates = records.length ? records : toolEvidence(entries, pi, session);
	for (const evidence of candidates) {
		const result = evidence.result;
		const meta = result?.meta;
		if (
			found ||
			evidence.instanceId !== session.processSnapshot.id ||
			result?.kind !== "outcome" ||
			result.turnId !== session.selectedTurnId ||
			meta?.turnRecordId !== session.proposedTurnRecordId ||
			meta.turnType !== "llm" ||
			meta.pathType !== session.preparedTurnStart.pathType ||
			!meta.resultPiEntryId ||
			!pi.getEntry(meta.resultPiEntryId) ||
			(session.preparedTurnStart.forkPiEntryId &&
				session.preparedTurnStart.forkPiEntryId !== meta.forkPiEntryId) ||
			(meta.forkPiEntryId &&
				!pi.getBranch(meta.resultPiEntryId).some((e) => e.id === meta.forkPiEntryId)) ||
			typeof result.outcome !== "string" ||
			!result.params ||
			typeof result.params !== "object" ||
			!Array.isArray(result.appliedTargetedInputs)
		) {
			throw new Error("Inconsistent recorded outcome; automatic recovery blocked");
		}
		found = result;
	}
	return found;
}
