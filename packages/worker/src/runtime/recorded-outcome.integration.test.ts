import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createTestProcessInstance } from "@leitwerk-dev/extension-runtime/testing";
import { StubPiTreeHandle } from "@leitwerk-dev/test-support/worker-testing";
import { expect, it, vi } from "vitest";
import { SdkPiTreeHandle } from "../pi-adapter.js";
import { workerProcess } from "../test-helpers/worker-process.js";
import { persistentToolDetails } from "../turn-outcome-tool-session.js";
import type { PreparedWorkerSession } from "./bootstrap-session.js";
import { readRecordedOutcome, readRetainedOutcome, recordOutcome } from "./recorded-outcome.js";
import { executeSelectedTurn } from "./turn-execution.js";
import { snapshotDigest } from "./turn-recovery.js";

it("reopens the tool write before the separate outcome marker, without revalidating or inferring twice", async ({
	onTestFinished,
}) => {
	const root = await mkdtemp(path.join(tmpdir(), "pi-crash-"));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const treeFile = path.join(root, "primary.jsonl");
	const validateOutcome = vi.fn(async () => []);
	const session: PreparedWorkerSession = {
		kind: "llm",
		startAccepted: false,
		recoveryVersion: 1,
		selectedTurnId: "review",
		startRecordId: "start",
		proposedTurnRecordId: "attempt",
		processSnapshot: createTestProcessInstance({ id: "proc", selectedTurnId: "review" }),
		resolvedWorkerProcess: workerProcess("review", {
			kind: "llm",
			description: "Review",
			branchType: "primary",
			context: "fresh",
			availableTools: [],
			prompt: () => "Review",
			validateOutcome,
			outcomes: {
				done: { description: "Finish", parameters: { count: { type: "number" } }, complete: true },
			},
			turnResultMarkdown: {
				mode: "outcome_tool_argument",
				parameterName: "markdown",
				required: true,
			},
		}),
		treeFile,
		workspaceRoot: root,
		piAvailable: true,
		projectSnapshots: [],
		integrationTools: [],
		preparedTurnStart: {
			pathType: "primary",
			contextMode: "fresh",
			startTarget: { kind: "root" },
			forkPiEntryId: null,
		},
		settings: {
			heartbeatIntervalMs: 30000,
			turnMaxDurationMs: 30000,
			turnInactivityTimeoutMs: 10000,
			turnAbortGracePeriodMs: 1000,
		},
	};
	let details: unknown;
	const infer = vi.fn(() => ({
		calls: [
			{ toolName: "done", args: { count: 2, markdown: "Reviewed", resultSummary: "Two findings" } },
		],
		afterToolResult(_call: unknown, result: unknown) {
			details = persistentToolDetails(result);
			return undefined;
		},
	}));
	const piHandle = new StubPiTreeHandle({
		treeFile,
		sessionId: "fixture",
		isResumed: false,
		recordSessionTrace: true,
		toolCallScriptResolver: infer,
	});
	const input = {
		session,
		piHandle,
		turnRecordId: "attempt",
		targetedInputs: [],
		scheduler: {
			setTimeout,
			clearTimeout,
			setInterval,
			clearInterval,
			now: () => new Date(),
			sleep: async () => {},
		},
		resultImageTools: { create: () => null },
		signal: new AbortController().signal,
		emit: () => {},
	};
	const live = await executeSelectedTurn(input);
	expect(live).toMatchObject({
		kind: "outcome",
		params: { count: 2 },
		meta: { turnResultMarkdown: "Reviewed", resultSummary: "Two findings" },
	});
	const entries = piHandle
		.getBranch()
		.map((entry) =>
			entry.type === "message" && entry.message?.role === "toolResult"
				? { ...entry, message: { ...entry.message, details } }
				: entry,
		);
	const save = async (data: unknown[]) =>
		writeFile(
			treeFile,
			`${[
				{
					type: "session",
					version: 3,
					id: "fixture",
					cwd: root,
					timestamp: new Date().toISOString(),
				},
				...data,
			]
				.map((e) => JSON.stringify(e))
				.join("\n")}\n`,
		);
	await save(entries);
	const replacement = { ...session, startAccepted: true };
	const recordedOutcome = await readRetainedOutcome(replacement);
	const requestRecovery = vi.fn();
	expect(
		await executeSelectedTurn({
			...input,
			piHandle: null,
			requestRecovery,
			session: { ...replacement, recordedOutcome },
		}),
	).toEqual(live);
	expect(infer).toHaveBeenCalledOnce();
	expect(validateOutcome).toHaveBeenCalledOnce();
	expect(requestRecovery).not.toHaveBeenCalled();
	const tool = entries.find((e) => e.type === "message" && e.message?.role === "toolResult");
	if (tool?.type !== "message") throw new Error("missing result");
	await save(entries.slice(0, entries.indexOf(tool) + 1));
	expect((await readRetainedOutcome(replacement))?.meta.resultPiEntryId).toBe(tool.id);
	await save([...entries, { ...entries.at(-1), id: "other-ack", parentId: tool.id }]);
	await expect(readRetainedOutcome(replacement)).rejects.toThrow(/Ambiguous/);
	await save([...entries, { ...tool, id: "conflict" }]);
	await expect(readRetainedOutcome(replacement)).rejects.toThrow(/Inconsistent|Ambiguous/);
	await save([
		...entries.slice(0, entries.indexOf(tool)),
		{ ...tool, message: { ...tool.message, details: { status: "ok", outcome: "done" } } },
	]);
	await expect(readRetainedOutcome(replacement)).rejects.toThrow(/Ambiguous/);
	await save([
		...entries.slice(0, entries.indexOf(tool)),
		{ ...tool, message: { ...tool.message, details: { ok: false, status: "invalid" } } },
	]);
	expect(await readRetainedOutcome(replacement)).toBeUndefined();
	await appendFile(treeFile, '{"type":');
	await expect(readRetainedOutcome(replacement)).rejects.toThrow(/Incomplete/);
});

it("recovers validated parameters and presentation from reopened Pi JSONL without changing the snapshot", async ({
	onTestFinished,
}) => {
	const root = await mkdtemp(path.join(tmpdir(), "turn-recovery-"));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const original = SessionManager.create(root, root);
	const fork = original.appendMessage({
		role: "user",
		content: "Review this change",
		timestamp: Date.now(),
	});
	const result = original.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: "Finished" }],
		provider: "test",
		api: "openai-completions",
		model: "fixture",
		stopReason: "stop",
		timestamp: Date.now(),
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	});
	const file = original.getSessionFile();
	if (!file) throw new Error("no session");
	function handle(manager: SessionManager): SdkPiTreeHandle {
		const adapter = Object.create(SdkPiTreeHandle.prototype) as SdkPiTreeHandle;
		Object.defineProperty(adapter, "session", { value: { sessionManager: manager } });
		return adapter;
	}
	const session = {
		kind: "llm",
		processSnapshot: { id: "p" },
		selectedTurnId: "review",
		startRecordId: "s",
		preparedTurnStart: { pathType: "primary" },
	} as PreparedWorkerSession;
	recordOutcome(handle(original), session, {
		kind: "outcome",
		turnId: "review",
		outcome: "done",
		params: { findings: [] },
		meta: {
			turnRecordId: "t",
			turnType: "llm",
			pathType: "primary",
			forkPiEntryId: fork,
			resultPiEntryId: result,
			turnResultMarkdown: "Finished",
		},
		appliedTargetedInputs: [],
	});
	expect(original.getLeafId()).toBe(result);
	const digest = await snapshotDigest(file);
	const replacement = SessionManager.open(file, root, root);
	expect(readRecordedOutcome(handle(replacement), session, "t")).toMatchObject({
		outcome: "done",
		params: { findings: [] },
		meta: { turnResultMarkdown: "Finished", resultPiEntryId: result },
	});
	expect(
		await readRetainedOutcome({ ...session, treeFile: file, proposedTurnRecordId: "t" }),
	).toMatchObject({ outcome: "done", params: { findings: [] } });
	expect(await snapshotDigest(file)).toBe(digest);
});
