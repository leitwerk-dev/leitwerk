import { describe, expect, it, vi } from "vitest";
import type { ProcessEngine } from "../process-engine/types.js";
import { createWorkerTurnIpcRecorder } from "./worker-turn-ipc-recorder.js";

const outcome = {
	turnRecordId: "trn_1",
	turnId: "plan",
	turnType: "llm" as const,
	outcome: "plan",
	params: {},
	pathType: "primary" as const,
	resultPiEntryId: "assistant_1",
	turnResultMarkdown: "# Plan",
};

function createHarness(
	recordTurnOutcome: ProcessEngine["recordTurnOutcome"],
	readStatus?: () => "running" | "failed" | "succeeded",
) {
	let status: "running" | "failed" | "succeeded" = "running";
	const onTurnTerminalRecorded = vi.fn();
	const onTurnTerminalRejected = vi.fn();
	const onTurnTerminalRecordingFailed = vi.fn();
	const recordWorkerFailure = vi.fn(async () => {
		status = "failed";
		return { ok: true as const, data: undefined };
	});
	const recorder = createWorkerTurnIpcRecorder(
		{
			processes: {} as never,
			events: { latestByTurnRecordEventType: () => ({ data: outcome }) } as never,
			turnRecords: {
				getById: () => ({ ...outcome, instanceId: "agt_1", status: readStatus?.() ?? status }),
			} as never,
			commands: {
				recordTurnOutcome,
				recordWorkerFailure,
				matchesOutcomeParams: () => false,
			} as never,
			eventIngestor: {
				getLiveTurnRecordId: () => outcome.turnRecordId,
				clearLiveTurnState: vi.fn(),
			} as never,
		},
		{ onTurnTerminalRecorded, onTurnTerminalRejected, onTurnTerminalRecordingFailed },
	);
	return {
		recorder,
		recordWorkerFailure,
		onTurnTerminalRejected,
		onTurnTerminalRecorded,
		onTurnTerminalRecordingFailed,
	};
}

async function flushAsyncWork(): Promise<void> {
	await new Promise<void>((resolve) => setImmediate(resolve));
	await new Promise<void>((resolve) => setImmediate(resolve));
}

describe("worker turn IPC recording", () => {
	it("rejects conflicting results even when another report commits while waiting for the lock", async () => {
		let committed = false;
		const harness = createHarness(
			async () => {
				committed = true;
				return { ok: false, code: "stale_turn_record", message: "Already recorded" };
			},
			() => (committed ? "succeeded" : "running"),
		);
		harness.recorder.recordTurnOutcome("agt_1", "wkr_1", "lease_1", {
			...outcome,
			params: { changed: true },
		});
		await flushAsyncWork();
		expect(harness.onTurnTerminalRejected).toHaveBeenCalledOnce();
		expect(harness.onTurnTerminalRecorded).not.toHaveBeenCalled();
		expect(harness.recordWorkerFailure).not.toHaveBeenCalled();
		harness.recorder.recordTurnOutcome("agt_1", "wkr_1", "lease_1", outcome);
		expect(harness.onTurnTerminalRecorded).toHaveBeenCalledOnce();
	});

	it("parks and acknowledges when outcome recording is rejected", async () => {
		const harness = createHarness(async () => ({
			ok: false as const,
			code: "invalid_process_state",
			message: "invalid plan outcome",
		}));

		harness.recorder.recordTurnOutcome("agt_1", "wkr_1", "lease_1", outcome);
		await flushAsyncWork();

		expect(harness.onTurnTerminalRecordingFailed).toHaveBeenCalledWith(
			expect.objectContaining({
				instanceId: "agt_1",
				workerId: "wkr_1",
				turnRecordId: "trn_1",
				terminalType: "outcome",
				code: "invalid_process_state",
			}),
		);
		expect(harness.recordWorkerFailure).toHaveBeenCalledWith(
			"agt_1",
			expect.objectContaining({
				workerLeaseId: "lease_1",
				errorClass: "infrastructure",
				resultPiEntryId: "assistant_1",
				recoveryContext: {
					strategy: "continue",
					suggestedContinuePrompt: "continue",
					failureCode: "generic_continue",
				},
			}),
		);
		expect(harness.onTurnTerminalRecorded).toHaveBeenCalledWith("agt_1", "wkr_1", "trn_1");
	});

	it("parks and acknowledges when outcome recording throws", async () => {
		const harness = createHarness(async () => {
			throw new Error("database unavailable");
		});

		harness.recorder.recordTurnOutcome("agt_1", "wkr_1", "lease_1", outcome);
		await flushAsyncWork();

		expect(harness.onTurnTerminalRecordingFailed).toHaveBeenCalledWith(
			expect.objectContaining({
				code: "turn_terminal_recording_threw",
				message: "database unavailable",
			}),
		);
		expect(harness.recordWorkerFailure).toHaveBeenCalledOnce();
		expect(harness.onTurnTerminalRecorded).toHaveBeenCalledOnce();
	});

	it("contains recovery when storage closes during shutdown", async () => {
		let reads = 0;
		const harness = createHarness(
			async () => {
				throw new Error("database unavailable");
			},
			() => {
				reads += 1;
				if (reads > 1) throw new Error("The database connection is not open");
				return "running";
			},
		);

		harness.recorder.recordTurnOutcome("agt_1", "wkr_1", "lease_1", outcome);
		await flushAsyncWork();

		expect(harness.recordWorkerFailure).not.toHaveBeenCalled();
		expect(harness.onTurnTerminalRecordingFailed).toHaveBeenLastCalledWith(
			expect.objectContaining({
				code: "worker_failure_fallback_failed",
				message: "The database connection is not open",
			}),
		);
	});
});
