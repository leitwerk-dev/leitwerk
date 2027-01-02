import type { ResolvedWorkerProcess } from "@leitwerk-dev/extension-runtime";
import { createTestProcessInstance } from "@leitwerk-dev/extension-runtime/testing";
import { describe, expect, it } from "vitest";
import type { WorkerOperationEmission, WorkerOperationEmitter } from "../diagnostics.js";
import { automaticProcess } from "../test-helpers/worker-process.js";
import type { PreparedAutomaticSession } from "./bootstrap-session.js";
import { executeSelectedTurn } from "./turn-execution.js";

const scheduler = {
	setTimeout,
	clearTimeout,
	setInterval,
	clearInterval,
	sleep: (delayMs: number) => new Promise<void>((resolve) => setTimeout(resolve, delayMs)),
	now: () => new Date(),
};

function execute(
	process: ResolvedWorkerProcess,
	integrationTools: Parameters<typeof executeSelectedTurn>[0]["integrationTools"] = [],
	sessionOverrides: Partial<PreparedAutomaticSession> = {},
	emit: WorkerOperationEmitter = () => {},
) {
	const definition = process.turns.get("run")?.definition;
	if (definition?.kind !== "automatic") throw new Error("Missing test turn");
	const session: PreparedAutomaticSession = {
		definition,
		params: process.params,
		state: process.state,
		runtime: process.runtime,
		processSnapshot: createTestProcessInstance({
			id: "proc_1",
			processId: "test_process",
			selectedTurnId: "run",
			currentExecution: { kind: "worker_start", id: "start_1" },
			paramsJson: "{}",
			stateJson: "{}",
		}),
		projectSnapshots: [],
		kind: "automatic",
		selectedTurnId: "run",
		startRecordId: "start_1",
		proposedTurnRecordId: "turn_1",
		startAccepted: true,
		treeFile: "/tmp/tree.jsonl",
		workspaceRoot: "/tmp/workspace",
		piAvailable: false,
		settings: {
			heartbeatIntervalMs: 30_000,
			turnMaxDurationMs: 30_000,
			turnInactivityTimeoutMs: 10_000,
			turnAbortGracePeriodMs: 1_000,
		},
		integrationTools: [],
	};
	return executeSelectedTurn({
		session: { ...session, ...sessionOverrides },
		piHandle: null,
		turnRecordId: "turn_1",
		targetedInputs: [],
		scheduler,
		resultImageTools: { create: () => null },
		integrationTools,
		signal: new AbortController().signal,
		emit,
	});
}

describe("executeSelectedTurn", () => {
	it("distinguishes supplied product versions from products actually read", async () => {
		const emitted: WorkerOperationEmission[] = [];
		const product = {
			name: "plan",
			producerTurnRecordId: "producer-v1",
			entryId: "entry-v1",
			content: { state: "recorded" as const, value: "Version one" },
		};
		const result = await execute(
			automaticProcess(async (ctx) => {
				expect(ctx.turnResultMarkdownByProduct?.plan).toBe("Version one");
				expect(ctx.turnResultMarkdownByProduct?.plan).toBe("Version one");
				return { outcome: "done", params: {} };
			}),
			[],
			{
				turnResultMarkdownByProduct: { plan: "Version one", unused: "Also supplied" },
				inspectionProducts: [product, { ...product, name: "unused" }],
			},
			(event) => emitted.push(event),
		);
		expect(result.terminal.type).toBe("worker.turn_outcome");
		const observations = emitted.flatMap((event) =>
			event.kind === "inspection" ? [event.capture] : [],
		);
		expect(observations.map((item) => item.fact)).toEqual([
			{
				kind: "supplied_context",
				origin: null,
				products: [product, { ...product, name: "unused" }],
			},
			{ kind: "product_consumed", supplyId: observations[0].id, name: "plan" },
		]);
	});
	it("allows automatic turns to invoke authorized integration tools", async () => {
		const calls: Array<{ args: Record<string, unknown>; toolCallId: string | undefined }> = [];
		const result = await execute(
			automaticProcess(async (ctx) => {
				const value = await ctx.callIntegrationTool?.("provider_echo", { value: 2 });
				return { outcome: "done", params: { value } };
			}),
			[
				{
					name: "provider_echo",
					description: "Echo",
					parameters: {},
					async execute(args, context) {
						calls.push({ args, toolCallId: context?.toolCallId });
						return 2;
					},
				},
			],
		);

		expect(calls).toEqual([{ args: { value: 2 }, toolCallId: "turn_1:1:provider_echo" }]);
		expect(result.terminal).toMatchObject({
			type: "worker.turn_outcome",
			payload: { params: { value: 2 } },
		});
	});

	it("returns an automatic turn outcome directly", async () => {
		const process = automaticProcess(async () => {
			return { outcome: "done", params: { value: 1 }, markdown: "Done" };
		});
		const result = await execute({
			...process,
			state: { semanticEntryRefs: { rootEntry: { entryId: "root", turnRecordId: null } } },
		});

		expect(result.terminal).toMatchObject({
			type: "worker.turn_outcome",
			payload: {
				turnId: "run",
				outcome: "done",
				params: { value: 1 },
				turnRecordId: "turn_1",
				turnType: "automatic",
				pathType: "primary",
				rootEntryId: "root",
				turnResultMarkdown: "Done",
			},
		});
	});

	it("returns a correlated protocol failure when an untyped automatic handler omits its result", async () => {
		const result = await execute(automaticProcess(() => undefined as never));
		expect(result.terminal).toMatchObject({
			type: "worker.turn_failed",
			payload: {
				turnRecordId: "turn_1",
				turnId: "run",
				turnType: "automatic",
				pathType: "primary",
				errorClass: "protocol_error",
			},
		});
	});

	it("fails an automatic turn and its active progress step on an unauthorized tool", async () => {
		const emitted: WorkerOperationEmission[] = [];
		const result = await execute(
			automaticProcess(async (ctx) => {
				ctx.reportProgress?.({
					title: "Check",
					steps: [{ id: "poll", label: "Poll", status: "in_progress" }],
				});
				await ctx.callIntegrationTool?.("undeclared", {});
				return { outcome: "done" };
			}),
			[],
			{},
			(event) => emitted.push(event),
		);
		const message = "Integration tool 'undeclared' is not authorized for turn 'run'";
		expect(result.terminal).toMatchObject({
			type: "worker.turn_failed",
			payload: {
				turnRecordId: "turn_1",
				turnId: "run",
				errorClass: "infrastructure",
				errorSummary: message,
			},
		});
		expect(emitted.at(-1)).toMatchObject({
			kind: "progress",
			turnRecordId: "turn_1",
			report: { steps: [{ status: "failed", detail: message }] },
		});
	});
});
