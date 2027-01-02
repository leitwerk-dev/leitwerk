import { serializeFutureLaunchPayload } from "@leitwerk-dev/protocol";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createFutureExecutionLifecycle } from "./future-execution/lifecycle.js";
import { projectLaunchPlanModelState } from "./future-execution/model-projection.js";
import { reconcileFutureExecutionModelBlocks } from "./future-execution/reconciliation.js";
import { createLaunchPipeline } from "./launch-pipeline.js";
import { buildProcessActionRegistry } from "./process-action-registry.js";
import { createProcessEngine } from "./process-engine/engine.js";
import { createServerProcessModelPolicy } from "./process-model-policy/index.js";
import { createProcessOperationCoordinator } from "./process-operation-coordinator.js";
import { createOwnedTestDeps as createTestDeps } from "./test-helpers/owned-test-deps.js";
import {
	createFixtureHumanTurn,
	createFixtureLlmTurn,
	createFixtureProcess,
	createProcessGraphRegistry,
} from "./test-helpers/process-fixtures.js";
import {
	createModelAvailabilitySnapshot,
	createTestLaunchPlan,
	createTestModelPolicy,
} from "./test-helpers/process-model-fixtures.js";

function availability(value: "available" | "unavailable", revision: number) {
	return createModelAvailabilitySnapshot(
		[{ profileId: "first", modelId: "one", availability: value }],
		revision,
	);
}

function scheduleLaunch(deps: ReturnType<typeof createTestDeps>) {
	return deps.futureExecutions.create({
		kind: "launch",
		scheduleKind: "cron",
		cronExpression: "0 0 * * *",
		processId: "policy",
		launcherId: "policy.launcher",
		payloadJson: serializeFutureLaunchPayload({
			launcherInput: {},
			modelConfig: {},
			launchPlan: createTestLaunchPlan({
				processInput: { selectedTurnId: null, paramsJson: "{}", stateJson: "{}" },
			}),
		}),
		nextRunAt: "2027-01-01T00:00:00.000Z",
	});
}

describe("future execution lifecycle model reconciliation", () => {
	it.each([
		undefined,
		"first",
	])("schedules against the selected action's candidate state (override %s)", async (override) => {
		const { config } = createTestModelPolicy();
		const deps = createTestDeps();
		const processGraphs = createProcessGraphRegistry([
			createFixtureProcess({
				id: "policy",
				entry: "review",
				turns: {
					other: createFixtureHumanTurn({
						actions: { proceed: { label: "Finish", acceptanceState: "accepted", complete: true } },
					}),
					review: createFixtureHumanTurn({
						actions: {
							proceed: {
								label: "Run",
								acceptanceState: "accepted",
								schedulable: true,
								to: "run",
								effect: () => ({ processPatch: { defaultModelProfileId: "second" } }),
							},
						},
					}),
					run: createFixtureLlmTurn("Run"),
				},
			}),
		]);
		const processActionRegistry = buildProcessActionRegistry({ processes: processGraphs });
		const processOperations = createProcessOperationCoordinator();
		const availability = createModelAvailabilitySnapshot([
			{ profileId: "first", modelId: "one" },
			{ profileId: "second", modelId: "two", availability: "unavailable" },
		]);
		const lifecycle = createFutureExecutionLifecycle({
			...deps,
			processGraphs,
			processActionRegistry,
			processOperations,
			processModelPolicy: createServerProcessModelPolicy({
				config,
				processGraphs,
				processActionRegistry,
			}),
			commands: createProcessEngine({
				...deps,
				processOperations,
				processGraphs,
				getSupervisor: () => undefined,
			}),
			launchPipeline: createLaunchPipeline({
				launchRuns: deps.launchRuns,
				broadcaster: deps.broadcaster,
			}),
			modelStatusCache: { snapshot: () => availability },
		});
		const process = deps.processes.create({
			processId: "policy",
			selectedTurnId: "review",
			lifecycleStatus: "waiting",
			defaultModelProfileId: "first",
		});
		const result = await lifecycle.scheduleAction(process, "proceed", {
			input: {},
			inputProvided: true,
			nextTurnModelProfileId: override,
			nextTurnModelProfileIdProvided: override !== undefined,
			schedule: { mode: "once", runAt: "2099-01-01T00:00:00.000Z" },
			scheduleProvided: true,
		});
		expect(result).toMatchObject({
			kind: "scheduled",
			execution: {
				modelSelection: { modelProfileId: override ?? "second" },
				blockedReason: override ? null : { code: "model_unavailable" },
			},
		});
		expect(deps.processes.getById(process.id)).toEqual(process);
		expect(await lifecycle.reconcileModelAvailability({ availability })).toMatchObject({
			kind: "reconciled",
			changed: 0,
		});
	});

	it("strictly blocks malformed launch model configuration without a synthetic availability revision", () => {
		const { policy } = createTestModelPolicy();
		const result = projectLaunchPlanModelState(
			createTestLaunchPlan({ processInput: { turnConfigsJson: "not-json" } }),
			{
				policy,
				availability: availability("available", 7),
			},
		);

		expect(result.modelSelection).toBeNull();
		expect(result.blockedReason).toMatchObject({ code: "invalid_model_configuration" });
		expect(result.blockedReason).not.toHaveProperty("availabilityRevision");
	});

	it("backfills null selections, emits updates, and preserves an unchanged detectedAt", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		onTestFinished(() => vi.useRealTimers());
		vi.setSystemTime(new Date("2026-04-25T10:00:00.000Z"));
		const deps = createTestDeps();
		const {
			policy,
			graph,
			processActionRegistry: registry,
		} = createTestModelPolicy({ profiles: [{ id: "first", model_id: "one" }] });
		const execution = scheduleLaunch(deps);
		const broadcast = vi.spyOn(deps.broadcaster, "broadcast");
		let currentAvailability = availability("unavailable", 1);
		const base = {
			futureExecutions: deps.futureExecutions,
			processes: deps.processes,
			projects: deps.projects,
			turnRecords: deps.turnRecords,
			processGraphs: graph,
			processActionRegistry: registry,
			processOperations: createProcessOperationCoordinator(),
			policy,
			getModelAvailabilitySnapshot: () => currentAvailability,
			broadcaster: deps.broadcaster,
			asOf: "2026-04-25T10:00:00.000Z",
		};
		await reconcileFutureExecutionModelBlocks({
			...base,
			availability: availability("unavailable", 1),
		});
		const blocked = deps.futureExecutions.getById(execution.id);
		expect(blocked).toMatchObject({
			modelSelection: { modelProfileId: "first", provenance: { kind: "inherited" } },
			blockedReason: { code: "model_unavailable" },
		});
		const detectedAt = "2026-04-25T10:00:00.000Z";
		expect(blocked?.blockedReason?.detectedAt).toBe(detectedAt);
		expect(broadcast).toHaveBeenCalledTimes(1);
		const calls = broadcast.mock.calls.length;
		vi.setSystemTime(new Date("2026-04-25T11:00:00.000Z"));
		await reconcileFutureExecutionModelBlocks({
			...base,
			availability: availability("unavailable", 1),
		});
		expect(deps.futureExecutions.getById(execution.id)?.blockedReason?.detectedAt).toBe(detectedAt);
		expect(broadcast).toHaveBeenCalledTimes(calls);
		currentAvailability = availability("available", 2);
		const recovery = reconcileFutureExecutionModelBlocks({
			...base,
			availability: currentAvailability,
		});
		// The scheduler advances the blocked cron while recovery waits for the lock.
		const nextRunAt = "2027-01-02T00:00:00.000Z";
		deps.futureExecutions.update(execution.id, { nextRunAt });
		await recovery;
		expect(deps.futureExecutions.getById(execution.id)).toMatchObject({
			nextRunAt,
			blockedReason: null,
		});
		expect(broadcast.mock.calls.length).toBeGreaterThan(calls);
	});

	it("parks a typed stale-snapshot block when the availability revision changes twice", async () => {
		const deps = createTestDeps();
		const {
			policy,
			graph,
			processActionRegistry: registry,
		} = createTestModelPolicy({ profiles: [{ id: "first", model_id: "one" }] });
		const execution = scheduleLaunch(deps);
		const currentSnapshots = [availability("available", 2), availability("available", 3)];
		let snapshotIndex = 0;

		await reconcileFutureExecutionModelBlocks({
			futureExecutions: deps.futureExecutions,
			processes: deps.processes,
			projects: deps.projects,
			turnRecords: deps.turnRecords,
			processGraphs: graph,
			processActionRegistry: registry,
			processOperations: createProcessOperationCoordinator(),
			policy,
			availability: availability("unavailable", 1),
			getModelAvailabilitySnapshot: () =>
				currentSnapshots[
					Math.min(snapshotIndex++, currentSnapshots.length - 1)
				] as (typeof currentSnapshots)[number],
			broadcaster: deps.broadcaster,
			asOf: "2026-04-25T10:00:00.000Z",
		});

		expect(deps.futureExecutions.getById(execution.id)).toMatchObject({
			modelSelection: null,
			blockedReason: {
				code: "stale_evaluation_snapshot",
				availabilityRevision: 3,
			},
		});
	});
});
