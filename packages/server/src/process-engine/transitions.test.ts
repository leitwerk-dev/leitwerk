import { describe, expect, it } from "vitest";
import {
	createDefaultTestProcessGraphRegistry,
	createFixtureAutomaticTurn,
	createFixtureHumanTurn,
	createFixtureProcess,
	createProcessGraphRegistry,
} from "../test-helpers/process-fixtures.js";
import { createTestProcessInstance } from "../test-helpers/process-model-fixtures.js";
import { buildServerTransitionWrites, buildTurnSelectionWrites } from "./transitions.js";

const registry = createDefaultTestProcessGraphRegistry();
const implementationState = { readyForHumanReview: true };

function createProcess(overrides: Parameters<typeof createTestProcessInstance>[0]) {
	return createTestProcessInstance({
		processId: "ticket_issue_process",
		selectedTurnId: "generate_plan",
		lifecycleStatus: "active",
		...overrides,
	});
}

describe("buildTurnSelectionWrites", () => {
	it("plans a valid turn selection", () => {
		const process = createProcess({
			selectedTurnId: "generate_plan",
			lifecycleStatus: "active",
		});
		const planned = buildTurnSelectionWrites(registry, process, {
			fromTurnId: "generate_plan",
			toTurnId: "plan_review",
			lifecycleStatus: "waiting",
		});
		expect("ok" in planned).toBe(false);
		if ("ok" in planned) return;
		expect(planned.processPatch).toMatchObject({
			selectedTurnId: "plan_review",
			lifecycleStatus: "waiting",
		});
		expect(planned.events.map((event) => event.eventType)).toEqual(["turn_selected"]);
		expect(planned.workerIntent).toEqual({ kind: "reconcile" });
	});

	it("rejects stale turn changes", () => {
		const process = createProcess({
			selectedTurnId: "generate_plan",
			lifecycleStatus: "active",
		});
		const planned = buildTurnSelectionWrites(registry, process, {
			fromTurnId: "implement",
			toTurnId: "plan_review",
			lifecycleStatus: "waiting",
		});
		expect("ok" in planned).toBe(true);
		if (!("ok" in planned)) return;
		expect(planned.code).toBe("stale_turn");
	});

	it("treats automatic turns as active worker turns", () => {
		const automaticRegistry = createProcessGraphRegistry([
			createFixtureProcess({
				id: "automatic_process",
				entry: "implementation_decision",
				turns: {
					implementation_decision: createFixtureHumanTurn({
						actions: {
							finalize_change: {
								label: "Finalize change",
								acceptanceState: "accepted",
								to: "commit_and_merge",
							},
						},
					}),
					commit_and_merge: createFixtureAutomaticTurn("Commit and merge"),
				},
			}),
		]);
		const process = createTestProcessInstance({
			processId: "automatic_process",
			selectedTurnId: "implementation_decision",
			lifecycleStatus: "waiting",
		});

		const planned = buildTurnSelectionWrites(automaticRegistry, process, {
			fromTurnId: "implementation_decision",
			toTurnId: "commit_and_merge",
			trigger: "finalize_change",
		});
		expect("ok" in planned).toBe(false);
		if ("ok" in planned) return;
		expect(planned.processPatch).toMatchObject({
			selectedTurnId: "commit_and_merge",
			lifecycleStatus: "active",
		});
	});

	it("supports explicit lifecycle and restart_worker overrides", () => {
		const process = createProcess({
			selectedTurnId: "handoff_review",
			lifecycleStatus: "active",
		});
		const planned = buildTurnSelectionWrites(registry, process, {
			fromTurnId: "handoff_review",
			toTurnId: "run_llm_review",
			lifecycleStatus: "active",
			workerIntent: { kind: "restart_worker" },
		});
		expect("ok" in planned).toBe(false);
		if ("ok" in planned) return;
		expect(planned.processPatch).toMatchObject({
			selectedTurnId: "run_llm_review",
		});
		expect(planned.workerIntent).toEqual({ kind: "restart_worker" });
	});

	it("rejects restart_worker when the target selection does not use a worker", () => {
		const process = createProcess({
			selectedTurnId: "plan_review",
			lifecycleStatus: "waiting",
		});
		const planned = buildTurnSelectionWrites(registry, process, {
			fromTurnId: "plan_review",
			toTurnId: "plan_review",
			workerIntent: { kind: "restart_worker" },
		});
		expect("ok" in planned).toBe(true);
		if (!("ok" in planned)) return;
		expect(planned.code).toBe("invalid_transition");
	});
});

describe("buildServerTransitionWrites", () => {
	it("maps explicit restart_worker transitions", () => {
		const process = createProcess({
			selectedTurnId: "handoff_review",
			lifecycleStatus: "active",
		});
		const planned = buildServerTransitionWrites(registry, process, {
			turnId: "run_llm_review",
			state: implementationState,
			effect: { runtime: "restart_worker" },
		});
		expect("ok" in planned).toBe(false);
		if ("ok" in planned) return;
		expect(planned.processPatch).toMatchObject({
			selectedTurnId: "run_llm_review",
			stateJson: JSON.stringify(implementationState),
		});
		expect(planned.workerIntent).toEqual({ kind: "restart_worker" });
		expect(planned.turnStartWrites).toHaveLength(1);
	});

	it("re-enters a waiting worker automatic turn when it is selected again", () => {
		const automaticRegistry = createProcessGraphRegistry([
			createFixtureProcess({
				id: "automatic_reentry_process",
				entry: "automatic_turn",
				turns: { automatic_turn: createFixtureAutomaticTurn() },
			}),
		]);
		const process = createTestProcessInstance({
			processId: "automatic_reentry_process",
			selectedTurnId: "automatic_turn",
			lifecycleStatus: "waiting",
		});

		const planned = buildServerTransitionWrites(automaticRegistry, process, {
			turnId: "automatic_turn",
			state: implementationState,
			trigger: "external_event_received",
		});

		expect("ok" in planned).toBe(false);
		if ("ok" in planned) return;
		expect(planned.processPatch).toMatchObject({
			lifecycleStatus: "active",
			stateJson: JSON.stringify(implementationState),
			currentExecution: {
				kind: "worker_start",
			},
		});
		expect(planned.turnStartWrites).toHaveLength(1);
		expect(planned.workerIntent).toEqual({ kind: "reconcile" });
	});

	it("supports runtime effects without a turn change", () => {
		const process = createProcess({
			selectedTurnId: "implement",
			lifecycleStatus: "active",
		});
		const planned = buildServerTransitionWrites(registry, process, {
			state: { readyForHumanReview: true },
			effect: { runtime: "restart_worker" },
		});
		expect("ok" in planned).toBe(false);
		if ("ok" in planned) return;
		expect(planned.processPatch.stateJson).toBe(JSON.stringify({ readyForHumanReview: true }));
		expect(planned.workerIntent).toEqual({ kind: "restart_worker" });
		expect(planned.turnStartWrites).toEqual([]);
	});

	it.each([
		undefined,
		"plan_review",
	])("rejects restarting a human turn with target %s", (turnId) => {
		const planned = buildServerTransitionWrites(
			registry,
			createProcess({ selectedTurnId: "plan_review", lifecycleStatus: "waiting" }),
			{ turnId, effect: { runtime: "restart_worker" } },
		);
		expect(planned).toEqual({
			ok: false,
			code: "invalid_transition",
			message: "restart_worker requires a target selected turn that uses a worker",
		});
	});

	it("applies state and lifecycle updates without scheduling a worker", () => {
		const planned = buildServerTransitionWrites(registry, createProcess({}), {
			state: implementationState,
			lifecycleStatus: "waiting",
		});
		expect("ok" in planned).toBe(false);
		if ("ok" in planned) return;
		expect(planned.processPatch).toEqual({
			stateJson: JSON.stringify(implementationState),
			lifecycleStatus: "waiting",
		});
		expect(planned.workerIntent).toBeUndefined();
		expect(planned.turnStartWrites).toEqual([]);
	});
});
