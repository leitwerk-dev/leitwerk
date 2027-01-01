import { appendFile, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createTestProcessInstance } from "@leitwerk-dev/extension-runtime/testing";
import { FakeLlmProvider } from "@leitwerk-dev/test-support";
import { expect, it, vi } from "vitest";
import { createPiProviderFixture } from "../test-helpers/pi-provider.js";
import { workerProcess } from "../test-helpers/worker-process.js";
import { nodeWorkerRuntimeScheduler } from "./adapters.js";
import type { PreparedWorkerSession } from "./bootstrap-session.js";
import { readRetainedOutcome, recordOutcome } from "./recorded-outcome.js";
import { executeSelectedTurn } from "./turn-execution.js";

type ReviewBranch = "primary" | "root_branch";

async function completeReview(
	mode: "assistant_output" | "outcome_tool_argument",
	branchType: ReviewBranch = "primary",
) {
	const llm = new FakeLlmProvider();
	llm.onPrompt(() => ({
		content: "",
		toolCalls: [
			{
				name: "done",
				arguments:
					mode === "assistant_output"
						? { count: 2 }
						: { count: 2, markdown: "Reviewed", resultSummary: "Two findings" },
			},
		],
	}));
	llm.onPrompt(() => ({ content: "Reviewed" }));
	const piHandle = await createPiProviderFixture((_request, body) => llm.respond(body));
	const { treeFile } = piHandle;
	const validateOutcome = vi.fn(async () => []);
	const session: PreparedWorkerSession = {
		kind: "llm",
		startAccepted: false,
		selectedTurnId: "review",
		startRecordId: "start",
		proposedTurnRecordId: "attempt",
		processSnapshot: createTestProcessInstance({ id: "proc", selectedTurnId: "review" }),
		resolvedWorkerProcess: workerProcess("review", {
			kind: "llm",
			description: "Review",
			branchType,
			context: "fresh",
			availableTools: [],
			prompt: () => "Review",
			validateOutcome,
			outcomes: {
				done: { description: "Finish", parameters: { count: { type: "number" } }, complete: true },
			},
			turnResultMarkdown:
				mode === "assistant_output"
					? { mode, required: true }
					: { mode, parameterName: "markdown", required: true },
		}),
		treeFile,
		workspaceRoot: path.dirname(treeFile),
		piAvailable: true,
		projectSnapshots: [],
		integrationTools: [],
		preparedTurnStart: {
			pathType: branchType,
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

	const input = {
		session,
		piHandle,
		turnRecordId: "attempt",
		targetedInputs: [],
		scheduler: nodeWorkerRuntimeScheduler,
		resultImageTools: { create: () => null },
		signal: new AbortController().signal,
		emit: () => {},
	};
	const live = await executeSelectedTurn(input);
	expect(live).toMatchObject({
		kind: "outcome",
		params: { count: 2 },
		meta: { turnResultMarkdown: "Reviewed" },
	});
	if (live.kind !== "outcome") throw new Error("Missing outcome");
	return { input, live, replacement: { ...session, startAccepted: true }, llm, validateOutcome };
}

it("reopens the completed Pi session without moving the leaf or changing the snapshot", async () => {
	const { input, live, replacement } = await completeReview("assistant_output");
	const before = await readFile(replacement.treeFile);
	expect(input.piHandle.getLeafId()).toBe(live.meta.resultPiEntryId);
	const recordedOutcome = await readRetainedOutcome(replacement);
	expect(recordedOutcome).toEqual(live);
	const requestRecovery = vi.fn();
	expect(
		await executeSelectedTurn({
			...input,
			session: { ...replacement, recordedOutcome },
			piHandle: null,
			requestRecovery,
		}),
	).toEqual(live);
	expect(requestRecovery).not.toHaveBeenCalled();
	expect(await readFile(replacement.treeFile)).toEqual(before);
});

it("ignores other starts and rejects mismatched or duplicate outcome markers", async () => {
	const { input, live, replacement } = await completeReview("assistant_output");
	await expect(
		readRetainedOutcome({ ...replacement, startRecordId: "other", proposedTurnRecordId: "other" }),
	).resolves.toBeUndefined();
	await expect(
		readRetainedOutcome({ ...replacement, proposedTurnRecordId: "wrong" }),
	).rejects.toThrow(/Inconsistent/);
	recordOutcome(input.piHandle, replacement, live);
	await expect(readRetainedOutcome(replacement)).rejects.toThrow(/Inconsistent/);
});

async function interruptBeforeMarker(branchType: ReviewBranch = "primary") {
	const review = await completeReview("outcome_tool_argument", branchType);
	const { live, replacement } = review;
	const { treeFile } = replacement;
	const history = SessionManager.open(treeFile);
	const all = history.getEntries();
	const resultIndex = all.findIndex((entry) => entry.id === live.meta.resultPiEntryId);
	expect(resultIndex).toBeGreaterThan(0);
	const entries = all.slice(0, resultIndex + 1);
	const save = (data: unknown[]) =>
		writeFile(
			treeFile,
			`${[history.getHeader(), ...data].map((e) => JSON.stringify(e)).join("\n")}\n`,
		);
	const tool = entries.find((e) => e.type === "message" && e.message.role === "toolResult");
	if (tool?.type !== "message") throw new Error("Missing tool result");
	await save(entries);
	return { ...review, entries, save, tool };
}

it.each([
	"primary",
	"root_branch",
] as const)("recovers the %s tool write before the final marker without repeating validation or inference", async (branchType) => {
	const { input, live, replacement, llm, validateOutcome, entries, save, tool } =
		await interruptBeforeMarker(branchType);
	expect(live.meta.resultSummary).toBe("Two findings");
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
	expect(llm.calls).toHaveLength(2);
	expect(validateOutcome).toHaveBeenCalledOnce();
	expect(requestRecovery).not.toHaveBeenCalled();

	await save(entries.slice(0, entries.indexOf(tool) + 1));
	expect(await readRetainedOutcome(replacement)).toEqual({
		...live,
		meta: { ...live.meta, resultPiEntryId: tool.id },
	});
});

it("blocks conflicting or incomplete evidence and ignores rejected tool calls", async () => {
	const { replacement, entries, save, tool } = await interruptBeforeMarker();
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
	await appendFile(replacement.treeFile, '{"type":');
	await expect(readRetainedOutcome(replacement)).rejects.toThrow(/Incomplete/);
});
