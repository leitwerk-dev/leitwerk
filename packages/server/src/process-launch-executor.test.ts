import { SYSTEM_ACTOR } from "@leitwerk-dev/domain";
import type { ProcessLaunchPlan } from "@leitwerk-dev/process-sdk";
import { describe, expect, it } from "vitest";
import { getDefaultConfig } from "./config/config-loader.js";
import { createExtensionHost } from "./extensions/extension-host.js";
import { planConsumeFutureExecution } from "./future-execution/transition-planner.js";
import { initialLaunchSteps } from "./launch-pipeline.js";
import { commitProcessLaunch, createProcessFromLaunchPlan } from "./process-launch-executor.js";
import { createOwnedTestDeps } from "./test-helpers/owned-test-deps.js";
import { installTestSkill } from "./test-helpers/skill-fixtures.js";

function createTestDeps() {
	return {
		...createOwnedTestDeps(),
		commands: {
			async startProcess() {
				return {
					ok: false as const,
					code: "operation_failed" as const,
					message: "Process operation failed before commit",
					stage: "pre_commit" as const,
				};
			},
		},
	};
}

function createLaunchPlan(): ProcessLaunchPlan {
	return {
		launcherId: "demo.launcher",
		processId: "demo_process",
		processInput: {
			processId: "demo_process",
			selectedTurnId: null,
			lifecycleStatus: "discovered",
			paramsJson: "{}",
			stateJson: "{}",
		},
		projectInputs: [
			{
				key: "app",
				repoLocator: "https://example.com/app.git",
				baseBranch: "main",
				workBranch: "feature/demo",
			},
		],
		startTurnId: null,
	};
}

describe("process launch durable boundary", () => {
	it.each([
		{ processDefaults: undefined, selected: undefined, expected: ["shared"] },
		{ processDefaults: undefined, selected: ["shared", "extra"], expected: ["shared", "extra"] },
		{ processDefaults: ["review"], selected: ["extra"], expected: ["review", "extra"] },
		{ processDefaults: [], selected: ["extra"], expected: ["extra"] },
	])("pins effective defaults for prepared and watcher plans: %j", async ({
		processDefaults,
		selected,
		expected,
	}) => {
		const deps = createTestDeps();
		for (const id of ["shared", "review", "extra"]) installTestSkill(deps, id);
		const config = getDefaultConfig();
		config.default_skills = ["shared", "shared"];
		config.process_configs = {
			demo_process: { default_skills: processDefaults, turn_configs: {} },
		};
		const result = await createProcessFromLaunchPlan(
			{ ...deps, skillDefaults: config },
			{ ...createLaunchPlan(), skillIds: selected },
		);
		if (!result.ok) throw new Error(JSON.stringify(result));
		expect(deps.processSkills.listSelections(result.process.id)).toEqual(
			deps.skills.resolveActive(expected),
		);
		expect(deps.processSkills.listResourceLayers(result.process.id)).toHaveLength(expected.length);
	});

	it("rejects unavailable defaults before creating a process", async () => {
		const deps = createTestDeps();
		installTestSkill(deps, "removed");
		deps.skills.remove("removed");
		const result = await createProcessFromLaunchPlan(
			{ ...deps, skillDefaults: { default_skills: ["removed"] } },
			createLaunchPlan(),
		);
		expect(result).toMatchObject({
			ok: false,
			stage: "pre_commit",
			status: 400,
			body: { error: "Unknown or unavailable skill 'removed'" },
		});
		expect(deps.processes.listAll()).toHaveLength(0);
	});

	it("honors pinned selections, including an empty list, after skills are removed", async () => {
		const deps = createTestDeps();
		const pinned = installTestSkill(deps, "shared");
		deps.skills.remove("shared");
		for (const resourceSelections of [pinned, []]) {
			const result = await createProcessFromLaunchPlan(
				{ ...deps, skillDefaults: { default_skills: ["missing"] } },
				{ ...createLaunchPlan(), skillIds: ["also-missing"] },
				{ resourceSelections },
			);
			if (!result.ok) throw new Error(JSON.stringify(result));
			expect(deps.processSkills.listSelections(result.process.id)).toEqual(resourceSelections);
		}
	});

	it("rejects preview plans before creating durable work", async () => {
		const deps = createTestDeps();
		const plan = { ...createLaunchPlan(), preview: true as const };
		expect(() => commitProcessLaunch(deps, plan)).toThrow("Launcher previews cannot be committed");
		const result = await createProcessFromLaunchPlan(deps, plan);
		expect(result).toMatchObject({ ok: false, stage: "pre_commit" });
		expect(deps.processes.listAll()).toHaveLength(0);
	});

	it("rejects unavailable process runtime requirements before creation", async () => {
		const deps = createTestDeps();
		const result = await createProcessFromLaunchPlan(
			{
				...deps,
				assertRuntimeAvailable: async () => {
					throw new Error("Docker is unavailable");
				},
			},
			createLaunchPlan(),
		);

		expect(result).toMatchObject({
			ok: false,
			stage: "pre_commit",
			status: 503,
			body: { error: "Docker is unavailable" },
		});
		expect(deps.processes.listAll()).toHaveLength(0);
	});

	it("rejects watcher-selected skills that are unknown before creation", async () => {
		const deps = createTestDeps();
		const result = await createProcessFromLaunchPlan(deps, {
			...createLaunchPlan(),
			skillIds: ["missing-skill"],
		});

		expect(result).toMatchObject({
			ok: false,
			stage: "pre_commit",
			status: 400,
			body: { error: "Unknown or unavailable skill 'missing-skill'" },
		});
		expect(deps.processes.listAll()).toHaveLength(0);
	});

	it("commits process and projects in one durable transaction", () => {
		const deps = createTestDeps();
		const launchPlan = createLaunchPlan();

		const commit = commitProcessLaunch(deps, launchPlan);

		expect(deps.processes.getById(commit.process.id)).toEqual(commit.process);
		expect(deps.projects.listByInstance(commit.process.id)).toEqual(commit.projects);
		expect(commit.projects).toEqual([
			expect.objectContaining({
				key: "app",
				repoLocator: "https://example.com/app.git",
				baseBranch: "main",
				workBranch: "feature/demo",
			}),
		]);
	});

	it("commits a derived relation with its child process", async () => {
		const deps = createTestDeps();
		const parent = deps.processes.create({ processId: "parent_process" });

		const result = await createProcessFromLaunchPlan(deps, createLaunchPlan(), {
			relation: {
				parentInstanceId: parent.id,
				purpose: "ticket_creation",
				createdBy: SYSTEM_ACTOR,
			},
		});

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(deps.processRelations.getByChild(result.process.id)).toMatchObject({
			parentInstanceId: parent.id,
			childInstanceId: result.process.id,
			purpose: "ticket_creation",
		});
	});

	it("commits scheduled process creation and occurrence consumption atomically", () => {
		const deps = createTestDeps();
		const execution = deps.futureExecutions.create({
			kind: "launch",
			scheduleKind: "once",
			processId: "demo_process",
			launcherId: "demo.launcher",
			payloadJson: "{}",
			nextRunAt: "2026-04-25T10:00:00.000Z",
		});

		const commit = commitProcessLaunch(
			deps,
			createLaunchPlan(),
			planConsumeFutureExecution(execution),
		);

		expect(deps.processes.getById(commit.process.id)).toEqual(commit.process);
		expect(deps.futureExecutions.getById(execution.id)).toBeNull();
	});

	it("stores the requested first turn and actor with process correlation", () => {
		const deps = createTestDeps();
		const run = deps.launchRuns.create({
			launcherId: "demo.launcher",
			origin: "scheduled",
			steps: initialLaunchSteps(),
		});
		const actor = { id: "operator", kind: "user" as const, provider: null };
		const commit = commitProcessLaunch(
			deps,
			{ ...createLaunchPlan(), startTurnId: "requested_start" },
			undefined,
			[],
			undefined,
			run.id,
			undefined,
			actor,
		);

		expect(deps.launchRuns.getById(run.id)?.instanceId).toBe(commit.process.id);
		expect(deps.launchRuns.getReplay(run.id)).toEqual({
			kind: "committed_start",
			startTurnId: "requested_start",
			actor,
		});
	});

	it("rolls process creation back when the scheduled occurrence is stale", () => {
		const deps = createTestDeps();
		const execution = deps.futureExecutions.create({
			kind: "launch",
			scheduleKind: "once",
			processId: "demo_process",
			launcherId: "demo.launcher",
			payloadJson: "{}",
			nextRunAt: "2026-04-25T10:00:00.000Z",
		});
		const plan = planConsumeFutureExecution(execution);
		const run = deps.launchRuns.create({
			launcherId: "demo.launcher",
			origin: "scheduled",
			steps: initialLaunchSteps(),
		});
		deps.launchRuns.saveReplay(run.id, { original: "uncommitted input" });
		deps.futureExecutions.update(execution.id, {
			nextRunAt: "2026-04-25T11:00:00.000Z",
		});

		expect(() =>
			commitProcessLaunch(deps, createLaunchPlan(), plan, [], undefined, run.id),
		).toThrow("Future execution changed");
		expect(deps.processes.listAll()).toHaveLength(0);
		expect(deps.futureExecutions.getById(execution.id)?.nextRunAt).toBe("2026-04-25T11:00:00.000Z");
		expect(deps.launchRuns.getById(run.id)?.instanceId).toBeNull();
		expect(deps.launchRuns.getReplay(run.id)).toEqual({ original: "uncommitted input" });
	});

	it("persists handoff dedup keys and reuses the claimed process", () => {
		const deps = createTestDeps();
		const launchPlan = {
			...createLaunchPlan(),
			handoffDedupKey: "process-analysis:agt_analysis:local-repo-change",
		};

		const first = commitProcessLaunch(deps, launchPlan);
		const second = commitProcessLaunch(deps, launchPlan);

		expect(first.reused).toBe(false);
		expect(second).toMatchObject({
			process: first.process,
			projects: first.projects,
			reused: true,
		});
		expect(deps.processes.listAll()).toHaveLength(1);
		expect(deps.handoffDedupKeys.getByKey(launchPlan.handoffDedupKey)).toMatchObject({
			instanceId: first.process.id,
		});
	});

	it("reports deduped start failures instead of swallowing them", async () => {
		const deps = createTestDeps();
		const launchPlan = {
			...createLaunchPlan(),
			startTurnId: "run",
			handoffDedupKey: "process-analysis:agt_analysis:local-repo-change",
		};
		commitProcessLaunch(deps, launchPlan);

		const result = await createProcessFromLaunchPlan(deps, launchPlan);

		expect(result).toMatchObject({
			ok: false,
			stage: "post_commit",
			status: 500,
			reused: true,
			body: expect.objectContaining({ code: "operation_failed" }),
		});
		expect(deps.processes.listAll()).toHaveLength(1);
	});

	it("persists launch project metadata as part of project creation", () => {
		const deps = createTestDeps();
		const launchPlan = createLaunchPlan();
		const metadata = {
			externalId: "mr-123",
			externalUrl: "https://codehost.example.com/team/app/-/merge_requests/123",
			metadata: { source: "watcher" },
		};
		const commit = commitProcessLaunch(deps, {
			...launchPlan,
			projectInputs: [{ ...launchPlan.projectInputs[0], ...metadata }],
		});
		expect(commit.projects[0]).toMatchObject(metadata);
		expect(deps.projects.listByInstance(commit.process.id)[0]).toMatchObject(metadata);
	});

	it("notifies once after commit and continues immediate startup after a broadcast failure", async () => {
		const deps = createTestDeps();
		const observed: unknown[] = [];
		deps.broadcaster.broadcast = (frame) => {
			observed.push(frame);
			if (frame.type === "process.created") throw new Error("offline");
		};
		const extensionHost = createExtensionHost();
		extensionHost.on("process_created", ({ instanceId }) => {
			observed.push({
				type: "process_created",
				projects: deps.projects.listByInstance(instanceId),
			});
		});
		const launchPlan = { ...createLaunchPlan(), startTurnId: "run", handoffDedupKey: "test" };
		const launch = () =>
			createProcessFromLaunchPlan(
				{
					...deps,
					extensionHost,
					processTitles: {
						queueProcessTitleGeneration(job) {
							observed.push(job);
						},
						queueFutureExecutionTitleGeneration() {},
					},
					commands: {
						async startProcess(id, selectedTurnId) {
							observed.push({ type: "start", selectedTurnId });
							const process = deps.processes.update(id, {
								selectedTurnId,
								lifecycleStatus: "active",
							});
							if (!process) throw new Error("Missing committed process");
							return { ok: true, process, data: undefined };
						},
					},
				},
				launchPlan,
			);
		const result = await launch();
		if (!result.ok) throw new Error(JSON.stringify(result));
		expect(await launch()).toMatchObject({ ok: true, reused: true });
		const instanceId = result.process.id;
		expect(observed).toMatchObject([
			{ type: "process.created", instanceId },
			{ type: "project.updated", instanceId, payload: { projectId: "app" } },
			{ processId: instanceId, launchPlan },
			{ type: "process_created", projects: result.projects },
			{ type: "start", selectedTurnId: "run" },
		]);
	});

	it("reports internal start failures as post-commit server errors", async () => {
		const deps = createTestDeps();
		const launchPlan = { ...createLaunchPlan(), startTurnId: "run" };

		const result = await createProcessFromLaunchPlan(deps, launchPlan);

		expect(result).toMatchObject({
			ok: false,
			stage: "post_commit",
			status: 500,
			body: expect.objectContaining({ code: "operation_failed" }),
		});
	});

	it("reports the committed process snapshot when start reactions fail", async () => {
		const deps = createTestDeps();
		const launchPlan = { ...createLaunchPlan(), startTurnId: "run" };

		const result = await createProcessFromLaunchPlan(
			{
				...deps,
				commands: {
					async startProcess(instanceId: string) {
						const process = deps.processes.update(instanceId, {
							selectedTurnId: "run",
							lifecycleStatus: "active",
						});
						if (!process) throw new Error("Expected launched process");
						return {
							ok: false as const,
							code: "worker_reconcile_failed",
							message: "Worker reconcile failed",
							stage: "post_commit" as const,
							process,
						};
					},
				},
			},
			launchPlan,
		);

		expect(result).toMatchObject({
			ok: false,
			stage: "post_commit",
			process: {
				selectedTurnId: "run",
				lifecycleStatus: "active",
			},
		});
	});
});
