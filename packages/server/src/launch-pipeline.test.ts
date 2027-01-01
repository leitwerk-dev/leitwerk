import { describe, expect, it, onTestFinished, vi } from "vitest";
import { closeDatabase, createInMemoryDatabase } from "./db/database.js";
import { createAllRepos } from "./db/repositories.js";
import {
	completeCommittedLaunch,
	createLaunchPipeline,
	failLaunchRun,
	initialLaunchSteps,
} from "./launch-pipeline.js";

function fixture(logger?: { info(message: string): void; warn(message: string): void }) {
	const db = createInMemoryDatabase();
	onTestFinished(() => closeDatabase(db));
	const repos = createAllRepos(db);
	const broadcaster = { sendDurable: vi.fn() } as never;
	return {
		repos,
		broadcaster,
		pipeline: createLaunchPipeline({ launchRuns: repos.launchRuns, broadcaster, logger }),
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

	it("preserves an already-failed startup step when commit returns a reaction error", () => {
		const { repos } = fixture();
		const committed = process(repos);
		const alreadyFailed = failLaunchRun(
			{
				id: "launch-2",
				launcherId: "demo.ui",
				origin: "ui" as const,
				instanceId: committed.id,
				status: "starting" as const,
				steps: initialLaunchSteps().map((step) =>
					step.id === "start_worker" ? { ...step, status: "completed" as const } : step,
				),
				createdAt: "2026-01-01T00:00:00.000Z",
				updatedAt: "2026-01-01T00:00:00.000Z",
				completedAt: null,
				revision: 1,
			},
			"connect_worker",
			"Worker could not be started.",
		);

		const result = completeCommittedLaunch(
			alreadyFailed,
			committed,
			"start",
			false,
			"Reaction error.",
		);

		expect(result.status).toBe("failed");
		expect(result.instanceId).toBe(committed.id);
		expect(result.steps.filter((step) => step.status === "failed")).toMatchObject([
			{ id: "connect_worker", safeSummary: "Worker could not be started." },
		]);
		expect(result.steps.find((step) => step.id === "start_worker")?.status).toBe("completed");
	});

	it("opens idempotently and runs ordered preparation before commit", async () => {
		const { pipeline, repos, broadcaster } = fixture();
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
				return { ok: true as const, value: {} };
			},
			async commit() {
				calls.push("commit");
				return {
					kind: "committed" as const,
					result: "created",
					process: process(repos),
					startTurnId: null,
					reused: false,
				};
			},
		});

		expect(second).toEqual({ launchRunId: first.launchRunId, existing: true });
		expect(calls).toEqual(["resolve", "check", "prepare", "commit"]);
		expect(result).toMatchObject({ kind: "committed", result: "created" });
		expect(repos.launchRuns.getById(first.launchRunId)).toMatchObject({
			status: "completed",
			steps: expect.arrayContaining([
				expect.objectContaining({ id: "check:access", status: "completed" }),
				expect.objectContaining({ id: "create_process", status: "completed" }),
			]),
		});
		if (result.kind !== "committed") throw new Error("Expected committed process");
		expect(broadcaster.sendDurable).toHaveBeenLastCalledWith(
			"launch.updated",
			{ launchRunId: first.launchRunId, instanceId: result.process.id },
			result.process.id,
		);
	});

	it("retains a committed process when its reaction fails", async () => {
		const { pipeline, repos } = fixture();
		const opened = pipeline.open({ launcherId: "demo.ui", origin: "ui" });
		const committed = process(repos);
		const result = await pipeline.run(opened.launchRunId, {
			async resolve() {
				return { kind: "resolved" as const, value: {} };
			},
			async prepare() {
				return { ok: true as const, value: {} };
			},
			async commit() {
				return {
					kind: "committed_with_reaction_error" as const,
					result: "reaction_failed",
					process: committed,
					startTurnId: "start",
					safeSummary: "Worker startup failed.",
				};
			},
		});

		expect(result).toMatchObject({
			kind: "committed_with_reaction_error",
			process: { id: committed.id },
		});
		expect(repos.launchRuns.getById(opened.launchRunId)).toMatchObject({
			instanceId: committed.id,
			status: "failed",
			steps: expect.arrayContaining([
				expect.objectContaining({
					id: "start_worker",
					status: "failed",
					safeSummary: "Worker startup failed.",
				}),
			]),
		});
	});

	it("logs unexpected preparation failures with a correlation id, not exception secrets", async () => {
		const logs: string[] = [];
		const { pipeline, repos } = fixture({ info() {}, warn: (message) => logs.push(message) });
		const opened = pipeline.open({ launcherId: "demo.ui", origin: "ui" });
		const prepare = vi.fn();
		const commit = vi.fn();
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
			commit,
		});
		const run = repos.launchRuns.getById(opened.launchRunId);
		expect(run).toMatchObject({ status: "failed", instanceId: null });
		expect(logs).toEqual([expect.stringContaining(`correlationId=${opened.launchRunId}`)]);
		expect(JSON.stringify({ run, logs })).not.toContain("secret-canary");
		expect(prepare).not.toHaveBeenCalled();
		expect(commit).not.toHaveBeenCalled();
	});

	it("maps an unexpected stage exception to the active checklist step", async () => {
		const { pipeline, repos } = fixture();
		const opened = pipeline.open({ launcherId: "demo.ui", origin: "ui" });
		const result = await pipeline.run(opened.launchRunId, {
			async resolve() {
				return { kind: "resolved" as const, value: {} };
			},
			async prepare() {
				throw new Error("secret backend detail");
			},
			async commit() {
				throw new Error("unreachable");
			},
		});

		expect(result.kind).toBe("failed");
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
