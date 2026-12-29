import { describe, expect, it, vi } from "vitest";
import type { PiTreeHandle } from "../pi-adapter.js";
import type { PreparedWorkerSession } from "./bootstrap-session.js";
import { readRecordedOutcome, recordOutcome } from "./recorded-outcome.js";
import {
	executeSelectedTurn,
	type SelectedTurnExecutionInput,
	type SelectedTurnExecutionResult,
} from "./turn-execution.js";

function fixture() {
	const session = {
		kind: "llm",
		processSnapshot: { id: "p" },
		selectedTurnId: "review",
		startRecordId: "start",
		startAccepted: true,
		recoveryVersion: 1,
		preparedTurnStart: { pathType: "primary" },
	} as PreparedWorkerSession;
	const entries: unknown[] = [];
	const pi = {
		appendRecoveryEntry(customType: string, data: unknown) {
			entries.push({ type: "custom", customType, data });
		},
		recoveryEntries: () => structuredClone(entries),
		getEntry: (id: string) => (id === "result" ? { id } : null),
		getBranch: () => [{ id: "fork" }, { id: "result" }],
	} as unknown as PiTreeHandle;
	const result: SelectedTurnExecutionResult = {
		kind: "outcome",
		turnId: "review",
		outcome: "review_done",
		params: { findings: [] },
		meta: {
			turnType: "llm",
			turnRecordId: "turn",
			resultPiEntryId: "result",
			forkPiEntryId: "fork",
			pathType: "primary",
			turnResultMarkdown: "Reviewed",
			resultSummary: "No findings",
		},
		appliedTargetedInputs: [],
	};
	return { session, pi, result };
}

describe("replacement worker", () => {
	it("returns the validated terminal result before running a handler or requesting inference", async () => {
		const { session, pi, result } = fixture();
		recordOutcome(pi, session, result);
		const requestRecovery = vi.fn();
		const recovered = await executeSelectedTurn({
			session,
			piHandle: pi,
			turnRecordId: "turn",
			requestRecovery,
		} as unknown as SelectedTurnExecutionInput);
		expect(recovered).toEqual(result);
		expect(requestRecovery).not.toHaveBeenCalled();
	});
	it("never picks another generation or guesses between duplicate records", () => {
		const { session, pi, result } = fixture();
		recordOutcome(pi, session, result);
		expect(readRecordedOutcome(pi, { ...session, startRecordId: "other" }, "turn")).toBeUndefined();
		expect(() => readRecordedOutcome(pi, session, "wrong")).toThrow(/Inconsistent/);
		recordOutcome(pi, session, result);
		expect(() => readRecordedOutcome(pi, session, "turn")).toThrow(/Inconsistent/);
	});
});
