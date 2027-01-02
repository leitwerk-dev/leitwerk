import { describe, expect, it } from "vitest";
import { createProcessOperationCoordinator } from "../process-operation-coordinator.js";
import { createOwnedTestDeps } from "../test-helpers/owned-test-deps.js";
import {
	createFixtureProcess,
	createProcessGraphRegistry,
} from "../test-helpers/process-fixtures.js";
import {
	createModelAvailabilitySnapshot,
	createTestModelPolicy,
} from "../test-helpers/process-model-fixtures.js";
import { prepareSuccessfulLlmTurnStarts } from "../test-helpers/turn-start-preflight-fixtures.js";
import type { TestDeps } from "../test-helpers/unit-deps.js";
import { commitMutation, Mutation } from "./mutation.js";
import { RetryFailedTurn } from "./ops/retry-failed-turn.js";
import { prepareMutation } from "./preparation.js";
import { selectTurn } from "./transitions.js";
import type { ProcessEngineDeps } from "./types.js";

function dependencies(
	processModelPolicy = createTestModelPolicy().policy,
): ProcessEngineDeps & TestDeps {
	return {
		...createOwnedTestDeps(),
		processOperations: createProcessOperationCoordinator(),
		getSupervisor: () => undefined,
		processGraphs: createProcessGraphRegistry([
			createFixtureProcess({ id: "policy", entry: "run" }),
		]),
		processModelPolicy,
		getModelAvailabilitySnapshot: () => createModelAvailabilitySnapshot(),
	};
}

function fixture() {
	const deps = dependencies();
	const process = deps.processes.create({
		processId: "policy",
		selectedTurnModelProfileId: "second",
		selectedTurnModelKind: "explicit",
		selectedTurnModelSource: "launch_override",
	});
	const mutation = new Mutation(process);
	expect(
		selectTurn(mutation, deps.processGraphs, { toTurnId: "run", trigger: "start" }),
	).toBeUndefined();
	return { deps, process, mutation };
}

describe("worker start preparation", () => {
	it.each([
		[true, false],
		[false, false],
		[false, true],
	])("applies current policy on retry (process selection present: %s, eligible: %s)", async (selected, eligible) => {
		const { policy } = createTestModelPolicy({
			turnRequirements: eligible ? undefined : { labels: { all_of: ["vision"] } },
		});
		const deps = dependencies(policy);
		const { id } = deps.processes.create({
			processId: "policy",
			selectedTurnId: "run",
			lifecycleStatus: "error",
			selectedTurnModelProfileId: selected ? "first" : null,
			selectedTurnModelKind: selected ? "inherited" : null,
			selectedTurnModelSource: selected ? "catalog_default" : null,
		});
		const failed = deps.seedAcceptedTurn({
			instanceId: id,
			turnId: "run",
			status: "failed",
			current: true,
			modelProfileId: "first",
			modelSelectionProvenance: { kind: "inherited", source: "catalog_default" },
		});
		const process = deps.processes.getById(id);
		if (!process) throw new Error("Missing failed process");
		const decision = await RetryFailedTurn.decide(
			{ deps, process, instanceId: id },
			{ instanceId: id },
		);
		if (!decision.ok || !decision.mutation) throw new Error("Missing retry");
		expect(await prepareMutation(deps, decision.mutation, decision.metadata)).toBeUndefined();
		expect(commitMutation(deps, decision.mutation).process).toMatchObject({
			selectedTurnModelProfileId: eligible ? "first" : null,
			selectedTurnModelKind: eligible ? "inherited" : null,
			selectedTurnModelSource: eligible ? "catalog_default" : null,
		});
		expect(deps.turnRecords.listByInstance(id)).toEqual([failed]);
	});

	it("rejects a reservation whose selected LLM turn has disappeared", async () => {
		const { deps, mutation } = fixture();
		deps.processGraphs = createProcessGraphRegistry([]);
		expect(await prepareMutation(deps, mutation)).toMatchObject({
			code: "invalid_outcome_contract",
		});
	});

	it("rejects provider options for a model override that a fixed purpose supersedes", async () => {
		const { deps, mutation } = fixture();
		deps.processModelPolicy = createTestModelPolicy({ purposeProfileId: "first" }).policy;
		expect(
			await prepareMutation(deps, mutation, {
				nextTurnModelProfileId: "second",
				providerOptions: { account: "other-provider" },
			}),
		).toMatchObject({ ok: false, code: "invalid_provider_options" });
	});

	it("parks an invalid model configuration before the worker can accept the start", async () => {
		const { deps, mutation, process } = fixture();
		mutation.patch.turnConfigsJson = "invalid";
		mutation.worker = { kind: "restart_worker" };
		expect(await prepareMutation(deps, mutation)).toBeUndefined();
		const result = commitMutation(deps, mutation);
		expect(result.process.lifecycleStatus).toBe("error");
		expect(result.effects.worker).toBeUndefined();
		expect(deps.turnStarts.listByInstance(process.id)).toMatchObject([
			{
				state: {
					kind: "preparation_failed",
					code: "invalid_model_configuration",
					safeSummary: "Persisted model configuration is invalid",
				},
			},
		]);
		expect(deps.turnRecords.listByInstance(process.id)).toEqual([]);
	});

	it("retries model preparation against a fresh snapshot without duplicating reservations or effects", async () => {
		const { deps, process, mutation } = fixture();
		const id = mutation.start?.id;
		let revision = 1;
		deps.getModelAvailabilitySnapshot = () => createModelAvailabilitySnapshot(undefined, revision);

		const prepare = prepareSuccessfulLlmTurnStarts();
		deps.prepareTurnStarts = async (...args) => {
			if (revision === 1) {
				revision++;
				return prepare(...args);
			}
			return { ok: true };
		};
		expect(await prepareMutation(deps, mutation)).toBeUndefined();
		const { process: current, effects } = commitMutation(deps, mutation);
		expect(current.lifecycleStatus).toBe("error");
		expect(effects.worker).toBeUndefined();
		expect(deps.turnStarts.listByInstance(process.id)).toMatchObject([
			{
				id,
				state: {
					kind: "preparation_failed",
					automaticRetry: { episodeStartRecordId: id, starts: 1, nextRetryAt: null },
				},
			},
		]);
		expect(deps.events.listByInstance(process.id)).toMatchObject([{ eventType: "turn_selected" }]);
	});
	it("rejects repeated availability changes before persisting a selection", async () => {
		const { deps, process, mutation } = fixture();
		let revision = 0;
		deps.getModelAvailabilitySnapshot = () =>
			createModelAvailabilitySnapshot(undefined, ++revision);
		expect(await prepareMutation(deps, mutation)).toMatchObject({
			code: "stale_evaluation_snapshot",
		});
		expect(deps.processes.getById(process.id)).toEqual(process);
		expect(deps.turnStarts.listByInstance(process.id)).toEqual([]);
	});

	it.each([
		{ startKind: "selected_turn", metadata: undefined, model: "second", source: "launch_override" },
		{ startKind: "startup_retry", metadata: undefined, model: "second", source: "launch_override" },
		{
			startKind: "startup_retry",
			metadata: { nextTurnModelProfileId: null },
			model: "first",
			source: "catalog_default",
		},
		{
			startKind: "startup_retry",
			metadata: { nextTurnModelProfileId: "first" },
			model: "first",
			source: "action_override",
		},
	] as const)("uses $source for $startKind", async ({ startKind, metadata, model, source }) => {
		const { deps, mutation } = fixture();
		if (!mutation.start) throw new Error("Missing start");
		mutation.start.startKind = startKind;
		expect(await prepareMutation(deps, mutation, metadata)).toBeUndefined();
		expect(commitMutation(deps, mutation).process).toMatchObject({
			selectedTurnModelProfileId: model,
			selectedTurnModelSource: source,
		});
	});
});
