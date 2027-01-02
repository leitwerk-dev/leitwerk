import { SYSTEM_ACTOR } from "@leitwerk-dev/domain";
import type { ProcessLaunchPlan } from "@leitwerk-dev/process-sdk";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { getDefaultConfig } from "./config/config-loader.js";
import { createExtensionHost } from "./extensions/extension-host.js";
import { createLaunchCoordinator } from "./launch-coordinator.js";
import { createLaunchPipeline, initialLaunchSteps } from "./launch-pipeline.js";
import { createProcessEngine } from "./process-engine/engine.js";
import { StartProcess } from "./process-engine/ops/lifecycle-ops.js";
import { RetryStartup } from "./process-engine/ops/retry-startup.js";
import { commitProcessLaunch, createProcessFromLaunchPlan } from "./process-launch-executor.js";
import { createServerProcessModelPolicy } from "./process-model-policy/index.js";
import { createProcessOperationCoordinator } from "./process-operation-coordinator.js";
import { createFakeWorkerSupervisor } from "./test-helpers/fake-worker-supervisor.js";
import { createOwnedTestDeps as createTestDeps } from "./test-helpers/owned-test-deps.js";
import {
	createFixtureAutomaticTurn,
	createFixtureHumanTurn,
	createFixtureProcess,
	createProcessGraphRegistry,
} from "./test-helpers/process-fixtures.js";

function launchFixture(startTurnId: string | null = "requested_start") {
	const deps = createTestDeps();
	const processOperations = createProcessOperationCoordinator();
	const supervisor = createFakeWorkerSupervisor();
	const processGraphs = createProcessGraphRegistry([
		createFixtureProcess({
			id: "recovery_demo",
			entry: "default_start",
			alternateEntries: ["requested_start", "review"],
			turns: {
				default_start: createFixtureAutomaticTurn(),
				requested_start: createFixtureAutomaticTurn(),
				review: createFixtureHumanTurn(),
			},
		}),
	]);
	const processModelPolicy = createServerProcessModelPolicy({
		config: getDefaultConfig(),
		processGraphs,
		processActionRegistry: { getTurnDefinition: () => undefined },
	});
	const commands = createProcessEngine({
		...deps,
		processOperations,
		getSupervisor: () => supervisor,
		processGraphs,
		processModelPolicy,
	});
	const plan: ProcessLaunchPlan = {
		launcherId: "recovery_demo.ui",
		processId: "recovery_demo",
		processInput: {
			processId: "recovery_demo",
			selectedTurnId: null,
			lifecycleStatus: "discovered",
			paramsJson: "{}",
			stateJson: "{}",
		},
		projectInputs: [],
		startTurnId,
	};
	const extensionHost = createExtensionHost();
	const launcherResolution = vi.fn(() => {
		throw new Error("A committed launch must not resolve or create its process again");
	});
	const coordinator = createLaunchCoordinator({
		...deps,
		commands,
		launcherRecentValues: undefined,
		launcherService: { resolveUiLauncher: launcherResolution } as never,
		processModelPolicy,
		modelStatusCache: { snapshot: deps.getModelAvailabilitySnapshot },
		launchPipeline: createLaunchPipeline({
			...deps,
			execute: (launch, opts) =>
				createProcessFromLaunchPlan({ ...deps, commands, extensionHost }, launch, opts),
		}),
	});
	return {
		deps,
		commands,
		coordinator,
		extensionHost,
		plan,
		launcherResolution,
		processOperations,
		supervisor,
	};
}

function setup(startTurnId?: string | null) {
	const fixture = launchFixture(startTurnId);
	const { deps, commands, plan } = fixture;
	const run = deps.launchRuns.create({
		launcherId: plan.launcherId,
		origin: "ui",
		steps: initialLaunchSteps(),
	});
	// Simulate a crash immediately after process creation, before any launch reactions.
	const { process } = commitProcessLaunch(
		{ ...deps, commands },
		plan,
		undefined,
		[],
		undefined,
		run.id,
		undefined,
		SYSTEM_ACTOR,
	);
	return { ...fixture, process, run };
}

function seedSuccessfulStart(
	deps: ReturnType<typeof createTestDeps>,
	instanceId: string,
	turnId: string,
) {
	const earlier = deps.seedAcceptedTurn({
		instanceId,
		turnId,
		turnType: "automatic",
		status: "succeeded",
	});
	if (!earlier.acceptedWorkerLeaseId) throw new Error("Missing accepted worker lease");
	deps.leases.update(earlier.acceptedWorkerLeaseId, {
		connectedAt: earlier.startedAt,
		readyAt: earlier.startedAt,
	});
}

describe("concurrent launch reactions", () => {
	it("keeps the first reservation when a duplicate handoff starts during process_created", async () => {
		const { deps, commands, plan, supervisor, extensionHost } = launchFixture();
		const created = Promise.withResolvers<string>();
		const resume = Promise.withResolvers<void>();
		const notified = vi.fn(({ instanceId }: { instanceId: string }) => {
			created.resolve(instanceId);
			return resume.promise;
		});
		extensionHost.on("process_created", notified);
		const launch = () =>
			createProcessFromLaunchPlan(
				{ ...deps, commands, extensionHost },
				{ ...plan, handoffDedupKey: "shared" },
			);
		const original = launch();
		const id = await created.promise;
		const duplicate = await launch();
		resume.resolve();
		const first = await original;

		if (!duplicate.ok) throw new Error("Expected the duplicate to start the process");
		expect(duplicate).toMatchObject({ reused: true, process: { id, lifecycleStatus: "active" } });
		expect(first).toMatchObject({
			ok: true,
			reused: false,
			process: { id, currentExecution: duplicate.process.currentExecution },
		});
		expect(deps.turnStarts.listByInstance(id)).toHaveLength(1);
		expect(supervisor.spawnCalls).toEqual([id]);
		expect(notified).toHaveBeenCalledTimes(1);
	});

	it.each([
		[false, "cancelled"],
		[true, "failed"],
	] as const)("ends a superseded initial start without hiding a startup failure (failed %s)", async (failed, status) => {
		const { coordinator, commands, plan, supervisor } = launchFixture();
		if (failed)
			vi.spyOn(supervisor, "spawnWorker").mockRejectedValueOnce(new Error("Cannot spawn"));
		const result = await coordinator.startPreparedPlan({
			launchPlan: plan,
			idempotencyKey: "live",
			origin: "ui",
			actor: SYSTEM_ACTOR,
		});
		if (!result.process) throw new Error("Missing created process");
		expect(result.process.currentExecution?.kind).toBe("worker_start");
		expect(coordinator.get(result.launchRunId)?.status).toBe(failed ? "failed" : "starting");
		await commands.abortProcess(result.process.id);
		const run = coordinator.get(result.launchRunId);
		expect(run?.status).toBe(status);
		if (!failed) expect(run?.steps.filter((step) => step.status === "in_progress")).toEqual([]);
	});

	it.each([
		["aborted", false, "cancelled"],
		["completed", true, "completed"],
		["aborted", true, "completed"],
	] as const)("projects a process that already %s during creation (accepted %s)", async (terminal, accepted, status) => {
		const { deps, commands, plan, supervisor, extensionHost, coordinator } = launchFixture();
		extensionHost.on("process_created", async ({ instanceId }) => {
			if (accepted) seedSuccessfulStart(deps, instanceId, "requested_start");
			if (terminal === "aborted") await commands.abortProcess(instanceId);
			else deps.processes.update(instanceId, { lifecycleStatus: terminal });
		});
		const result = await coordinator.startPreparedPlan({
			launchPlan: plan,
			idempotencyKey: "live",
			origin: "ui",
			actor: SYSTEM_ACTOR,
		});
		expect(result).toMatchObject({ error: null, process: { lifecycleStatus: terminal } });
		const run = coordinator.get(result.launchRunId);
		expect(run).toMatchObject({ status });
		expect(run?.steps.filter((step) => step.status === "in_progress")).toEqual([]);
		expect(supervisor.spawnCalls).toEqual([]);
	});
});

async function setupRetry() {
	vi.useFakeTimers({ toFake: ["Date"] });
	onTestFinished(() => {
		vi.useRealTimers();
	});
	const { deps, commands, coordinator, process } = setup();
	const instanceId = process.id;
	seedSuccessfulStart(deps, instanceId, "default_start");
	vi.setSystemTime(Date.now() + 1000);
	await commands.startProcess(instanceId, "requested_start");
	async function failAndRetry() {
		const failed = await commands.recordWorkerFailure(instanceId, {
			errorCode: "startup_timeout",
			message: "Worker timed out",
		});
		if (!failed.ok || failed.process.currentExecution?.kind !== "worker_start")
			throw new Error("Missing failed worker start");
		const result = await commands.run(RetryStartup, {
			instanceId,
			startRecordId: failed.process.currentExecution.id,
			checklist: true,
		});
		if (!result.ok || !result.data.launchRunId) throw new Error("Retry was not scheduled");
		const start = deps.turnStarts.getById(result.data.startRecordId);
		if (!start) throw new Error("Missing retry start");
		return { start, runId: result.data.launchRunId };
	}
	return { deps, commands, coordinator, instanceId, failAndRetry };
}

describe("startup retry checklists", () => {
	it("tracks each reservation independently after an earlier turn has already started", async () => {
		const { deps, commands, coordinator, instanceId, failAndRetry } = await setupRetry();
		const first = await failAndRetry();
		for (let i = 0; i < 101; i++) deps.events.create({ instanceId, eventType: "unrelated" });
		const pending = coordinator.refresh(instanceId);
		expect(pending).toMatchObject({ id: first.runId, status: "starting" });
		expect(pending?.steps.slice(-4).map((step) => step.status)).toEqual([
			"in_progress",
			"pending",
			"pending",
			"pending",
		]);
		expect(JSON.stringify(pending)).not.toContain(first.start.id);

		const { start, runId } = await failAndRetry();
		expect(coordinator.get(first.runId)).toMatchObject({ status: "failed" });
		const lease = deps.leases.create({
			instanceId,
			turnStartRecordId: start.id,
			workerId: "second-worker",
			state: "busy",
		});
		deps.leases.compareAndSetBootstrapReceipt(lease.id, {
			kind: "automatic",
			startRecordId: start.id,
			workerLeaseId: lease.id,
			receiptEpoch: "epoch",
			readyAt: lease.startedAt,
		});
		expect(coordinator.get(runId)?.steps.at(-1)?.status).toBe("in_progress");
		expect(
			await commands.acceptWorkerTurnStart(instanceId, {
				startRecordId: start.id,
				proposedTurnRecordId: start.proposedTurnRecordId,
				workerLeaseId: lease.id,
			}),
		).toMatchObject({ ok: true });
		expect(coordinator.get(runId)).toMatchObject({ status: "completed" });
		expect(coordinator.get(first.runId)).toMatchObject({ status: "failed" });
	});

	it("cancels the retry checklist if the process is aborted before acceptance", async () => {
		const { commands, coordinator, instanceId, failAndRetry } = await setupRetry();
		const { runId } = await failAndRetry();
		await commands.abortProcess(instanceId);
		await coordinator.reconcileIncomplete();
		expect(coordinator.get(runId)).toMatchObject({ status: "cancelled" });
	});

	it("retains process startup evidence for historical retries without a reservation link", async () => {
		const { deps, coordinator, instanceId } = await setupRetry();
		const run = deps.launchRuns.create({
			launcherId: null,
			origin: "startup_retry",
			retry: { id: "legacy", instanceId },
			steps: initialLaunchSteps("startup_retry"),
		});
		expect(coordinator.get(run.id)).toMatchObject({ status: "completed" });
	});
});

describe("committed launch recovery", () => {
	it("starts the committed process at its explicit entry without repeating process creation", async () => {
		const { deps, coordinator, process, run, launcherResolution, supervisor } = setup();

		await coordinator.reconcileIncomplete();
		await coordinator.reconcileIncomplete();

		expect(deps.processes.listAll()).toHaveLength(1);
		expect(deps.processes.getById(process.id)).toMatchObject({
			selectedTurnId: "requested_start",
			lifecycleStatus: "active",
			currentExecution: { kind: "worker_start" },
		});
		expect(deps.turnStarts.listByInstance(process.id)).toHaveLength(1);
		expect(deps.turnRecords.listByInstance(process.id)).toHaveLength(0);
		expect(deps.events.listByInstance(process.id, 10)).toContainEqual(
			expect.objectContaining({
				eventType: "turn_selected",
				data: expect.objectContaining({ actor: SYSTEM_ACTOR }),
			}),
		);
		expect(deps.launchRuns.getById(run.id)?.steps).toContainEqual(
			expect.objectContaining({ id: "create_process", status: "completed" }),
		);
		expect(deps.launchRuns.getReplay(run.id)).toBeNull();
		expect(launcherResolution).not.toHaveBeenCalled();
		expect(supervisor.spawnCalls).toEqual([process.id]);
	});

	it("keeps an already prepared start when recovery replays after start selection", async () => {
		const { deps, commands, coordinator, process, run, supervisor } = setup();
		expect((await commands.startProcess(process.id, "requested_start")).ok).toBe(true);
		const starts = deps.turnStarts.listByInstance(process.id);

		await coordinator.reconcileIncomplete();

		expect(deps.turnStarts.listByInstance(process.id)).toEqual(starts);
		expect(deps.launchRuns.getReplay(run.id)).toBeNull();
		expect(supervisor.spawnCalls).toEqual([process.id]);
	});

	it("completes a committed launch whose plan intentionally has no initial turn", async () => {
		const { deps, coordinator, process, run } = setup(null);

		await coordinator.reconcileIncomplete();

		expect(deps.processes.getById(process.id)).toEqual(process);
		expect(deps.turnStarts.listByInstance(process.id)).toHaveLength(0);
		expect(deps.launchRuns.getById(run.id)?.status).toBe("completed");
		expect(deps.launchRuns.getReplay(run.id)).toBeNull();
	});

	it("completes startup when the requested initial turn waits for human review", async () => {
		const { deps, coordinator, process, run } = setup("review");

		await coordinator.reconcileIncomplete();

		expect(deps.processes.getById(process.id)).toMatchObject({
			selectedTurnId: "review",
			lifecycleStatus: "waiting",
			currentExecution: null,
		});
		expect(deps.turnStarts.listByInstance(process.id)).toHaveLength(0);
		expect(deps.launchRuns.getById(run.id)?.status).toBe("completed");
		expect(deps.launchRuns.getReplay(run.id)).toBeNull();
	});

	it("does not reactivate an aborted process while waiting for the process lock", async () => {
		const { deps, commands, process, processOperations } = setup();
		let recovery: ReturnType<typeof commands.run> | undefined;
		await processOperations.runExclusive(process.id, async () => {
			recovery = commands.run(StartProcess, {
				instanceId: process.id,
				startTurnId: "requested_start",
				onlyIfUnstarted: true,
			});
			deps.processes.update(process.id, { lifecycleStatus: "aborted" });
		});

		expect(await recovery).toMatchObject({ ok: true });
		expect(deps.processes.getById(process.id)?.lifecycleStatus).toBe("aborted");
		expect(deps.turnStarts.listByInstance(process.id)).toHaveLength(0);
	});
});
