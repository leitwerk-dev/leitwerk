import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type AutomaticTurnDefinition, createEventBus, llmTurn } from "@leitwerk-dev/process-sdk";
import { StubPiTreeHandleFactory } from "@leitwerk-dev/test-support/worker-testing";
import type { InputDelivery, WorkerStartPayload } from "@leitwerk-dev/worker-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PiBranchDriftError } from "../pi-branch-guard.js";
import { automaticProcess, workerProcess } from "../test-helpers/worker-process.js";
import { FakeGitOps } from "../workspace/fake-git-ops.test-helper.js";
import {
	createManualWorkerRuntimeScheduler,
	createWorkerRuntimeHarness as createRuntimeHarness,
	type WorkerRuntimeHarness,
	type WorkerRuntimeHarnessOptions,
} from "./worker-runtime-harness.test-helper.js";
import { createTestLlmWorkerStartPayload } from "./worker-start-payload.test-helper.js";

const INSTANCE_ID = "proc_test";

const harnesses: WorkerRuntimeHarness[] = [];
const tempRoots: string[] = [];
const releaseGates: Array<() => void> = [];

function createWorkerRuntimeHarness(options: WorkerRuntimeHarnessOptions): WorkerRuntimeHarness {
	const harness = createRuntimeHarness(options);
	harnesses.push(harness);
	return harness;
}

function createTempRoot(prefix: string): string {
	const root = mkdtempSync(path.join(tmpdir(), prefix));
	tempRoots.push(root);
	return root;
}

afterEach(async () => {
	for (const release of releaseGates.splice(0)) release();
	try {
		const cleanup = await Promise.allSettled(
			harnesses.splice(0).map(async (harness) => {
				const stop = harness.stop("test_teardown");
				// A failed assertion may leave a mandatory snapshot retry asleep on the manual clock.
				await exhaustSnapshotRetries(harness);
				await stop;
			}),
		);
		const failure = cleanup.find((result) => result.status === "rejected");
		if (failure?.status === "rejected") throw failure.reason;
	} finally {
		for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
		vi.restoreAllMocks();
	}
});

function llmProcess(restorePrimaryLeafAfterTurn = false, context: "fresh" | "full" = "fresh") {
	return workerProcess(
		"run",
		llmTurn({
			description: "Harness LLM turn",
			restorePrimaryLeafAfterTurn,
			availableTools: [],
			branchType: "primary",
			context,
			prompt: async () => "Run the harness turn",
			turnEnd: { outcome: "done", params: {}, complete: true },
		}),
	);
}

function input(sequence: number, bodyMarkdown = `input ${sequence}`): InputDelivery {
	return {
		inputId: `inp_${sequence}`,
		sequence,
		source: "operator",
		kind: "message",
		target: null,
		receivedAt: "2025-01-01T00:00:00.000Z",
		bodyMarkdown,
	};
}

function targetedInput(
	sequence: number,
	bodyMarkdown = `targeted input ${sequence}`,
): InputDelivery {
	return {
		...input(sequence, bodyMarkdown),
		target: { semanticRef: "currentPrimaryPathLeaf" },
	};
}

function automaticStart(
	options: {
		state?: "starting" | "accepted";
		pendingInputs?: InputDelivery[];
		startRecordId?: string;
		turnRecordId?: string;
	} = {},
): WorkerStartPayload {
	const startRecordId = options.startRecordId ?? "start_1";
	const turnRecordId = options.turnRecordId ?? "trn_1";
	return {
		processSnapshot: {
			id: INSTANCE_ID,
			processId: "test_process",
			selectedTurnId: "run",
			lifecycleStatus: "active",
			paramsJson: "{}",
			stateJson: "{}",
		},
		projectSnapshots: [],
		workerLeaseId: "lease_1",
		turnStart: {
			id: startRecordId,
			instanceId: INSTANCE_ID,
			turnId: "run",
			turnType: "automatic",
			proposedTurnRecordId: turnRecordId,
			startKind: "selected_turn",
			recoveryTurnRecordId: null,
			continuation: null,
			state:
				options.state === "accepted"
					? {
							kind: "accepted",
							turnRecordId,
							start: { kind: "automatic" },
							acceptedWorkerLeaseId: "lease_1",
						}
					: { kind: "starting", start: { kind: "automatic" } },
			createdAt: "2025-01-01T00:00:00.000Z",
			updatedAt: "2025-01-01T00:00:00.000Z",
		},
		pendingInputs: options.pendingInputs ?? [],
		bootstrap: { kind: "automatic" },
		treePaths: {
			primaryTreeFile: "/tmp/harness-tree.jsonl",
			workspaceRoot: "/tmp",
			piResourceBundlesDir: "/tmp/pi-resource-bundles",
		},
		resume: false,
	};
}

function llmStart(root: string): WorkerStartPayload {
	return createTestLlmWorkerStartPayload({
		root,
		processSnapshot: automaticStart().processSnapshot,
	});
}

function createLlmHarness(
	tempPrefix: string,
	overrides: Partial<WorkerRuntimeHarnessOptions["adapters"]> = {},
) {
	const adapters: WorkerRuntimeHarnessOptions["adapters"] = {
		piFactory: new StubPiTreeHandleFactory(),
		gitOps: new FakeGitOps(new Map()),
		resolveWorkerProcess: () => llmProcess(),
		...overrides,
	};
	const root = createTempRoot(tempPrefix);
	const workspaceRoot = path.join(root, "workspace");
	const primaryTreeFile = path.join(root, "tree", "primary.jsonl");
	mkdirSync(workspaceRoot, { recursive: true });
	const startPayload = llmStart(root);
	const harness = createWorkerRuntimeHarness({ adapters, startPayload });
	return { harness, root, workspaceRoot, primaryTreeFile, startPayload };
}

async function seededLlmHarness() {
	const piFactory = new StubPiTreeHandleFactory();
	const { harness, startPayload, primaryTreeFile, workspaceRoot } = createLlmHarness(
		"worker-runtime-recovery-",
		{
			piFactory,
			resolveWorkerProcess: () => llmProcess(false, "full"),
		},
	);
	await piFactory.createPrimaryTreeHandle({
		treeFile: primaryTreeFile,
		workspaceRoot,
		instanceId: INSTANCE_ID,
		resume: false,
	});
	const seed = piFactory.sessions[0];
	const fork = await seed.appendUserMessage("Original fork");
	const leaf = await seed.appendUserMessage("Later result");
	startPayload.resume = true;
	startPayload.resumeLeafEntryId = leaf;
	startPayload.processSnapshot.currentExecution = {
		kind: "worker_start",
		id: startPayload.turnStart.id,
	};
	startPayload.processSnapshot.metadata = {
		retryForkPiEntryId: fork,
		continueFromPiEntryId: fork,
		continuePrompt: "Stale prompt",
	};
	return { harness, startPayload, seed, fork, leaf, piFactory };
}

function deferred(): { promise: Promise<void>; resolve(): void } {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	releaseGates.push(resolve);
	return { promise, resolve };
}

function createAutomaticHarness(
	handler: AutomaticTurnDefinition["run"] = async () => {
		return { outcome: "done", params: {} };
	},
	options: Pick<WorkerRuntimeHarnessOptions, "autoAcknowledgeTerminals"> = {},
): WorkerRuntimeHarness {
	const process = automaticProcess(handler);
	return createWorkerRuntimeHarness({
		...options,
		adapters: {
			piFactory: new StubPiTreeHandleFactory(),
			gitOps: new FakeGitOps(new Map()),
			resolveWorkerProcess: () => process,
		},
	});
}

async function startHarness(harness: WorkerRuntimeHarness): Promise<void> {
	await harness.start(automaticStart());
}

function types(harness: WorkerRuntimeHarness): string[] {
	return harness.outgoing.map((message) => message.type);
}

async function exhaustSnapshotRetries(harness: WorkerRuntimeHarness): Promise<void> {
	for (let retry = 0; retry < 3; retry++) {
		await harness.scheduler.advanceBy(10_000);
		await harness.flush();
	}
}

describe("worker runtime harness", () => {
	it("observes transport-ready startup through outgoing messages", async () => {
		const harness = createAutomaticHarness();
		await harness.connect();
		expect(types(harness)).toEqual(["worker.hello", "worker.bootstrap_progress"]);
		expect(harness.outgoing[0]?.sentAt).toBe("2025-01-01T00:00:00.000Z");
		expect(harness.transportStartCount).toBe(1);
	});

	it("advances timeouts and sleeps deterministically", async () => {
		const scheduler = createManualWorkerRuntimeScheduler();
		let timedOut = false;
		const timeout = scheduler.setTimeout(() => {
			timedOut = true;
		}, 200);
		scheduler.clearTimeout(timeout);
		let slept = false;
		void scheduler.sleep(250).then(() => {
			slept = true;
		});
		await scheduler.advanceBy(300);
		expect(timedOut).toBe(false);
		expect(slept).toBe(true);
	});

	const start = automaticStart();
	it.each([
		["blank start id", automaticStart({ startRecordId: " " })],
		["blank reserved record", automaticStart({ turnRecordId: " " })],
		[
			"missing selected turn",
			{ ...start, processSnapshot: { ...start.processSnapshot, selectedTurnId: null } },
		],
		["different selected turn", { ...start, turnStart: { ...start.turnStart, turnId: "another" } }],
		["different instance", { ...start, turnStart: { ...start.turnStart, instanceId: "another" } }],
		[
			"different reservation",
			{
				...start,
				processSnapshot: {
					...start.processSnapshot,
					currentExecution: { kind: "worker_start", id: "another" },
				},
			},
		],
		[
			"different accepted record",
			{
				...start,
				turnStart: {
					...start.turnStart,
					state: automaticStart({ state: "accepted", turnRecordId: "other" }).turnStart.state,
				},
			},
		],
	] as const)("rejects a worker start with a %s before announcing readiness", async (_reason, payload) => {
		const handler = vi.fn();
		const harness = createAutomaticHarness(handler);
		await harness.start(payload);
		expect(types(harness)).toContain("worker.failed");
		expect(types(harness)).not.toContain("worker.ready");
		expect(handler).not.toHaveBeenCalled();
	});

	it("does not execute an automatic turn before start acceptance", async () => {
		const handler = vi.fn(() => ({ outcome: "done" }));
		const harness = createAutomaticHarness(handler);
		await startHarness(harness);
		expect(handler).not.toHaveBeenCalled();
		expect(types(harness)).toContain("worker.turn_started");
		expect(types(harness)).not.toContain("worker.turn_outcome");
	});

	it("executes an accepted start exactly once when acceptance is replayed", async () => {
		const handler = vi.fn(() => ({ outcome: "done" }));
		const harness = createAutomaticHarness(handler);
		await startHarness(harness);
		const accepted = { startRecordId: "start_1", turnRecordId: "trn_1" };
		harness.deliver("worker.turn_start_accepted", accepted);
		harness.deliver("worker.turn_start_accepted", accepted);
		await harness.flush();
		expect(handler).toHaveBeenCalledOnce();
		expect(
			harness.outgoing.filter((message) => message.type === "worker.turn_outcome"),
		).toMatchObject([{ payload: { turnRecordId: accepted.turnRecordId } }]);
	});

	it("runs a start that was already accepted without requesting acceptance again", async () => {
		const handler = vi.fn(() => ({ outcome: "done" }));
		const harness = createAutomaticHarness(handler);
		await harness.start(automaticStart({ state: "accepted" }));
		expect(handler).toHaveBeenCalledOnce();
		expect(types(harness)).not.toContain("worker.turn_started");

		await harness.stop("accepted_start_complete");
		expect(types(harness).filter((type) => type.startsWith("worker.cleanup_"))).toEqual([
			"worker.cleanup_started",
			"worker.cleanup_completed",
		]);
		expect(harness.transportStopCount).toBe(1);
	});

	it("consumes bootstrap inputs in FIFO sequence before the accepted turn", async () => {
		const handler = vi.fn(() => ({ outcome: "done" }));
		const harness = createAutomaticHarness(handler);
		await harness.start(automaticStart({ state: "accepted", pendingInputs: [input(1), input(2)] }));
		const consumed = harness.outgoing.filter((message) => message.type === "worker.input_consumed");
		expect(consumed.map((message) => message.payload.sequence)).toEqual([1, 2]);
		expect(types(harness).indexOf("worker.input_consumed")).toBeLessThan(
			types(harness).indexOf("worker.turn_outcome"),
		);
	});

	it("serializes live input batches and preserves FIFO ordering", async () => {
		const harness = createAutomaticHarness();
		await startHarness(harness);
		for (const delivery of [input(1), input(2), input(3)]) {
			harness.deliver("input.batch", {
				inputs: [delivery],
			});
		}
		await harness.flush();
		const consumed = harness.outgoing.filter((message) => message.type === "worker.input_consumed");
		expect(consumed.map((message) => message.payload.sequence)).toEqual([1, 2, 3]);
	});

	it("applies a targeted FIFO input through the runtime interface", async () => {
		const root = createTempRoot("worker-runtime-targeted-fifo-");
		mkdirSync(path.join(root, "workspace"), { recursive: true });
		const piFactory = new StubPiTreeHandleFactory();
		const adapters = {
			piFactory,
			gitOps: new FakeGitOps(new Map()),
			resolveWorkerProcess: () => llmProcess(),
		};
		const seed = createWorkerRuntimeHarness({ adapters });
		await seed.startLlmTo("worker.turn_outcome", llmStart(root));
		await seed.stop("seed_complete");

		const harness = createWorkerRuntimeHarness({ adapters });
		const start = llmStart(root);
		start.resume = true;
		start.workerLeaseId = "lease_2";
		start.turnStart = {
			...start.turnStart,
			id: "start_2",
			proposedTurnRecordId: "trn_2",
		};
		start.pendingInputs = [{ ...input(1), kind: "system_event" }, targetedInput(2), input(3)];
		await harness.startLlmTo("worker.turn_outcome", start);
		await harness.flush();
		const consumed = harness.outgoing
			.filter((message) => message.type === "worker.input_consumed")
			.map((message) => [message.payload.sequence, message.payload.deliveryMode]);
		expect(consumed).toEqual([
			[1, "steer"],
			[2, "append_message"],
			[3, "prompt"],
		]);
	});

	it("ignores abort and input messages before worker.start", async () => {
		const harness = createAutomaticHarness();
		await harness.connect();
		harness.deliver("worker.abort_turn", { reason: "stale" });
		harness.deliver("input.batch", {
			inputs: [input(1)],
		});
		await harness.flush();
		expect(types(harness)).toEqual(["worker.hello", "worker.bootstrap_progress"]);
	});

	it.each([
		{ startRecordId: "stale" },
		{ turnRecordId: "other" },
	])("ignores mismatched acceptance %j and runs once when both ids match", async (stale) => {
		const handler = vi.fn(async () => {
			return { outcome: "done" };
		});
		const harness = createAutomaticHarness(handler);
		await startHarness(harness);
		await harness.acceptStart(stale);
		expect(handler).not.toHaveBeenCalled();
		expect(types(harness)).not.toContain("worker.lifecycle_parked");

		await harness.acceptStart();
		expect(handler).toHaveBeenCalledOnce();
		expect(
			harness.outgoing.filter((message) => message.type === "worker.turn_outcome"),
		).toMatchObject([{ payload: { turnRecordId: "trn_1" } }]);
	});

	it("re-announces identity and input position on reconnect", async () => {
		const harness = createAutomaticHarness();
		await startHarness(harness);
		harness.reconnect();
		expect(types(harness).slice(-3)).toEqual([
			"worker.hello",
			"worker.bootstrap_progress",
			"worker.heartbeat",
		]);
		const heartbeat = harness.outgoing.at(-1);
		expect(heartbeat?.type === "worker.heartbeat" && heartbeat.payload.lastSequenceConsumed).toBe(
			0,
		);
	});

	it("reports cleanup in order and exits after a graceful stop", async () => {
		const harness = createAutomaticHarness();
		await startHarness(harness);
		harness.deliver("worker.stop", {
			reason: "operator_stop",
		});
		await harness.flush();
		const cleanupTypes = types(harness).filter((type) => type.startsWith("worker.cleanup_"));
		expect(cleanupTypes).toEqual(["worker.cleanup_started", "worker.cleanup_completed"]);
		expect(harness.transportStopCount).toBe(1);
		expect(harness.exitCodes).toEqual([0]);
	});

	it("retries a pending outcome during shutdown until the matching acknowledgement", async () => {
		const handler = vi.fn<AutomaticTurnDefinition["run"]>(() => ({ outcome: "done" }));
		const harness = createAutomaticHarness(handler, { autoAcknowledgeTerminals: false });
		await harness.start(automaticStart({ state: "accepted" }));
		const first = await harness.waitForMessage("worker.turn_outcome");
		harness.deliver("worker.stop", { reason: "operator_stop" });
		harness.deliver("worker.turn_terminal_recorded", { turnRecordId: "stale" });
		await harness.scheduler.advanceBy(5_000);
		expect(
			harness.outgoing.filter((message) => message.type === "worker.turn_outcome"),
		).toMatchObject([{ payload: first.payload }, { payload: first.payload }]);
		expect(handler).toHaveBeenCalledOnce();
		expect(types(harness)).not.toContain("worker.cleanup_started");

		harness.deliver("worker.turn_terminal_recorded", { turnRecordId: first.payload.turnRecordId });
		await harness.flush();
		expect(types(harness)).toContain("worker.cleanup_completed");
		expect(harness.exitCodes).toEqual([0]);
	});

	it("stops cleanly before receiving worker.start without attempting a snapshot", async () => {
		const uploadSnapshot = vi.fn(async () => ({ kind: "missing" as const }));
		const harness = createWorkerRuntimeHarness({
			adapters: {
				piFactory: new StubPiTreeHandleFactory(),
				gitOps: new FakeGitOps(new Map()),
				sessionSnapshots: { uploadSnapshot },
			},
		});
		await harness.connect();

		await harness.stop("test_stop_before_worker_start");

		expect(uploadSnapshot).not.toHaveBeenCalled();
		expect(types(harness).filter((type) => type.startsWith("worker.cleanup_"))).toEqual([
			"worker.cleanup_started",
			"worker.cleanup_completed",
		]);
		expect(harness.transportStopCount).toBe(1);
	});

	it("reduces a transport stop while bootstrap is still running", async () => {
		const bootstrap = deferred();
		const { harness } = createLlmHarness("worker-runtime-message-stop-bootstrap-", {
			resolveWorkerProcess: async () => {
				await bootstrap.promise;
				return llmProcess();
			},
		});
		await harness.start();

		harness.deliver("worker.stop", {
			reason: "operator_stop_during_bootstrap",
		});
		harness.deliver("input.batch", {
			inputs: [input(1)],
		});
		await harness.flush();

		expect(types(harness)).not.toContain("worker.input_consumed");
		expect(types(harness)).not.toContain("worker.cleanup_started");
		expect(harness.transportStopCount).toBe(0);

		bootstrap.resolve();
		await harness.waitForMessage("worker.cleanup_completed");
		await harness.flush();

		expect(types(harness)).not.toContain("worker.input_consumed");
		expect(harness.transportStopCount).toBe(1);
		expect(harness.exitCodes).toEqual([0]);
	});

	it("opens Pi only once and only after acceptance matches both reserved ids", async () => {
		const piFactory = new StubPiTreeHandleFactory();
		const { harness } = createLlmHarness("worker-runtime-llm-acceptance-", { piFactory });
		await harness.start();
		await harness.waitForMessage("worker.turn_started");
		await harness.acceptStart({ startRecordId: "stale" });
		await harness.acceptStart({ turnRecordId: "stale" });
		expect(piFactory.sessions).toHaveLength(0);

		await harness.acceptStart();
		await harness.acceptStart();
		await harness.waitForMessage("worker.turn_outcome");
		expect(piFactory.sessions).toHaveLength(1);
		await harness.stop("test_complete");
		expect(piFactory.sessions[0]?.closed).toBe(true);
	});

	it("disposes prepared services without opening or uploading a tree if stopped before acceptance", async () => {
		const bootstrap = deferred();
		const uploads: string[] = [];
		const dispose = vi.fn(async () => {});
		class TrackingFactory extends StubPiTreeHandleFactory {
			override async prepareManagedBootstrap(
				options: Parameters<StubPiTreeHandleFactory["prepareManagedBootstrap"]>[0],
			) {
				return { ...(await super.prepareManagedBootstrap(options)), dispose };
			}
		}
		const piFactory = new TrackingFactory();
		const { harness } = createLlmHarness("worker-runtime-stop-bootstrap-", {
			piFactory,
			resolveWorkerProcess: async () => {
				await bootstrap.promise;
				return llmProcess();
			},
			sessionSnapshots: {
				async uploadSnapshot(_treeFile, reason) {
					uploads.push(reason);
					return { kind: "missing" };
				},
			},
		});
		await harness.start();

		let stopped = false;
		const stop = harness.stop("test_stop_during_bootstrap").then(() => {
			stopped = true;
		});
		await harness.flush();
		expect(stopped).toBe(false);
		expect(harness.transportStopCount).toBe(0);

		bootstrap.resolve();
		await stop;

		expect(dispose).toHaveBeenCalledOnce();
		expect(piFactory.sessions).toHaveLength(0);
		expect(uploads).toEqual([]);
		expect(harness.transportStopCount).toBe(1);
		expect(types(harness)).toContain("worker.cleanup_completed");
	});

	it("closes Pi and can stop if the retry fork disappears during activation", async () => {
		const piFactory = new StubPiTreeHandleFactory();
		piFactory.inspectPrimaryTree = async () => ({
			currentLeafId: "fork",
			entries: [{ id: "fork", parentId: null }],
		});
		const { harness, startPayload } = createLlmHarness("worker-runtime-lost-fork-", { piFactory });
		startPayload.resume = true;
		startPayload.turnStart.startKind = "retry";
		startPayload.turnStart.recoveryTurnRecordId = "failed";
		startPayload.retryForkPiEntryId = "fork";

		const parked = await harness.startLlmTo("worker.lifecycle_parked");
		expect(parked.payload.reason).toContain("Retry fork Pi entry 'fork'");
		expect(piFactory.sessions[0]?.closed).toBe(true);
		await harness.stop("after_failed_activation");
		expect(types(harness)).toContain("worker.cleanup_completed");
	});

	it("ignores stale Retry and Continue metadata on a later full-context selection", async () => {
		const { harness, seed, leaf, piFactory } = await seededLlmHarness();
		await seed.close();
		await harness.startLlmTo("worker.turn_outcome");
		const prompt = piFactory.sessions[1]
			.getBranch()
			.find((entry) => entry.type === "custom_message");
		expect(prompt).toMatchObject({
			parentId: leaf,
			content: expect.stringContaining("Run the harness turn"),
			details: { purpose: "kickoff" },
		});
	});

	it.each([
		"root",
		"entry",
	])("applies the reserved %s Retry fork before the prompt", async (kind) => {
		const { harness, seed, startPayload, fork, piFactory } = await seededLlmHarness();
		await seed.close();
		startPayload.turnStart.startKind = "startup_retry";
		startPayload.turnStart.recoveryTurnRecordId = "failed";
		startPayload.retryForkPiEntryId = kind === "root" ? null : fork;
		await harness.startLlmTo("worker.turn_outcome");
		const prompt = piFactory.sessions[1]
			.getBranch()
			.find((entry) => entry.type === "custom_message");
		expect(prompt).toMatchObject({
			parentId: startPayload.retryForkPiEntryId,
			details: { purpose: "kickoff" },
		});
	});

	it.each([
		"before",
		"after",
	])("replaces a worker %s its identified Continue prompt and keeps later inputs", async (when) => {
		const { harness, startPayload, seed, leaf, piFactory } = await seededLlmHarness();
		const { turnStart } = startPayload;
		if (turnStart.state.kind !== "starting") throw new Error("Expected a resolved LLM start");
		const details = {
			kind: "turn_prompt",
			purpose: "continue",
			startRecordId: turnStart.id,
		} as const;
		const content = "Resume the saved task";
		if (when === "after") await seed.appendCustomMessage({ details, content });
		const later = await seed.appendUserMessage("A later input");
		await seed.close();
		startPayload.workerLeaseId = "lease_2";
		startPayload.turnStart = {
			...turnStart,
			startKind: "startup_retry",
			recoveryTurnRecordId: "failed",
			continuation: {
				continueFromPiEntryId: leaf,
				continuePrompt: content,
				savedPrimaryLeafEntryId: null,
			},
			state: {
				kind: "accepted",
				start: turnStart.state.start,
				turnRecordId: turnStart.proposedTurnRecordId,
				acceptedWorkerLeaseId: "lease_1",
			},
		};
		startPayload.acceptedPreparedStart = {
			pathType: "primary",
			contextMode: "full",
			startTarget: { kind: "entry", entryId: leaf },
			forkPiEntryId: leaf,
		};
		await harness.start();
		await harness.waitForMessage("worker.turn_outcome");
		expect(types(harness)).not.toContain("worker.turn_started");
		const branch = piFactory.sessions[1].getBranch();
		expect(branch.filter((entry) => entry.type === "custom_message")).toMatchObject([
			{ parentId: leaf, content, details },
		]);
		expect(branch.some((entry) => entry.id === later)).toBe(when === "after");
	});

	it.each([
		"partial",
		"complete",
		"old snapshot",
		"sibling",
		"changed content",
	])("recovers a targeted handoff after acknowledgement (%s)", async (scenario) => {
		const { harness, startPayload, seed, leaf, piFactory } = await seededLlmHarness();
		await seed.close();
		const { primaryTreeFile: treeFile, workspaceRoot } = startPayload.treePaths;
		const oldSnapshot = readFileSync(treeFile);
		const batch = [1, 2].map((sequence) => ({
			...targetedInput(sequence),
			source: "action_prompt",
			kind: "instruction",
		}));
		startPayload.pendingInputs = batch;
		const result = await harness.startLlmTo("worker.turn_outcome");
		const ready = await harness.waitForMessage("worker.ready");
		const { turnStart } = startPayload;
		if (ready.payload.receipt.kind !== "llm" || turnStart.state.kind !== "starting")
			throw new Error("Missing prepared LLM start");
		const consumed = harness.outgoing.filter((message) => message.type === "worker.input_consumed");
		expect(consumed).toHaveLength(2);
		await harness.stop("interrupted");

		// A replacement loads the persisted volume independently of the lost worker.
		const restored = new StubPiTreeHandleFactory();
		if (scenario === "old snapshot") writeFileSync(treeFile, oldSnapshot);
		if (scenario === "sibling") {
			await restored.createPrimaryTreeHandle({
				treeFile,
				workspaceRoot,
				instanceId: INSTANCE_ID,
				resume: true,
			});
			const sibling = restored.sessions[0];
			await sibling.branch(leaf);
			await sibling.appendUserMessage("Other branch");
			await sibling.close();
		}
		const count = scenario === "partial" ? 1 : 2;
		const replacement = createWorkerRuntimeHarness({
			adapters: {
				piFactory: restored,
				gitOps: new FakeGitOps(new Map()),
				resolveWorkerProcess: () => llmProcess(false, "full"),
			},
		});
		const accepted = structuredClone(startPayload);
		accepted.turnStart.state = {
			kind: "accepted",
			start: turnStart.state.start,
			turnRecordId: turnStart.proposedTurnRecordId,
			acceptedWorkerLeaseId: startPayload.workerLeaseId,
			targetedInputIds: batch.map((item) => item.inputId),
		};
		accepted.workerLeaseId = "lease_2";
		accepted.acceptedPreparedStart = ready.payload.receipt.preparedStart;
		accepted.pendingInputs = batch.slice(count);
		accepted.acknowledgedTargetedInputs = batch.slice(0, count);
		if (scenario === "changed content")
			accepted.acknowledgedTargetedInputs[0].bodyMarkdown = "Changed";
		accepted.processSnapshot.stateJson = JSON.stringify({
			semanticEntryRefs: {
				currentPrimaryPathLeaf: {
					entryId: consumed[count - 1].payload.targetEntryId,
					turnRecordId: null,
				},
			},
		});
		await replacement.start(accepted);
		if (scenario === "partial" || scenario === "complete") {
			const resumed = await replacement.waitForMessage("worker.turn_outcome");
			expect(resumed.payload.turnRecordId).toBe(result.payload.turnRecordId);
			const branch = restored.sessions[0].getBranch();
			expect(branch.slice(0, piFactory.sessions[1].getBranch().length)).toEqual(
				piFactory.sessions[1].getBranch(),
			);
			expect(branch.filter((item) => item.type === "custom_message")).toHaveLength(2);
			expect(
				replacement.outgoing
					.filter((message) => message.type === "worker.input_consumed")
					.map((message) => message.payload.inputId),
			).toEqual(batch.slice(count).map((item) => item.inputId));
		} else {
			const failure = await replacement.waitForMessage("worker.turn_failed");
			expect(failure.payload.turnRecordId).toBe(result.payload.turnRecordId);
			expect(failure.payload.errorSummary).toContain("acknowledged");
			expect(failure.payload.recoveryContext).toBeUndefined();
			expect(types(replacement)).not.toContain("worker.input_consumed");
			expect(restored.sessions.at(-1)?.prompts).toEqual([]);
		}
	});

	it("waits for accepted-start activation before cleanup", async () => {
		const activation = deferred();
		const activationStarted = deferred();
		class BlockedActivationFactory extends StubPiTreeHandleFactory {
			override async createPrimaryTreeHandle(
				options: Parameters<StubPiTreeHandleFactory["createPrimaryTreeHandle"]>[0],
			) {
				activationStarted.resolve();
				await activation.promise;
				return super.createPrimaryTreeHandle(options);
			}
		}
		const { harness } = createLlmHarness("worker-runtime-stop-activation-", {
			piFactory: new BlockedActivationFactory(),
		});
		await harness.start();
		await harness.waitForMessage("worker.ready");
		await harness.acceptStart();
		await activationStarted.promise;
		const stop = harness.stop("stop_during_activation");
		await harness.flush();
		expect(types(harness)).not.toContain("worker.cleanup_started");
		activation.resolve();
		await stop;
		expect(types(harness)).toContain("worker.cleanup_completed");
	});

	it("waits for selected-turn execution before cleanup", async () => {
		const turn = deferred();
		const harness = createAutomaticHarness(async () => {
			await turn.promise;
			return { outcome: "done", params: {} };
		});
		await harness.start(automaticStart({ state: "accepted" }));
		const stop = harness.stop("stop_during_turn");
		await harness.flush();
		expect(types(harness)).not.toContain("worker.cleanup_started");
		turn.resolve();
		await stop;
		expect(types(harness)).toContain("worker.cleanup_completed");
	});

	it("waits for an active snapshot before cleanup and transport shutdown", async () => {
		const snapshot = deferred();
		let snapshotStarted = false;
		const { harness } = createLlmHarness("worker-runtime-stop-snapshot-", {
			sessionSnapshots: {
				async uploadSnapshot() {
					snapshotStarted = true;
					await snapshot.promise;
					return { kind: "uploaded", bytes: 1 };
				},
			},
		});
		await harness.start();
		await harness.waitForMessage("worker.ready");
		expect(snapshotStarted).toBe(true);

		let stopped = false;
		const stop = harness.stop("test_stop_during_snapshot").then(() => {
			stopped = true;
		});
		await harness.flush();
		expect(stopped).toBe(false);
		expect(types(harness)).not.toContain("worker.cleanup_started");
		expect(harness.transportStopCount).toBe(0);

		snapshot.resolve();
		await stop;

		expect(types(harness)).toContain("worker.cleanup_completed");
		expect(harness.transportStopCount).toBe(1);
	});

	it("reduces a transport stop while input delivery is still running", async () => {
		const piFactory = new StubPiTreeHandleFactory();
		const { harness } = createLlmHarness("worker-runtime-stop-input-", { piFactory });
		await harness.startLlmTo("worker.turn_outcome");

		const handle = piFactory.sessions[0];
		if (!handle) throw new Error("Expected a Pi session");
		const inputDelivery = deferred();
		const prompt = handle.prompt.bind(handle);
		vi.spyOn(handle, "prompt").mockImplementation(async (...args) => {
			await inputDelivery.promise;
			return prompt(...args);
		});

		harness.deliver("input.batch", {
			inputs: [input(1)],
		});
		await harness.flush();
		harness.deliver("worker.stop", {
			reason: "operator_stop_during_input",
		});
		harness.deliver("input.batch", {
			inputs: [input(2)],
		});
		await harness.flush();

		expect(types(harness)).not.toContain("worker.cleanup_started");
		expect(types(harness)).not.toContain("worker.input_consumed");

		inputDelivery.resolve();
		await harness.waitForMessage("worker.cleanup_completed");
		await harness.flush();

		const consumed = harness.outgoing.filter((message) => message.type === "worker.input_consumed");
		expect(consumed).toHaveLength(1);
		expect(consumed[0]?.type === "worker.input_consumed" && consumed[0].payload.inputId).toBe(
			"inp_1",
		);
		expect(harness.exitCodes).toEqual([0]);
	});

	it("stops once and exits nonzero on a fatal transport failure", async () => {
		const stderr = { write: vi.fn(() => true) };
		const process = automaticProcess(() => ({ outcome: "done" }));
		const harness = createWorkerRuntimeHarness({
			adapters: {
				piFactory: new StubPiTreeHandleFactory(),
				gitOps: new FakeGitOps(new Map()),
				resolveWorkerProcess: () => process,
				stderr: stderr as never,
			},
		});
		await startHarness(harness);
		harness.failTransport(new Error("socket lost"));
		harness.failTransport(new Error("duplicate"));
		await harness.flush();
		expect(harness.transportStopCount).toBe(1);
		expect(harness.exitCodes).toEqual([1]);
		expect(stderr.write).toHaveBeenCalledWith("socket lost\n");
	});

	it("ignores a bootstrap completion after a fatal transport failure", async () => {
		const process = automaticProcess(() => ({ outcome: "done" }));
		const bootstrap = deferred();
		const gitOps = Object.assign(new FakeGitOps(new Map()), {
			configureRepositoryCredentials: vi.fn(),
		});
		const harness = createWorkerRuntimeHarness({
			adapters: {
				piFactory: new StubPiTreeHandleFactory(),
				gitOps,
				resolveWorkerProcess: async () => {
					await bootstrap.promise;
					return process;
				},
			},
		});
		await harness.start(automaticStart());
		expect(types(harness)).not.toContain("worker.ready");

		harness.failTransport(new Error("socket lost during bootstrap"));
		bootstrap.resolve();
		await harness.flush();

		expect(gitOps.configureRepositoryCredentials).not.toHaveBeenCalled();
		expect(types(harness)).not.toContain("worker.ready");
		expect(types(harness)).not.toContain("worker.heartbeat");
		expect(types(harness)).not.toContain("worker.turn_started");
		expect(harness.transportStopCount).toBe(1);
		expect(harness.exitCodes).toEqual([1]);
	});

	it.each([
		"bootstrap",
		"ready",
		"activation",
		"prompt",
		"outcome snapshot",
	])("releases Pi once after fatal transport loss during %s, even if work completes late", async (phase) => {
		const reached = deferred();
		const release = deferred();
		const block = async () => {
			reached.resolve();
			await release.promise;
			return undefined;
		};
		const dispose = vi.fn(async () => {});
		class DelayedFactory extends StubPiTreeHandleFactory {
			override async prepareManagedBootstrap(
				options: Parameters<StubPiTreeHandleFactory["prepareManagedBootstrap"]>[0],
			) {
				const prepared = await super.prepareManagedBootstrap(options);
				if (phase === "bootstrap") await block();
				return { ...prepared, dispose };
			}

			override async createPrimaryTreeHandle(
				options: Parameters<StubPiTreeHandleFactory["createPrimaryTreeHandle"]>[0],
			) {
				if (phase === "activation") await block();
				const handle = await super.createPrimaryTreeHandle(options);
				vi.spyOn(handle, "close");
				if (phase === "prompt") this.sessions[0].beforeTurn = block;
				return handle;
			}
		}
		const piFactory = new DelayedFactory();
		const gitOps = Object.assign(new FakeGitOps(new Map()), {
			cleanupRepositoryCredentials: vi.fn(),
		});
		const { harness } = createLlmHarness("worker-runtime-fatal-", {
			piFactory,
			gitOps,
			sessionSnapshots: {
				async uploadSnapshot(_file, reason) {
					if (phase === "outcome snapshot" && reason === "before_turn_outcome") await block();
					return { kind: "uploaded", bytes: 1 };
				},
			},
		});
		const accepted = phase !== "bootstrap" && phase !== "ready";
		await harness.start();
		if (phase !== "bootstrap") await harness.waitForMessage("worker.turn_started");
		if (accepted) await harness.acceptStart();
		if (phase !== "ready") await reached.promise;
		const observations = [...harness.observations];

		harness.failTransport(new Error("lost"));
		await harness.flush();
		expect(harness.exitCodes).toEqual([1]);
		expect(gitOps.cleanupRepositoryCredentials).toHaveBeenCalledOnce();
		release.resolve();
		await harness.flush();
		await harness.stop("after_fatal");

		expect(harness.observations).toEqual(observations);
		expect(gitOps.cleanupRepositoryCredentials).toHaveBeenCalledOnce();
		if (accepted) {
			expect(dispose).not.toHaveBeenCalled();
			expect(piFactory.sessions[0].close).toHaveBeenCalledOnce();
			expect(piFactory.sessions[0].closed).toBe(true);
		} else {
			expect(dispose).toHaveBeenCalledOnce();
			expect(piFactory.sessions).toHaveLength(0);
		}
	});

	it("bounds fatal shutdown while an existing Pi close is blocked", async () => {
		const piFactory = new StubPiTreeHandleFactory();
		const { harness } = createLlmHarness("worker-runtime-fatal-close-", { piFactory });
		await harness.startLlmTo("worker.turn_outcome");
		const release = deferred();
		const session = piFactory.sessions[0];
		const close = session.close.bind(session);
		vi.spyOn(session, "close").mockImplementation(async () => {
			await release.promise;
			await close();
		});
		harness.deliver("worker.stop", { reason: "stop" });
		await harness.flush();
		expect(session.close).toHaveBeenCalledOnce();
		harness.failTransport(new Error("lost while closing"));
		await harness.flush();
		expect(harness.exitCodes).toEqual([]);
		await harness.scheduler.advanceBy(1_000);
		await harness.flush();
		expect(harness.exitCodes).toEqual([1]);
		release.resolve();
		await harness.flush();
		expect(session.close).toHaveBeenCalledOnce();
		expect(harness.exitCodes).toEqual([1]);
		expect(types(harness)).not.toContain("worker.cleanup_completed");
	});

	it("drops late events and results from a blocked automatic turn after transport loss", async () => {
		const release = deferred();
		const harness = createAutomaticHarness(async ({ reportDiagnostic }) => {
			await release.promise;
			reportDiagnostic?.({ level: "info", code: "late", message: "late" });
			return { outcome: "done" };
		});
		await harness.start(automaticStart({ state: "accepted" }));
		await harness.waitForMessage("worker.state");
		const observations = [...harness.observations];
		harness.failTransport(new Error("lost"));
		await harness.flush();
		expect(harness.exitCodes).toEqual([1]);
		release.resolve();
		await harness.flush();
		harness.reconnect();
		await harness.scheduler.advanceBy(5_000);
		expect(harness.observations).toEqual(observations);
	});

	it("uploads ready and outcome snapshots before publishing the LLM outcome", async () => {
		const uploads: string[] = [];
		const createResultImageTool = vi.fn(() => null);
		const { harness, root } = createLlmHarness("worker-runtime-snapshot-", {
			resultImageTools: { create: createResultImageTool },
			sessionSnapshots: {
				async uploadSnapshot(_treeFile, reason) {
					if (reason === "after_worker_ready") {
						expect(types(harness)).toContain("worker.ready");
					}
					uploads.push(reason);
					return { kind: "uploaded", bytes: 1 };
				},
			},
		});
		await harness.startLlmTo("worker.turn_outcome");
		harness.deliver("worker.stop", {
			reason: "snapshot_test_complete",
		});
		await harness.waitForMessage("worker.cleanup_completed");
		expect(uploads).toEqual([
			"after_worker_ready",
			"before_turn_outcome",
			"before_cleanup_completed",
		]);
		expect(types(harness)).toContain("worker.turn_outcome");
		expect(createResultImageTool).toHaveBeenCalledWith({
			workspaceRoot: path.join(root, "workspace"),
			instanceId: INSTANCE_ID,
			turnRecordId: "trn_1",
		});
		expect(
			readFileSync(path.join(root, "agent", INSTANCE_ID, "lease_1", "auth.json"), "utf8"),
		).toContain("test-secret");
		expect(JSON.stringify(harness.outgoing)).not.toContain("test-secret");
	});

	it("runs the final snapshot before releasing live resources", async () => {
		const order: string[] = [];
		class OrderedCleanupFactory extends StubPiTreeHandleFactory {
			override async createPrimaryTreeHandle(
				options: Parameters<StubPiTreeHandleFactory["createPrimaryTreeHandle"]>[0],
			) {
				const handle = await super.createPrimaryTreeHandle(options);
				const close = handle.close.bind(handle);
				handle.close = async () => {
					order.push("cleanup");
					await close();
				};
				return handle;
			}
		}
		const { harness } = createLlmHarness("worker-runtime-cleanup-order-", {
			piFactory: new OrderedCleanupFactory(),
			sessionSnapshots: {
				async uploadSnapshot(_treeFile, reason) {
					if (reason === "before_cleanup_completed") order.push("final_snapshot");
					return { kind: "uploaded", bytes: 1 };
				},
			},
		});
		await harness.startLlmTo("worker.turn_outcome");
		await harness.stop("verify_cleanup_order");
		expect(order).toEqual(["final_snapshot", "cleanup"]);
	});

	it("forwards an operator abort to the active Pi turn", async () => {
		const prompt = deferred();
		let abortCount = 0;
		class AbortableFactory extends StubPiTreeHandleFactory {
			override async createPrimaryTreeHandle(
				options: Parameters<StubPiTreeHandleFactory["createPrimaryTreeHandle"]>[0],
			) {
				const handle = await super.createPrimaryTreeHandle(options);
				this.sessions[0].beforeTurn = async () => {
					await prompt.promise;
					return undefined;
				};
				handle.abortTurn = async () => {
					abortCount++;
					prompt.resolve();
				};
				return handle;
			}
		}
		const { harness } = createLlmHarness("worker-runtime-abort-", {
			piFactory: new AbortableFactory(),
		});
		await harness.startLlmTo("worker.state");
		harness.deliver("worker.abort_turn", { reason: "operator" });
		await harness.flush();
		expect(abortCount).toBe(1);
		expect(types(harness)).toContain("worker.turn_failed");
	});

	it("taints a drifted session and leaves later inputs unacknowledged", async () => {
		class DriftingFactory extends StubPiTreeHandleFactory {
			override async createPrimaryTreeHandle(
				options: Parameters<StubPiTreeHandleFactory["createPrimaryTreeHandle"]>[0],
			) {
				const handle = await super.createPrimaryTreeHandle(options);
				this.sessions[0].beforeTurn = () => {
					throw new PiBranchDriftError({
						operation: "prompt",
						anchorEntryId: "expected-parent",
						rejectedResultEntryId: "unrelated",
					});
				};
				return handle;
			}
		}
		const extensionEvents = createEventBus();
		const taintReasons: unknown[] = [];
		extensionEvents.on("worker.session_tainted", (payload) => {
			taintReasons.push(payload);
		});
		const { harness } = createLlmHarness("worker-runtime-taint-", {
			piFactory: new DriftingFactory(),
			extensionEvents,
		});
		const { payload } = await harness.startLlmTo("worker.turn_failed");
		expect(payload).toMatchObject({
			turnRecordId: "trn_1",
			turnId: "run",
			errorClass: "infrastructure",
			failureCode: "branch_drift",
			failureDetails: { rejectedResultEntryId: "unrelated" },
			resultPiEntryId: null,
		});
		expect(payload.recoveryContext).toBeUndefined();
		harness.deliver("input.batch", {
			inputs: [input(1)],
		});
		await harness.flush();
		expect(taintReasons).toHaveLength(1);
		expect(types(harness)).toContain("worker.turn_failed");
		expect(types(harness)).not.toContain("worker.input_consumed");
	});

	it("orders busy, outcome, and idle reporting around turn execution", async () => {
		const harness = createAutomaticHarness();
		await startHarness(harness);
		await harness.acceptStart();
		await harness.waitForMessage("worker.turn_outcome");
		harness.deliver("worker.turn_terminal_recorded", { turnRecordId: "trn_1" });
		await harness.flush();
		const lifecycle = harness.outgoing.filter(
			(message) => message.type === "worker.state" || message.type === "worker.turn_outcome",
		);
		expect(lifecycle.map((message) => message.type)).toEqual([
			"worker.state",
			"worker.turn_outcome",
			"worker.state",
		]);
		expect(lifecycle[0]?.type === "worker.state" && lifecycle[0].payload.to).toBe("busy");
		expect(lifecycle[2]?.type === "worker.state" && lifecycle[2].payload.to).toBe("idle");
	});

	it("fails before acceptance when bootstrap cannot resolve the process", async () => {
		const harness = createWorkerRuntimeHarness({
			adapters: {
				piFactory: new StubPiTreeHandleFactory(),
				gitOps: new FakeGitOps(new Map()),
				resolveWorkerProcess: () => {
					throw new Error("process catalog unavailable");
				},
			},
		});
		await harness.start(automaticStart());
		await harness.waitForMessage("worker.failed");
		expect(types(harness)).not.toContain("worker.turn_started");
		expect(types(harness)).not.toContain("worker.turn_outcome");
		expect(harness.exitCodes).toEqual([1]);
	});

	it("keeps a second shutdown request waiting for the bootstrap failure to flush", async () => {
		const closed = deferred();
		const harness = createWorkerRuntimeHarness({
			transportClosed: closed.promise,
			adapters: {
				piFactory: new StubPiTreeHandleFactory(),
				gitOps: new FakeGitOps(new Map()),
				resolveWorkerProcess: () => {
					throw new Error("process catalog unavailable");
				},
			},
		});
		await harness.start(automaticStart());
		await harness.waitForMessage("worker.failed");
		const stopped = vi.fn();
		const stop = harness.stop("SIGTERM").then(stopped);
		await harness.flush();
		expect(stopped).not.toHaveBeenCalled();
		expect(harness.exitCodes).toEqual([]);
		closed.resolve();
		await stop;
		expect(harness.transportStopCount).toBe(1);
		expect(harness.exitCodes).toEqual([1]);
	});

	it("attempts the best-effort bootstrap snapshot before publishing worker.failed", async () => {
		const snapshot = deferred();
		const snapshotStarted = deferred();
		const gitOps = Object.assign(new FakeGitOps(new Map()), {
			configureRepositoryCredentials: vi.fn(),
			cleanupRepositoryCredentials: vi.fn(),
		});
		const piFactory = new StubPiTreeHandleFactory();
		vi.spyOn(piFactory, "prepareManagedBootstrap").mockRejectedValue(new Error("Pi unavailable"));
		const { harness } = createLlmHarness("worker-runtime-bootstrap-failure-snapshot-", {
			piFactory,
			gitOps,
			sessionSnapshots: {
				async uploadSnapshot() {
					snapshotStarted.resolve();
					await snapshot.promise;
					return { kind: "uploaded", bytes: 1 };
				},
			},
		});
		await harness.start();
		await snapshotStarted.promise;
		expect(gitOps.configureRepositoryCredentials).toHaveBeenCalledOnce();
		expect(gitOps.cleanupRepositoryCredentials).toHaveBeenCalledOnce();
		expect(types(harness)).not.toContain("worker.failed");
		snapshot.resolve();
		await harness.waitForMessage("worker.failed");
		await harness.flush();
		expect(gitOps.cleanupRepositoryCredentials).toHaveBeenCalledOnce();
		expect(harness.exitCodes).toEqual([1]);
	});

	it("redelivers only inputs after the reconnect cursor", async () => {
		const harness = createAutomaticHarness();
		await harness.start(automaticStart({ state: "accepted", pendingInputs: [input(2), input(1)] }));
		await harness.waitForMessage("worker.turn_outcome");
		harness.reconnect();
		const heartbeat = [...harness.outgoing]
			.reverse()
			.find((message) => message.type === "worker.heartbeat");
		expect(heartbeat?.type === "worker.heartbeat" && heartbeat.payload.lastSequenceConsumed).toBe(
			2,
		);
		harness.deliver("input.batch", {
			inputs: [input(2, "redelivered"), input(3)],
		});
		await harness.flush();
		const consumed = harness.outgoing
			.filter((message) => message.type === "worker.input_consumed")
			.map((message) => message.payload.sequence);
		expect(consumed).toEqual([1, 2, 3]);
	});

	it("blocks terminal turn publication when mandatory snapshots fail", async () => {
		const { harness } = createLlmHarness("worker-runtime-required-snapshot-", {
			sessionSnapshots: {
				async uploadSnapshot(_treeFile, reason) {
					if (reason === "before_turn_outcome") throw new Error("snapshot store unavailable");
					return { kind: "uploaded", bytes: 1 };
				},
			},
		});
		await harness.startLlmTo("worker.state");
		await exhaustSnapshotRetries(harness);
		expect(types(harness)).not.toContain("worker.turn_outcome");
		const failed = harness.outgoing.find((message) => message.type === "worker.turn_failed");
		expect(failed?.type === "worker.turn_failed" && failed.payload.errorClass).toBe(
			"infrastructure",
		);
	});

	it.each([
		true,
		false,
	])("publishes one failure if restoring the primary leaf fails after a turn (prompt failed: %s)", async (promptFailed) => {
		const piFactory = new StubPiTreeHandleFactory();
		const open = piFactory.createPrimaryTreeHandle.bind(piFactory);
		const restore = vi.fn(async () => {
			throw new Error("restore unavailable");
		});
		piFactory.createPrimaryTreeHandle = async (options) => {
			const handle = await open(options);
			const prompt = handle.promptCustom.bind(handle);
			handle.promptCustom = async (...args) => {
				handle.branchFromRoot = restore;
				if (promptFailed) throw new Error("prompt unavailable");
				return prompt(...args);
			};
			return handle;
		};
		const { harness } = createLlmHarness("worker-runtime-restore-error-", {
			piFactory,
			resolveWorkerProcess: () => llmProcess(true),
		});
		const { payload } = await harness.startLlmTo("worker.turn_failed");
		expect(payload).toMatchObject({
			turnRecordId: "trn_1",
			turnId: "run",
			errorClass: "infrastructure",
			errorSummary: expect.stringContaining("restore unavailable"),
		});
		if (promptFailed) {
			expect(payload.errorSummary).toContain("prompt unavailable");
			expect(payload.recoveryContext).toBeUndefined();
		} else {
			expect(payload.resultPiEntryId).toBeTruthy();
			expect(payload.recoveryContext).toBeDefined();
		}
		expect(restore).toHaveBeenCalledOnce();
		expect(types(harness)).not.toContain("worker.turn_outcome");
		expect(types(harness)).not.toContain("worker.lifecycle_parked");
	});

	it("replaces an existing turn failure when its mandatory snapshot fails", async () => {
		const piFactory = new StubPiTreeHandleFactory();
		const createHandle = piFactory.createPrimaryTreeHandle.bind(piFactory);
		piFactory.createPrimaryTreeHandle = async (options) => {
			const handle = await createHandle(options);
			(handle as (typeof piFactory.sessions)[number]).beforeTurn = () => {
				throw new Error("original turn execution failed");
			};
			return handle;
		};
		const { harness } = createLlmHarness("worker-runtime-failed-snapshot-", {
			piFactory,
			sessionSnapshots: {
				async uploadSnapshot(_treeFile, reason) {
					if (reason === "before_turn_failed") {
						throw new Error("failed-turn snapshot unavailable");
					}
					return { kind: "uploaded", bytes: 1 };
				},
			},
		});
		await harness.startLlmTo("worker.state");
		await exhaustSnapshotRetries(harness);
		const failures = harness.outgoing.filter((message) => message.type === "worker.turn_failed");
		expect(failures).toHaveLength(1);
		expect(failures[0]?.type === "worker.turn_failed" && failures[0].payload.errorClass).toBe(
			"infrastructure",
		);
		expect(
			failures[0]?.type === "worker.turn_failed" && failures[0].payload.errorSummary,
		).toContain("snapshot");
		expect(types(harness)).not.toContain("worker.turn_outcome");
		expect(types(harness)).not.toContain("worker.lifecycle_parked");
	});

	it("materializes null-revision credentials without sampling or synchronizing them", async () => {
		const sampleCredentials = vi.fn(async () => ({
			values: { apiKey: "changed" },
			fingerprint: "changed",
		}));
		const { harness, root, startPayload } = createLlmHarness(
			"worker-runtime-generated-credentials-",
			{ sampleCredentials },
		);
		if (startPayload.bootstrap.kind !== "llm") throw new Error("Expected LLM bootstrap");
		startPayload.bootstrap.credential = {
			providerId: "openai",
			revision: null,
			values: { apiKey: "generated" },
		};

		await harness.start();
		await harness.waitForMessage("worker.ready");
		await harness.scheduler.advanceBy(1_000);
		await harness.flush();

		expect(
			JSON.parse(
				readFileSync(path.join(root, "agent", INSTANCE_ID, "lease_1", "auth.json"), "utf8"),
			),
		).toEqual({
			openai: { type: "api_key", key: "generated" },
		});
		expect(sampleCredentials).not.toHaveBeenCalled();
		expect(
			harness.outgoing.filter((message) => message.type === "worker.credential_update"),
		).toHaveLength(0);
		await harness.stop("generated_credential_test_complete");
	});

	it("applies credential refresh CAS acceptance and stops after rejection", async () => {
		const samples = [
			{ values: { apiKey: "initial" }, fingerprint: "initial" },
			{ values: { apiKey: "replacement-one" }, fingerprint: "replacement-one" },
			{ values: { apiKey: "replacement-one" }, fingerprint: "replacement-one" },
			{ values: { apiKey: "replacement-two" }, fingerprint: "replacement-two" },
		];
		const sampleCredentials = vi.fn(async () => {
			const sample = samples.shift();
			if (!sample) throw new Error("Unexpected credential sample");
			return sample;
		});
		const { harness } = createLlmHarness("worker-runtime-credentials-", {
			sampleCredentials,
		});
		await harness.start();
		await harness.waitForMessage("worker.ready");
		await harness.flush();
		await harness.scheduler.advanceBy(500);
		const first = await harness.waitForMessage("worker.credential_update");
		expect(first.payload.expectedRevision).toBe(1);
		harness.deliver("worker.credential_update_accepted", {
			providerId: "openai",
			accepted: true,
			currentRevision: 2,
		});
		await vi.waitFor(() => {
			expect(harness.scheduler.pendingDelays()).toContain(500);
		});
		await harness.scheduler.advanceBy(500);
		const second = await harness.waitForMessage("worker.credential_update", 2);
		expect(second.payload.expectedRevision).toBe(2);
		harness.deliver("worker.credential_update_accepted", {
			providerId: "openai",
			accepted: false,
			currentRevision: 2,
			safeReason: "credential changed concurrently",
		});
		await harness.flush();
		await harness.scheduler.advanceBy(600);
		await harness.flush();
		expect(
			harness.outgoing.filter((message) => message.type === "worker.credential_update"),
		).toHaveLength(2);
		expect(sampleCredentials).toHaveBeenCalledTimes(4);
		await harness.stop("credential_test_complete");
	});

	it("positions a replacement at the accepted primary leaf before its first kickoff", async () => {
		const {
			harness: original,
			startPayload,
			seed,
			fork,
			leaf,
			piFactory,
		} = await seededLlmHarness();
		await seed.branch(fork);
		await seed.appendUserMessage("Unrelated sibling");
		await seed.close();
		const adapters = {
			piFactory,
			gitOps: new FakeGitOps(new Map()),
			resolveWorkerProcess: () => llmProcess(false, "full"),
		};
		await original.start();
		const ready = await original.waitForMessage("worker.ready");
		if (ready.payload.receipt.kind !== "llm") {
			throw new Error("Expected the original worker's prepared LLM start");
		}
		original.failTransport(new Error("original worker disconnected after acceptance"));
		await original.flush();

		const replacementStart = structuredClone(startPayload);
		replacementStart.workerLeaseId = "lease_2";
		replacementStart.resume = true;
		replacementStart.acceptedPreparedStart = ready.payload.receipt.preparedStart;
		const resolvedStart = replacementStart.turnStart.state;
		if (resolvedStart.kind !== "starting") throw new Error("Expected a resolved LLM start");
		replacementStart.turnStart = {
			...replacementStart.turnStart,
			state: {
				kind: "accepted",
				start: resolvedStart.start,
				turnRecordId: "trn_1",
				acceptedWorkerLeaseId: "lease_1",
			},
		};
		const replacement = createWorkerRuntimeHarness({ adapters });
		await replacement.start(replacementStart);
		const outcome = await replacement.waitForMessage("worker.turn_outcome");
		expect(types(replacement)).not.toContain("worker.turn_started");
		expect(outcome.payload.turnRecordId).toBe("trn_1");
		expect(
			piFactory.sessions[1].getBranch().find((entry) => entry.type === "custom_message"),
		).toMatchObject({
			parentId: leaf,
			details: { purpose: "kickoff" },
		});
	});

	it("publishes lifecycle and Pi progress over IPC before extension events", async () => {
		const { harness } = createLlmHarness("worker-runtime-ordering-");
		await harness.startLlmTo("worker.turn_outcome");
		const outcomeIpc = harness.observations.findIndex(
			(item) => item.kind === "ipc" && item.type === "worker.turn_outcome",
		);
		const outcomeExtension = harness.observations.findIndex(
			(item) => item.kind === "extension" && item.event === "worker.turn_outcome",
		);
		expect(outcomeIpc).toBeGreaterThanOrEqual(0);
		expect(outcomeExtension).toBeGreaterThan(outcomeIpc);
		const piSpecific = harness.observations.findIndex(
			(item) => item.kind === "extension" && item.event === "worker.pi_event",
		);
		const genericExtension = harness.observations.findLastIndex(
			(item, index) =>
				index < piSpecific && item.kind === "extension" && item.event === "worker.event",
		);
		const progressIpc = harness.observations.findLastIndex(
			(item, index) =>
				index < genericExtension && item.kind === "ipc" && item.type === "worker.event",
		);
		expect(progressIpc).toBeGreaterThanOrEqual(0);
		expect(genericExtension).toBeGreaterThan(progressIpc);
		expect(piSpecific).toBeGreaterThan(genericExtension);
	});
});
