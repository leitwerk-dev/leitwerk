import { createReadStream, existsSync } from "node:fs";
import { createInterface } from "node:readline";
import type { PiTreeHandle } from "../pi-adapter.js";
import type { PreparedWorkerSession } from "./bootstrap-session.js";
import type { SelectedTurnExecutionResult } from "./turn-execution.js";

export type RecordedOutcome = Extract<SelectedTurnExecutionResult, { kind: "outcome" }>;
const marker = "leitwerk.validated-outcome.v1";
interface Evidence {
	instanceId: string;
	startRecordId: string;
	result: RecordedOutcome;
}
type HistoryEntry = {
	id?: string;
	parentId?: string | null;
	type: string;
	customType?: string;
	data?: unknown;
	details?: unknown;
	message?: unknown;
};
interface History {
	recoveryEntries(): readonly HistoryEntry[];
	appendRecoveryEntry(key: string, data: unknown): void;
}
function hasHistory(pi: PiTreeHandle): pi is PiTreeHandle & History {
	return "recoveryEntries" in pi && "appendRecoveryEntry" in pi;
}

// Capture only the post-validation representation. Tool arguments can differ from
// the submitted params (for example when Markdown is extracted into the result).
export function recordOutcome(
	pi: PiTreeHandle,
	session: PreparedWorkerSession,
	result: SelectedTurnExecutionResult,
) {
	if (result.kind !== "outcome" || !hasHistory(pi)) return;
	const evidence: Evidence = {
		instanceId: session.processSnapshot.id,
		startRecordId: session.startRecordId,
		result,
	};
	pi.appendRecoveryEntry(marker, evidence);
}

export function readRecordedOutcome(
	pi: PiTreeHandle,
	session: PreparedWorkerSession,
	turnRecordId: string,
): RecordedOutcome | undefined {
	if (!hasHistory(pi)) return;
	return reconstruct(pi, session, turnRecordId);
}

// Read the durable session before activating Pi or delivering queued inputs. In
// particular, adding an input here would invalidate the recorded snapshot digest.
export async function readRetainedOutcome(session: PreparedWorkerSession) {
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
	const manager = SessionManager.open(session.treeFile);
	return reconstruct(
		{
			recoveryEntries: () => manager.getEntries(),
			getEntry: (id) => manager.getEntry(id),
			getBranch: (id) => manager.getBranch(id),
		},
		session,
		session.proposedTurnRecordId,
	);
}
// Tool details and the successful tool result are one Pi write. No revalidation,
// tool invocation, or snapshot mutation is needed if the later marker is absent.
function toolEvidence(
	entries: readonly HistoryEntry[],
	pi: { getBranch(id: string): readonly { id: string }[] },
	session: PreparedWorkerSession,
) {
	const candidates: Evidence[] = [];
	const definition = session.resolvedWorkerProcess?.turns.get(session.selectedTurnId)?.definition;
	const outcomes =
		session.outcomeContract?.outcomes ??
		(definition?.kind === "llm" ? definition.outcomes : undefined);
	const isPrompt = (entry: HistoryEntry | undefined) =>
		entry?.type === "custom_message" &&
		entry.customType === "leitwerk" &&
		(entry.details as { kind?: string })?.kind === "turn_prompt";
	const prompts = entries.filter(
		(e) =>
			isPrompt(e) &&
			(e.details as { startRecordId?: string }).startRecordId === session.startRecordId,
	);
	const byId = new Map(entries.map((e) => [e.id, e]));
	const ambiguous = () => {
		throw new Error("Ambiguous outcome tool completion; automatic recovery blocked");
	};
	for (const entry of entries) {
		if (entry.type !== "message") continue;
		const msg = entry.message as {
			role: string;
			toolName: string;
			toolCallId: string;
			isError: boolean;
			details?: {
				status?: string;
				outcome?: string;
				ok?: boolean;
				leitwerkOutcome?: Evidence & { incomplete?: boolean; toolCallId?: string };
			};
		};
		if (msg?.role !== "toolResult" || msg.isError || msg.details?.ok === false) continue;
		const evidence = msg.details?.leitwerkOutcome;
		if (
			!evidence &&
			!(outcomes && Object.hasOwn(outcomes, msg.toolName)) &&
			!(msg.details?.status === "ok" && msg.details.outcome === msg.toolName)
		)
			continue;
		if (
			evidence &&
			evidence.startRecordId !== session.startRecordId &&
			evidence.result?.meta?.turnRecordId !== session.proposedTurnRecordId
		)
			continue;
		if (!entry.id || byId.get(entry.id) !== entry) return ambiguous();
		const branch = pi.getBranch(entry.id).map((e) => byId.get(e.id));
		const prompt = branch.findLast(isPrompt);
		const start = (prompt?.details as { startRecordId?: string })?.startRecordId;
		if (!evidence) {
			if (start === session.startRecordId || (!start && prompts.length === 0)) ambiguous();
			continue;
		}
		const assistant = branch.findLast(
			(e) => (e?.message as { role?: string })?.role === "assistant",
		)?.message as { content?: { type: string; id: string; name: string }[] } | undefined;
		if (
			evidence.startRecordId !== session.startRecordId ||
			(prompts.length > 0 && start !== session.startRecordId) ||
			evidence.toolCallId !== msg.toolCallId ||
			evidence.incomplete ||
			msg.details?.status !== "ok" ||
			msg.details.outcome !== msg.toolName ||
			evidence.result?.outcome !== msg.toolName ||
			!msg.toolCallId ||
			!Array.isArray(assistant?.content) ||
			!assistant.content.some(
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
				(next.message as { role?: string })?.role !== "assistant" ||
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

function reconstruct(
	pi: Pick<History, "recoveryEntries"> & {
		getEntry(id: string): unknown;
		getBranch(id: string): readonly { id: string }[];
	},
	session: PreparedWorkerSession,
	turnRecordId: string,
): RecordedOutcome | undefined {
	let found: RecordedOutcome | undefined;
	const entries = pi.recoveryEntries();
	const records = entries.filter(
		(e) =>
			e.type === "custom" &&
			e.customType === marker &&
			(e.data as Evidence)?.startRecordId === session.startRecordId,
	);
	const candidates = records.length
		? records.map((e) => e.data as Evidence)
		: toolEvidence(entries, pi, session);
	for (const evidence of candidates) {
		const result = evidence.result;
		const meta = result?.meta;
		if (
			found ||
			session.kind !== "llm" ||
			evidence.instanceId !== session.processSnapshot.id ||
			result?.kind !== "outcome" ||
			result.turnId !== session.selectedTurnId ||
			meta?.turnRecordId !== turnRecordId ||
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
