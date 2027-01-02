import { ADMIN_ACTOR, type LaunchRun, SYSTEM_ACTOR } from "@leitwerk-dev/domain";
import { type ProcessLaunchPlan, SafeLaunchPreparationError } from "@leitwerk-dev/process-sdk";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { closeDatabase, createInMemoryDatabase } from "./db/database.js";
import { createAllRepos } from "./db/repositories.js";
import { createExtensionHost } from "./extensions/extension-host.js";
import { createLaunchCoordinator } from "./launch-coordinator.js";
import { createLaunchPipeline, initialLaunchSteps } from "./launch-pipeline.js";
import { createProcessEngine } from "./process-engine/engine.js";
import {
	createProcessFromLaunchPlan,
	type ProcessLaunchPlanExecutor,
} from "./process-launch-executor.js";
import { createProcessOperationCoordinator } from "./process-operation-coordinator.js";
import { createDefaultTestProcessGraphRegistry } from "./test-helpers/process-fixtures.js";
import { createTestLaunchPlan } from "./test-helpers/process-model-fixtures.js";
import { installTestSkill } from "./test-helpers/skill-fixtures.js";

const startupSteps = initialLaunchSteps()
	.filter(
		(step) => !["validate_request", "resolve_models_skills", "create_process"].includes(step.id),
	)
	.map((step) => ({
		...step,
		status: (["start_worker", "connect_worker"].includes(step.id) ? "completed" : "in_progress") as
			| "completed"
			| "in_progress",
	}));

function expectLaunchStep(
	run: LaunchRun | null | undefined,
	id: string,
	status: string,
	safeSummary?: unknown,
) {
	expect(run?.steps.find((step) => step.id === id)).toMatchObject({
		status,
		...(safeSummary !== undefined ? { safeSummary } : {}),
	});
}

function launchExecutor(processLaunches: Record<string, unknown>): ProcessLaunchPlanExecutor {
	return (launchPlan, opts) => {
		const executor = processLaunches.createProcessFromLaunchPlan as
			| ProcessLaunchPlanExecutor
			| undefined;
		if (!executor) throw new Error("createProcessFromLaunchPlan test double is not configured");
		return executor(launchPlan, opts);
	};
}

function createCoordinatorHarness(
	input: {
		resolve?: () => Promise<unknown>;
		checks?: readonly unknown[];
		prepareLaunchPlan?: (launchPlan: ProcessLaunchPlan) => unknown;
		createProcessFromLaunchPlan?: ProcessLaunchPlanExecutor;
		processLaunches?: Record<string, unknown>;
	} = {},
) {
	const db = createInMemoryDatabase();
	onTestFinished(() => closeDatabase(db));
	const repos = createAllRepos(db);
	const broadcaster = { sendDurable: vi.fn() } as never;
	const resolvedLauncher = {
		processId: "demo",
		launcherId: "demo.ui",
		launchConfig: { processId: "demo", params: {} },
		launchPlan: createTestLaunchPlan({
			processId: "demo",
			launcherId: "demo.ui",
			processInput: {
				processId: "demo",
				selectedTurnId: null,
				paramsJson: "{}",
				stateJson: "{}",
				metadata: { existing: true },
			},
			startTurnId: null,
		}),
	};
	const prepareLaunchPlan = vi.fn(
		input.prepareLaunchPlan ??
			((launchPlan: ProcessLaunchPlan) => ({
				ok: true as const,
				launchPlan,
				modelConfig: {},
				warnings: [],
			})),
	);
	const processLaunches = input.processLaunches ?? {};
	const defaultCreateProcess: ProcessLaunchPlanExecutor = async (launchPlan, opts) => {
		const configured = processLaunches.createProcessFromLaunchPlan as
			| ProcessLaunchPlanExecutor
			| undefined;
		if (configured) return configured(launchPlan, opts);
		if (input.createProcessFromLaunchPlan)
			return input.createProcessFromLaunchPlan(launchPlan, opts);
		const process = repos.processes.create({ processId: "demo" });
		return { ok: true as const, process, projects: [], reused: false };
	};
	const createProcess = vi.fn(defaultCreateProcess);
	const coordinator = createLaunchCoordinator({
		...repos,
		commands: { run: vi.fn() } as never,
		launcherService: {
			resolveUiLauncher: input.resolve ?? (async () => ({ ok: true, launcher: resolvedLauncher })),
			resolvePreparationChecks: () => input.checks ?? [],
		} as never,
		processModelPolicy: {
			prepareLaunchPlan: prepareLaunchPlan as never,
			project: () => ({ turns: [] }) as never,
		},
		modelStatusCache: {
			snapshot: () => ({
				revision: 1,
				capturedAt: "2026-01-01T00:00:00.000Z",
				availabilityTransitions: [],
				profiles: [],
			}),
		},
		launchPipeline: createLaunchPipeline({
			launchRuns: repos.launchRuns,
			broadcaster,
			execute: (plan, opts) => createProcess(plan, opts),
		}),
	});
	const request = {
		launcherId: "demo.ui",
		idempotencyKey: `ui-test:${crypto.randomUUID()}`,
		request: {
			title: null,
			titleProvided: false,
			launcherInput: {},
			launcherInputProvided: true,
			modelConfig: {},
			modelConfigProvided: false,
			schedule: { mode: "now" as const },
			scheduleProvided: true,
		},
		actor: SYSTEM_ACTOR,
	};
	return {
		coordinator,
		createProcessFromLaunchPlan: createProcess,
		prepareLaunchPlan,
		repos,
		request,
		processLaunches,
		run: () => repos.launchRuns.getByIdempotencyKey(request.idempotencyKey),
		runProgrammatic: () =>
			coordinator.startProgrammatic(
				{ launcherId: request.launcherId, launcherInput: request.request.launcherInput },
				{ idempotencyKey: request.idempotencyKey, actor: request.actor },
			),
	};
}

function createWatcherHarness(
	overrides: {
		prepareLaunchPlan?: (launchPlan: ProcessLaunchPlan, opts?: unknown) => unknown;
		processLaunches?: Record<string, unknown>;
	} = {},
) {
	const db = createInMemoryDatabase();
	onTestFinished(() => closeDatabase(db));
	const repos = createAllRepos(db);
	const process = repos.processes.create({
		processId: "demo",
		selectedTurnId: "start",
		lifecycleStatus: "active",
	});
	repos.leases.create({ instanceId: process.id, workerId: "wrk_current", state: "spawning" });
	const created = repos.launchRuns.create({
		launcherId: "demo.ui",
		origin: "ui",
		steps: startupSteps,
	});
	repos.launchRuns.update(created.id, (run) => ({
		...run,
		instanceId: process.id,
		status: "starting",
	}));
	const broadcaster = { sendDurable: vi.fn() } as never;
	const processModelPolicy = {
		prepareLaunchPlan:
			overrides.prepareLaunchPlan ??
			((launchPlan: ProcessLaunchPlan) => ({
				ok: true as const,
				launchPlan,
				modelConfig: {},
				warnings: [],
			})),
		project: () => ({ turns: [] }),
	};
	const processLaunches = (overrides.processLaunches ?? {}) as Record<string, unknown>;
	const coordinator = createLaunchCoordinator({
		...repos,
		commands: { run: vi.fn() } as never,
		launcherService: {} as never,
		processModelPolicy: processModelPolicy as never,
		modelStatusCache: {
			snapshot: () => ({
				revision: 1,
				capturedAt: "2026-01-01T00:00:00.000Z",
				availabilityTransitions: [],
				profiles: [],
			}),
		},
		launchPipeline: createLaunchPipeline({
			launchRuns: repos.launchRuns,
			broadcaster,
			execute: (plan, opts) => launchExecutor(processLaunches)(plan, opts),
		}),
	});
	const run = () => repos.launchRuns.getById(created.id) as LaunchRun;
	return { broadcaster, coordinator, process, repos, run, processModelPolicy, processLaunches };
}

describe("LaunchCoordinator prepared-plan admission", () => {
	it("creates one durable run for idempotent prepared-plan launches", async () => {
		const harness = createCoordinatorHarness();
		const launchPlan: ProcessLaunchPlan = {
			launcherId: "ticket:tracker_create",
			processId: "ticket_process",
			processInput: {
				processId: "ticket_process",
				selectedTurnId: null,
				lifecycleStatus: "discovered",
				paramsJson: "{}",
				stateJson: "{}",
			},
			projectInputs: [],
			startTurnId: "draft",
		};
		const createProcessFromLaunchPlan = vi.fn(async () => ({
			ok: true as const,
			process: harness.repos.processes.create({ processId: "ticket_process" }),
			projects: [],
			reused: false,
		}));
		Object.assign(harness.processLaunches, { createProcessFromLaunchPlan });
		const request = {
			launchPlan,
			idempotencyKey: "ticket:request-1",
			actor: SYSTEM_ACTOR,
			origin: "ui" as const,
			relation: {
				parentInstanceId: "parent-1",
				purpose: "ticket_creation",
				createdBy: SYSTEM_ACTOR,
			},
		};

		const first = await harness.coordinator.startPreparedPlan(request);
		const second = await harness.coordinator.startPreparedPlan(request);

		expect(second).toEqual(first);
		expect(createProcessFromLaunchPlan).toHaveBeenCalledTimes(1);
		expect(createProcessFromLaunchPlan).toHaveBeenCalledWith(
			launchPlan,
			expect.objectContaining({ launchRunId: first.launchRunId, relation: request.relation }),
		);
		expect(harness.repos.launchRuns.getById(first.launchRunId)).toMatchObject({
			instanceId: first.process?.id,
			status: "starting",
		});
	});
});

describe("LaunchCoordinator UI adapter failures", () => {
	it("stops after a safe preparation-check failure", async () => {
		const harness = createCoordinatorHarness({
			checks: [
				{
					id: "repository_access",
					label: "Check repository access",
					async run() {
						throw new SafeLaunchPreparationError(
							"access denied",
							"Authorize repository access, then retry.",
						);
					},
				},
			],
		});

		const result = await harness.runProgrammatic();

		expect(result).toMatchObject({ process: null, error: "Launch preparation failed" });
		expect(harness.prepareLaunchPlan).not.toHaveBeenCalled();
		expect(harness.run()).toMatchObject({ status: "failed" });
		expectLaunchStep(
			harness.run(),
			"check:repository_access",
			"failed",
			"Authorize repository access, then retry.",
		);
	});

	it.each([
		{
			name: "launcher resolution",
			overrides: {
				resolve: async () => ({
					ok: false,
					errors: [{ code: "invalid_input", message: "Repository is required" }],
				}),
			},
			error: "Repository is required",
			step: "validate_request",
		},
		{
			name: "launch preparation",
			overrides: {
				prepareLaunchPlan: (launchPlan: ProcessLaunchPlan) => ({
					ok: false,
					launchPlan,
					modelConfig: {},
					errors: [{ code: "invalid_model_config", message: "Model unavailable" }],
				}),
			},
			error: "Model unavailable",
			step: "resolve_models_skills",
		},
		{
			name: "pre-commit creation",
			overrides: {
				createProcessFromLaunchPlan: async () => ({
					ok: false as const,
					stage: "pre_commit" as const,
					status: 500,
					body: { error: "Database unavailable" },
				}),
			},
			error: "Database unavailable",
			step: "create_process",
		},
	])("records $name failures at the active step", async ({ overrides, error, step }) => {
		const harness = createCoordinatorHarness(overrides);
		expect(await harness.runProgrammatic()).toMatchObject({ process: null, error });
		expect(harness.repos.processes.listAll()).toHaveLength(0);
		expect(harness.run()).toMatchObject({ instanceId: null, status: "failed" });
		expectLaunchStep(harness.run(), step, "failed");
	});
});

describe("LaunchCoordinator programmatic admission", () => {
	it.each([
		{ actor: undefined, expected: SYSTEM_ACTOR },
		{ actor: ADMIN_ACTOR, expected: ADMIN_ACTOR },
	])("creates one durable run with trusted metadata for $expected.kind", async ({
		actor,
		expected,
	}) => {
		const harness = createCoordinatorHarness();
		const request = {
			launcherId: "demo.ui",
			launcherInput: { prompt: "hello" },
			processMetadata: { delivery: { channelId: "channel-1", threadId: 7 } },
		};
		const opts = { idempotencyKey: "programmatic:channel-1:7:submission", actor };

		const first = await harness.coordinator.startProgrammatic(request, opts);
		const second = await harness.coordinator.startProgrammatic(request, opts);

		expect(first.process).not.toBeNull();
		expect(second).toMatchObject({ launchRunId: first.launchRunId, process: first.process });
		expect(harness.repos.launchRuns.getById(first.launchRunId)).toMatchObject({
			origin: "programmatic",
			instanceId: first.process?.id,
		});
		expect(harness.prepareLaunchPlan).toHaveBeenCalledOnce();
		expect(harness.createProcessFromLaunchPlan).toHaveBeenCalledWith(
			expect.objectContaining({
				processInput: expect.objectContaining({
					metadata: {
						existing: true,
						delivery: { channelId: "channel-1", threadId: 7 },
					},
				}),
			}),
			expect.objectContaining({ launchRunId: first.launchRunId, actor: expected }),
		);
	});

	it("pins defaults, emits process_created, and records recent values on immediate launch", async () => {
		const db = createInMemoryDatabase();
		onTestFinished(() => closeDatabase(db));
		const repos = createAllRepos(db);
		const broadcaster = { sendDurable: vi.fn() } as never;
		const processGraphs = createDefaultTestProcessGraphRegistry();
		const commands = createProcessEngine({
			...repos,
			broadcaster,
			processOperations: createProcessOperationCoordinator(),
			getSupervisor: () => undefined,
			processGraphs,
		});
		const emittedEvents: unknown[] = [];
		const extensionHost = createExtensionHost();
		extensionHost.on("process_created", (payload) => {
			emittedEvents.push(payload);
		});
		const recorded: Array<{ launcherId: string; launcherInput: Record<string, unknown> }> = [];
		const pinned = installTestSkill(repos, "shared");
		const coordinator = createLaunchCoordinator({
			...repos,
			skillDefaults: { default_skills: ["shared"] },
			commands,
			launcherService: {
				resolveUiLauncher: async () => ({
					ok: true,
					launcher: {
						processId: "ticket_issue_process",
						launcherId: "demo.ui",
						launchConfig: { processId: "ticket_issue_process", params: {} },
						launchPlan: createTestLaunchPlan({
							launcherId: "demo.ui",
							processId: "ticket_issue_process",
							startTurnId: null,
							processInput: {
								processId: "ticket_issue_process",
								selectedTurnId: null,
								paramsJson: "{}",
								stateJson: "{}",
							},
						}),
					},
				}),
			} as never,
			processModelPolicy: {
				prepareLaunchPlan: (launchPlan: ProcessLaunchPlan) =>
					({ ok: true, launchPlan, modelConfig: {}, warnings: [] }) as never,
				project: () => ({ turns: [] }) as never,
			},
			modelStatusCache: {
				snapshot: () => ({
					revision: 1,
					capturedAt: "2026-01-01T00:00:00.000Z",
					availabilityTransitions: [],
					profiles: [],
				}),
			},
			launcherRecentValues: {
				list: () => ({}),
				record: (launcherId, launcherInput) => recorded.push({ launcherId, launcherInput }),
			},
			launchPipeline: createLaunchPipeline({
				launchRuns: repos.launchRuns,
				broadcaster,
				execute: createProcessFromLaunchPlan.bind(null, {
					...repos,
					broadcaster,
					commands,
					extensionHost,
				}),
			}),
		});

		const result = await coordinator.startProgrammatic(
			{ launcherId: "demo.ui", launcherInput: { repoLocator: "/tmp/repo" } },
			{ idempotencyKey: "programmatic:direct-now", actor: SYSTEM_ACTOR },
		);

		expect(result.error).toBeNull();
		expect(result.process).not.toBeNull();
		if (!result.process) throw new Error("Expected immediate launched process");
		expect(repos.processSkills.listSelections(result.process.id)).toEqual(pinned);
		expect(emittedEvents).toMatchObject([{ process: { id: result.process.id } }]);
		expect(recorded).toEqual([
			{ launcherId: "demo.ui", launcherInput: { repoLocator: "/tmp/repo" } },
		]);
	});
});

describe("LaunchCoordinator reconciliation", () => {
	it("resumes a pre-commit UI launch from its server-private replay", async () => {
		let harness!: ReturnType<typeof createCoordinatorHarness>;
		harness = createCoordinatorHarness({
			createProcessFromLaunchPlan: async () => ({
				ok: true as const,
				process: harness.repos.processes.create({
					processId: "demo",
					selectedTurnId: null,
					lifecycleStatus: "completed",
				}),
				projects: [],
				reused: false,
			}),
		});
		const run = harness.repos.launchRuns.create({
			launcherId: "demo.ui",
			origin: "ui",
			steps: initialLaunchSteps().map((step) =>
				step.id === "validate_request" ? { ...step, status: "in_progress" } : step,
			),
		});
		harness.repos.launchRuns.saveReplay(run.id, harness.request);

		await harness.coordinator.reconcileIncomplete();

		expect(harness.createProcessFromLaunchPlan).toHaveBeenCalledOnce();
		expect(harness.repos.processes.listAll()).toHaveLength(1);
		expect(harness.repos.launchRuns.getById(run.id)).toMatchObject({
			instanceId: harness.repos.processes.listAll()[0]?.id,
			status: "completed",
		});
		expect(harness.repos.launchRuns.getReplay(run.id)).toBeNull();
	});

	it("does not replay process creation after a correlated commit", async () => {
		const harness = createCoordinatorHarness();
		const process = harness.repos.processes.create({ processId: "demo" });
		const run = harness.repos.launchRuns.create({
			launcherId: "demo.ui",
			idempotencyKey: "ui:committed-before-restart",
			origin: "ui",
			steps: initialLaunchSteps(),
		});
		harness.repos.launchRuns.update(run.id, (run) => ({
			...run,
			instanceId: process.id,
			status: "process_created",
		}));
		harness.repos.launchRuns.saveReplay(run.id, harness.request);

		await harness.coordinator.reconcileIncomplete();

		expect(harness.createProcessFromLaunchPlan).not.toHaveBeenCalled();
		expect(harness.repos.processes.listAll()).toEqual([
			expect.objectContaining({ id: process.id }),
		]);
		expect(harness.repos.launchRuns.getById(run.id)).toMatchObject({
			instanceId: process.id,
		});
	});

	it.each([
		undefined,
		"ticket-model",
	])("validates event model %s ahead of inherited watcher defaults", async (eventProfile) => {
		const prepareLaunchPlan = vi.fn(() => ({ ok: false, errors: [] }));
		const { coordinator } = createWatcherHarness({ prepareLaunchPlan });
		await coordinator.startWatcher(
			{
				processId: "demo",
				watcherId: "issues",
				launchModelConfig: {
					defaultModelProfileId: "watcher-default",
					turnConfigs: { repair: { modelProfileId: "repair-model" } },
				},
				resolveLaunchAttempt: async () => ({
					launchConfig: { params: {}, defaultModelProfileId: eventProfile },
					launchPlan: { processId: "demo", processInput: {} },
					preparationChecks: [],
				}),
			} as never,
			{},
			{ idempotencyKey: "watcher:model", actor: SYSTEM_ACTOR },
		);
		expect(prepareLaunchPlan).toHaveBeenCalledWith(expect.anything(), {
			modelConfig: {
				defaultModelProfileId: eventProfile ?? "watcher-default",
				turnConfigs: { repair: { modelProfileId: "repair-model" } },
			},
			invalidModelConfig: "retain",
		});
	});

	it("retains safe watcher remediation without committing a process", async () => {
		const createProcess = vi.fn();
		const { coordinator } = createWatcherHarness({
			prepareLaunchPlan: vi.fn(),
			processLaunches: {
				createProcessFromLaunchPlan: createProcess,
			},
		});
		const result = await coordinator.startWatcher(
			{
				processId: "demo",
				watcherId: "issues",
				launchModelConfig: {},
				resolveLaunchAttempt: async () => ({
					launchConfig: { params: {} },
					launchPlan: { processId: "demo", processInput: {} },
					preparationChecks: [
						{
							id: "access",
							label: "Check access",
							async run() {
								throw new SafeLaunchPreparationError(
									"access failed",
									"Authorize repository access, then retry.",
								);
							},
						},
					],
				}),
			} as never,
			{},
			{ idempotencyKey: "watcher:demo:1", actor: SYSTEM_ACTOR },
		);

		expect(result).toMatchObject({
			process: null,
			error: "Authorize repository access, then retry.",
		});
		expect(createProcess).not.toHaveBeenCalled();
	});

	it.each([
		false,
		true,
	])("reports whether post-commit startup failure reused a process (%s)", async (reused) => {
		const { coordinator, process, processModelPolicy, processLaunches } = createWatcherHarness();
		processModelPolicy.prepareLaunchPlan = (launchPlan: ProcessLaunchPlan) => ({
			ok: true,
			launchPlan,
		});
		processLaunches.createProcessFromLaunchPlan = async () => ({
			ok: false,
			stage: "post_commit",
			status: 503,
			body: {},
			process,
			projects: [],
			reused,
		});
		const result = await coordinator.startWatcher(
			{
				processId: "demo",
				watcherId: "issues",
				launchModelConfig: {},
				resolveLaunchAttempt: async () => ({
					launchConfig: { params: {} },
					launchPlan: { processId: "demo", processInput: {}, startTurnId: "start" },
					preparationChecks: [],
				}),
			} as never,
			{},
			{ idempotencyKey: "watcher:demo:post-commit", actor: SYSTEM_ACTOR },
		);
		expect(result).toMatchObject({
			process: { id: process.id },
			committedNewProcess: !reused,
			error: expect.stringContaining("worker could not be started"),
		});
	});

	it("keeps the stable watcher key and cancels deduplicated startup progress", async () => {
		const { coordinator, process, repos, processModelPolicy, processLaunches } =
			createWatcherHarness();
		const failed = repos.launchRuns.create({
			launcherId: "demo.issues",
			idempotencyKey: "watcher:demo:retry",
			origin: "watcher",
			steps: startupSteps,
		});
		repos.launchRuns.update(failed.id, (run) => ({
			...run,
			status: "failed",
			completedAt: new Date().toISOString(),
		}));
		vi.spyOn(repos.turnRecords, "listByInstance").mockReturnValue([{} as never]);
		const createProcess = vi.fn(async () => ({
			ok: true as const,
			process,
			projects: [],
			reused: true,
		}));
		const watcher = {
			processId: "demo",
			watcherId: "issues",
			launchModelConfig: {},
			resolveLaunchAttempt: async () => ({
				launchConfig: { params: {} },
				launchPlan: { processId: "demo", processInput: {}, startTurnId: "start" },
				preparationChecks: [],
			}),
		} as never;
		const services = {
			processModelPolicy: {
				prepareLaunchPlan: vi.fn((launchPlan) => ({ ok: true, launchPlan })),
			},
			processLaunches: {
				createProcessFromLaunchPlan: createProcess,
			},
		};
		const request = { idempotencyKey: "watcher:demo:retry" };

		Object.assign(processModelPolicy, services.processModelPolicy);
		Object.assign(processLaunches, services.processLaunches);
		const retried = await coordinator.startWatcher(watcher, {}, request);
		const replayed = await coordinator.startWatcher(watcher, {}, request);

		expect(replayed.launchRunId).toBe(retried.launchRunId);
		expect(createProcess).toHaveBeenCalledExactlyOnceWith(
			expect.anything(),
			expect.objectContaining({ actor: SYSTEM_ACTOR }),
		);
		expect(repos.launchRuns.getByIdempotencyKey(request.idempotencyKey)).toMatchObject({
			id: retried.launchRunId,
			instanceId: process.id,
			status: "cancelled",
		});
		expect(repos.launchRuns.getById(failed.id)).toMatchObject({ status: "failed" });
		expect(
			repos.launchRuns
				.getById(retried.launchRunId)
				?.steps.filter((item) => item.id.startsWith("start_") || item.id === "connect_worker"),
		).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ id: "start_worker", status: "pending" }),
				expect.objectContaining({ id: "connect_worker", status: "pending" }),
				expect.objectContaining({ id: "start_first_turn", status: "pending" }),
			]),
		);
	});

	it("fails a deduplicated watcher run when the existing process has no worker", async () => {
		const { coordinator, process, repos, processModelPolicy, processLaunches } =
			createWatcherHarness();
		const lease = repos.leases.getByInstance(process.id);
		if (!lease) throw new Error("Expected worker lease");
		repos.leases.update(lease.id, { state: "exited", exitedAt: new Date().toISOString() });
		const failed = repos.launchRuns.create({
			launcherId: "demo.issues",
			idempotencyKey: "watcher:demo:stuck",
			origin: "watcher",
			steps: startupSteps,
		});
		repos.launchRuns.update(failed.id, (run) => ({
			...run,
			status: "failed",
			completedAt: new Date().toISOString(),
		}));
		Object.assign(processModelPolicy, {
			prepareLaunchPlan: (launchPlan: unknown) => ({ ok: true, launchPlan }),
		});
		Object.assign(processLaunches, {
			createProcessFromLaunchPlan: async () => ({
				ok: true,
				process,
				projects: [],
				reused: true,
			}),
		});

		const result = await coordinator.startWatcher(
			{
				processId: "demo",
				watcherId: "issues",
				launchModelConfig: {},
				resolveLaunchAttempt: async () => ({
					launchConfig: { params: {} },
					launchPlan: { processId: "demo", processInput: {}, startTurnId: "start" },
					preparationChecks: [],
				}),
			} as never,
			{},
			{ idempotencyKey: "watcher:demo:stuck", actor: SYSTEM_ACTOR },
		);

		expect(result.process).toMatchObject({ id: process.id });
		expect(repos.launchRuns.getById(result.launchRunId)).toMatchObject({ status: "failed" });
		expectLaunchStep(
			repos.launchRuns.getById(result.launchRunId),
			"start_worker",
			"failed",
			expect.stringContaining("has not started a worker"),
		);
	});

	it("retains a failed title step after the in-memory queue is gone", () => {
		const { coordinator, repos, run } = createWatcherHarness();
		repos.launchRuns.update(run().id, (current) => ({
			...current,
			steps: current.steps.map((step) =>
				step.id === "choose_title"
					? { ...step, status: "failed" as const, safeSummary: "Rename it later" }
					: step,
			),
		}));
		expectLaunchStep(coordinator.get(run().id), "choose_title", "failed", "Rename it later");
	});

	it("repairs a launch run when read and broadcasts only a changed projection", () => {
		const { broadcaster, coordinator, run } = createWatcherHarness();
		const before = broadcaster.sendDurable.mock.calls.length;

		const repaired = coordinator.get(run().id);

		expectLaunchStep(repaired, "start_worker", "pending");
		expect(broadcaster.sendDurable).toHaveBeenCalledTimes(before + 1);
		coordinator.get(run().id);
		expect(broadcaster.sendDurable).toHaveBeenCalledTimes(before + 1);
	});

	it("cancels stale duplicate watcher launch runs during reconciliation", async () => {
		const { coordinator, process, repos, run } = createWatcherHarness();
		const duplicates = Array.from({ length: 172 }, () => {
			const created = repos.launchRuns.create({
				launcherId: "demo.issues",
				origin: "watcher",
				steps: startupSteps.map((step) =>
					step.id === "choose_title" ? step : { ...step, status: "pending" as const },
				),
			});
			return repos.launchRuns.update(created.id, (current) => ({
				...current,
				instanceId: process.id,
				status: "starting",
			})) as LaunchRun;
		});

		await coordinator.reconcileIncomplete();

		expect(run().status).toBe("cancelled");
		expect(
			duplicates.filter(
				(duplicate) => repos.launchRuns.getById(duplicate.id)?.status === "cancelled",
			),
		).toHaveLength(171);
		expect(
			duplicates.filter(
				(duplicate) => repos.launchRuns.getById(duplicate.id)?.status !== "cancelled",
			),
		).toHaveLength(1);
	});

	it("breaks equal creation timestamps by the latest durable run id", async () => {
		const { coordinator, process, repos, run } = createWatcherHarness();
		repos.launchRuns.update(run().id, (current) => ({
			...current,
			status: "cancelled",
			completedAt: current.updatedAt,
		}));
		const createdAt = "2026-01-01T00:00:00.000Z";
		let duplicates: LaunchRun[];
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			vi.setSystemTime(createdAt);
			duplicates = Array.from({ length: 2 }, () => {
				const created = repos.launchRuns.create({
					launcherId: "demo.ui",
					origin: "ui",
					steps: initialLaunchSteps(),
				});
				return repos.launchRuns.update(created.id, (current) => ({
					...current,
					instanceId: process.id,
					status: "starting",
				})) as LaunchRun;
			});
		} finally {
			vi.useRealTimers();
		}
		expect(duplicates.map((duplicate) => duplicate.createdAt)).toEqual([createdAt, createdAt]);
		const expectedId = duplicates
			.map((duplicate) => duplicate.id)
			.sort()
			.at(-1);

		await coordinator.reconcileIncomplete();

		expect(repos.launchRuns.getById(expectedId as string)).toMatchObject({ id: expectedId });
		expect(repos.launchRuns.getById(expectedId as string)?.status).not.toBe("cancelled");
		expect(
			duplicates.filter(
				(duplicate) =>
					duplicate.id !== expectedId &&
					repos.launchRuns.getById(duplicate.id)?.status === "cancelled",
			),
		).toHaveLength(1);
	});

	it("prefers the latest startup retry over newer non-retry runs", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		onTestFinished(() => vi.useRealTimers());
		vi.setSystemTime("2026-01-01T00:00:00.000Z");
		const { coordinator, process, repos } = createWatcherHarness();
		const retry = repos.launchRuns.create({
			launcherId: null,
			origin: "startup_retry",
			steps: initialLaunchSteps("startup_retry"),
			retry: { id: "retry", instanceId: process.id },
		});
		vi.setSystemTime("2026-01-01T00:00:01.000Z");
		const newer = repos.launchRuns.create({
			launcherId: "demo.ui",
			origin: "ui",
			steps: startupSteps,
		});
		repos.launchRuns.update(newer.id, (run) => ({
			...run,
			instanceId: process.id,
			status: "starting",
		}));

		await coordinator.reconcileIncomplete();

		expect(repos.launchRuns.getById(retry.id)).toMatchObject({
			createdAt: "2026-01-01T00:00:00.000Z",
		});
		expect(newer.createdAt).toBe("2026-01-01T00:00:01.000Z");
		expect(repos.launchRuns.getById(retry.id)?.status).not.toBe("cancelled");
		expect(repos.launchRuns.getById(newer.id)?.status).toBe("cancelled");
	});

	it("does not relaunch a watcher after its process was committed", async () => {
		const { coordinator, process, repos } = createWatcherHarness();
		const failed = repos.launchRuns.create({
			launcherId: "demo.issues",
			idempotencyKey: "watcher:demo:committed",
			origin: "watcher",
			steps: startupSteps,
		});
		repos.launchRuns.update(failed.id, (run) => ({
			...run,
			instanceId: process.id,
			status: "failed",
			completedAt: new Date().toISOString(),
		}));
		const resolveLaunchAttempt = vi.fn();

		const result = await coordinator.startWatcher(
			{
				processId: "demo",
				watcherId: "issues",
				resolveLaunchAttempt,
			} as never,
			{},
			{ idempotencyKey: "watcher:demo:committed", actor: SYSTEM_ACTOR },
		);

		expect(result).toMatchObject({
			launchRunId: failed.id,
			process: { id: process.id },
			error: "The previous launch attempt failed.",
		});
		expect(resolveLaunchAttempt).not.toHaveBeenCalled();
	});
});
