import { describe, expect, it, onTestFinished, vi } from "vitest";
import { closeDatabase, createInMemoryDatabase } from "./db/database.js";
import { createAllRepos } from "./db/repositories.js";
import { createLaunchPipeline, failLaunchRun, initialLaunchSteps } from "./launch-pipeline.js";
import type { ProcessLaunchPlanExecutor } from "./process-launch-executor.js";
import { createTestLaunchPlan } from "./test-helpers/process-model-fixtures.js";

function unexpectedFailure(error: unknown) {
	return { safeSummary: "The launch could not be completed. Try again.", value: error };
}

function fixture(logger?: { info(message: string): void; warn(message: string): void }) {
	const db = createInMemoryDatabase();
	onTestFinished(() => closeDatabase(db));
	const repos = createAllRepos(db);
	const broadcaster = { sendDurable: vi.fn() };
	const execute = vi.fn<ProcessLaunchPlanExecutor>();
	return {
		repos,
		execute,
		broadcaster,
		pipeline: createLaunchPipeline({
			launchRuns: repos.launchRuns,
			broadcaster,
			logger,
			execute,
		}),
	};
}

function process(repos: ReturnType<typeof createAllRepos>) {
	return repos.processes.create({
		processId: "demo",
		selectedTurnId: null,
		lifecycleStatus: "completed",
	});
}

describe("LaunchPipeline", () => {
	it("treats an empty optional idempotency header as an unkeyed launch", () => {
		const { pipeline } = fixture();
		const request = { launcherId: "demo", origin: "ui", idempotencyKey: "" } as const;
		const first = pipeline.open(request);
		const second = pipeline.open(request);
		expect(second.launchRunId).not.toBe(first.launchRunId);
	});

	it("does not turn a missed progress notification into a failed creation", async () => {
		const { repos, pipeline, execute, broadcaster } = fixture();
		broadcaster.sendDurable.mockImplementation(() => {
			throw new Error("offline");
		});
		const run = pipeline.open({ launcherId: "demo", origin: "ui" });
		const committed = process(repos);
		execute.mockResolvedValue({ ok: true, process: committed, reused: false, projects: [] });
		const result = await pipeline.run(run.launchRunId, {
			async resolve() {
				return { kind: "resolved", value: {} };
			},
			async prepare() {
				return { ok: true, value: { launchPlan: createTestLaunchPlan({ startTurnId: null }) } };
			},
			unexpectedFailure,
		});
		expect(result).toMatchObject({ kind: "executed", outcome: { process: { id: committed.id } } });
		expect(repos.launchRuns.getById(run.launchRunId)).toMatchObject({ status: "completed" });
	});

	it("forces a terminal step to failed when startup failure is observed", () => {
		const run = {
			id: "launch-1",
			launcherId: "demo.ui",
			origin: "ui" as const,
			instanceId: null,
			status: "starting" as const,
			steps: initialLaunchSteps().map((step) =>
				step.id === "start_worker" ? { ...step, status: "completed" as const } : step,
			),
			createdAt: "2026-01-01T00:00:00.000Z",
			updatedAt: "2026-01-01T00:00:00.000Z",
			completedAt: null,
			revision: 1,
		};

		const failed = failLaunchRun(run, "start_worker", "Worker startup failed.");

		expect(failed.status).toBe("failed");
		expect(failed.steps.find((step) => step.id === "start_worker")).toMatchObject({
			status: "failed",
			safeSummary: "Worker startup failed.",
		});
	});

	it("opens idempotently and runs ordered preparation before commit", async () => {
		const { pipeline, repos, broadcaster, execute } = fixture();
		const first = pipeline.open({
			launcherId: "demo.ui",
			idempotencyKey: "launch:1",
			origin: "ui",
		});
		const second = pipeline.open({
			launcherId: "demo.ui",
			idempotencyKey: "launch:1",
			origin: "ui",
		});
		const calls: string[] = [];
		execute.mockImplementationOnce(async () => {
			calls.push("commit");
			return { ok: true, process: process(repos), reused: false, projects: [] };
		});
		const result = await pipeline.run(first.launchRunId, {
			async resolve() {
				calls.push("resolve");
				return { kind: "resolved" as const, value: {} };
			},
			preparationChecks() {
				return [
					{
						id: "access",
						label: "Check access",
						async run() {
							calls.push("check");
						},
					},
				];
			},
			async prepare() {
				calls.push("prepare");
				return {
					ok: true as const,
					value: { launchPlan: createTestLaunchPlan({ startTurnId: null }) },
				};
			},
			unexpectedFailure,
		});

		expect(second).toMatchObject({
			launchRunId: first.launchRunId,
			existing: { id: first.launchRunId, status: "preparing" },
		});
		expect(calls).toEqual(["resolve", "check", "prepare", "commit"]);
		expect(result).toMatchObject({ kind: "executed", outcome: { ok: true } });
		expect(repos.launchRuns.getById(first.launchRunId)).toMatchObject({
			status: "completed",
			steps: expect.arrayContaining([
				expect.objectContaining({ id: "check:access", status: "completed" }),
				expect.objectContaining({ id: "create_process", status: "completed" }),
			]),
		});
		if (result.kind !== "executed" || !result.outcome.ok)
			throw new Error("Expected committed process");
		expect(broadcaster.sendDurable).toHaveBeenLastCalledWith(
			"launch.updated",
			{ launchRunId: first.launchRunId, instanceId: result.outcome.process.id },
			result.outcome.process.id,
		);
	});

	it("retains a committed process when its reaction fails", async () => {
		const { pipeline, repos, execute } = fixture();
		const opened = pipeline.open({ launcherId: "demo.ui", origin: "ui" });
		const committed = process(repos);
		execute.mockResolvedValueOnce({
			ok: false,
			stage: "post_commit",
			status: 500,
			body: { error: "Worker startup failed." },
			process: committed,
			reused: false,
			projects: [],
		});
		const result = await pipeline.run(opened.launchRunId, {
			async resolve() {
				return { kind: "resolved" as const, value: {} };
			},
			async prepare() {
				return {
					ok: true as const,
					value: { launchPlan: createTestLaunchPlan({ startTurnId: "start" }) },
				};
			},
			unexpectedFailure,
		});

		expect(result).toMatchObject({
			kind: "executed",
			outcome: { ok: false, stage: "post_commit", process: { id: committed.id } },
		});
		expect(repos.launchRuns.getById(opened.launchRunId)).toMatchObject({
			instanceId: committed.id,
			status: "failed",
			steps: expect.arrayContaining([
				expect.objectContaining({
					id: "start_worker",
					status: "failed",
					safeSummary: expect.stringContaining("worker could not be started"),
				}),
			]),
		});
	});

	it("logs unexpected preparation failures with a correlation id, not exception secrets", async () => {
		const logs: string[] = [];
		const { pipeline, repos, execute } = fixture({
			info() {},
			warn: (message) => logs.push(message),
		});
		const opened = pipeline.open({ launcherId: "demo.ui", origin: "ui" });
		const prepare = vi.fn();

		await pipeline.run(opened.launchRunId, {
			async resolve() {
				return { kind: "resolved" as const, value: {} };
			},
			preparationChecks: () => [
				{
					id: "access",
					label: "Verify access",
					async run() {
						throw new Error("token=secret-canary");
					},
				},
			],
			prepare,
			unexpectedFailure,
		});
		const run = repos.launchRuns.getById(opened.launchRunId);
		expect(run).toMatchObject({ status: "failed", instanceId: null });
		expect(logs).toEqual([expect.stringContaining(`correlationId=${opened.launchRunId}`)]);
		expect(JSON.stringify({ run, logs })).not.toContain("secret-canary");
		expect(prepare).not.toHaveBeenCalled();
		expect(execute).not.toHaveBeenCalled();
	});

	it("maps an unexpected stage exception to the active checklist step", async () => {
		const { pipeline, repos, execute } = fixture();
		const opened = pipeline.open({ launcherId: "demo.ui", origin: "ui" });
		const result = await pipeline.run(opened.launchRunId, {
			async resolve() {
				return { kind: "resolved" as const, value: {} };
			},
			async prepare() {
				throw new Error("secret backend detail");
			},
			unexpectedFailure,
		});

		expect(result.kind).toBe("failed");
		expect(execute).not.toHaveBeenCalled();
		expect(repos.launchRuns.getById(opened.launchRunId)).toMatchObject({
			status: "failed",
			steps: expect.arrayContaining([
				expect.objectContaining({
					id: "resolve_models_skills",
					status: "failed",
					safeSummary: "The launch could not be completed. Try again.",
				}),
			]),
		});
	});
});
