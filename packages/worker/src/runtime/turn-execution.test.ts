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
	const session: PreparedAutomaticSession = {
		resolvedWorkerProcess: process,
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
			automaticProcess(async (run) => {
				expect(run.ctx.turnResultMarkdownByProduct?.plan).toBe("Version one");
				expect(run.ctx.turnResultMarkdownByProduct?.plan).toBe("Version one");
				await run.complete({ outcome: "done", params: {} });
			}),
			[],
			{
				turnResultMarkdownByProduct: { plan: "Version one", unused: "Also supplied" },
				inspectionProducts: [product, { ...product, name: "unused" }],
			},
			(event) => emitted.push(event),
		);
		expect(result.kind).toBe("outcome");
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
			automaticProcess(async (run) => {
				const value = await run.ctx.callIntegrationTool?.("provider_echo", { value: 2 });
				await run.complete({ outcome: "done", params: { value } });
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
		expect(result).toMatchObject({ kind: "outcome", params: { value: 2 } });
	});

	it("returns an automatic turn outcome directly", async () => {
		const process = automaticProcess(async (run) => {
			await run.complete({ outcome: "done", params: { value: 1 }, markdown: "Done" });
		});
		const result = await execute({
			...process,
			state: { semanticEntryRefs: { rootEntry: { entryId: "root", turnRecordId: null } } },
		});

		expect(result).toMatchObject({
			kind: "outcome",
			turnId: "run",
			outcome: "done",
			params: { value: 1 },
			meta: {
				turnRecordId: "turn_1",
				turnType: "automatic",
				pathType: "primary",
				rootEntryId: "root",
				turnResultMarkdown: "Done",
			},
		});
	});

	it("returns a failed terminal fact when an automatic handler does not complete", async () => {
		const result = await execute(automaticProcess(async () => {}));

		expect(result).toMatchObject({
			kind: "failed",
			failure: {
				turnRecordId: "turn_1",
				turnId: "run",
				turnType: "automatic",
				pathType: "primary",
				failure: { errorClass: "protocol_error" },
			},
		});
	});

	it("rejects a second completion on the same accepted automatic turn", async () => {
		const result = await execute(
			automaticProcess(async (run) => {
				await run.complete({ outcome: "first" });
				await run.complete({ outcome: "second" });
			}),
		);
		expect(result).toMatchObject({
			kind: "failed",
			failure: {
				turnRecordId: "turn_1",
				failure: {
					errorClass: "protocol_error",
					message: expect.stringContaining("more than once"),
				},
			},
		});
	});

	it.each([true, false])("honors park with a prior completion of %s", async (complete) => {
		const result = await execute(
			automaticProcess(async (run) => {
				if (complete) await run.complete({ outcome: "done" });
				run.park("waiting");
			}),
		);

		expect(result).toEqual({
			kind: "parked",
			reason: "waiting",
			appliedTargetedInputs: [],
		});
	});
});
