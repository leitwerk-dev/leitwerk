import { describe, expect, it } from "vitest";
import {
	createDefaultTestProcessGraphRegistry,
	createFixtureAutomaticTurn,
	createFixtureHumanTurn,
	createFixtureProcess,
	createProcessGraphRegistry,
} from "../test-helpers/process-fixtures.js";
import { createTestProcessInstance } from "../test-helpers/process-model-fixtures.js";
import { Mutation } from "./mutation.js";
import { applyTransition, selectTurn } from "./transitions.js";

const registry = createDefaultTestProcessGraphRegistry();
const state = { readyForHumanReview: true };
function candidate(selectedTurnId: string, lifecycleStatus: "active" | "waiting" = "active") {
	return new Mutation(
		createTestProcessInstance({
			processId: "ticket_issue_process",
			selectedTurnId,
			lifecycleStatus,
		}),
	);
}

describe("turn selection", () => {
	it("reconciles a move to a human turn and rejects stale selections", () => {
		const mutation = candidate("generate_plan");
		expect(
			selectTurn(mutation, registry, { fromTurnId: "generate_plan", toTurnId: "plan_review" }),
		).toBeUndefined();
		expect(mutation.process).toMatchObject({
			selectedTurnId: "plan_review",
			lifecycleStatus: "waiting",
			currentExecution: null,
		});
		expect(mutation.broadcasts).toMatchObject([
			{ type: "process.event", payload: { eventType: "turn_selected" } },
		]);
		expect(
			selectTurn(mutation, registry, { fromTurnId: "generate_plan", toTurnId: "implement" }),
		).toMatchObject({ code: "stale_turn" });
		expect(mutation.process.selectedTurnId).toBe("plan_review");
	});
	it("selects an automatic worker turn and reactivates it after waiting", () => {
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

		const mutation = new Mutation(
			createTestProcessInstance({
				processId: "automatic_process",
				selectedTurnId: "implementation_decision",
				lifecycleStatus: "waiting",
			}),
		);
		expect(
			selectTurn(mutation, automaticRegistry, {
				toTurnId: "commit_and_merge",
				trigger: "finalize_change",
			}),
		).toBeUndefined();
		expect(mutation.process).toMatchObject({
			selectedTurnId: "commit_and_merge",
			lifecycleStatus: "active",
		});
		expect(mutation.start).toMatchObject({ turnType: "automatic", state: { kind: "starting" } });
		const reentry = new Mutation({
			...mutation.process,
			lifecycleStatus: "waiting",
			currentExecution: null,
		});
		expect(
			applyTransition(reentry, automaticRegistry, {
				turnId: "commit_and_merge",
				state,
				trigger: "external_event_received",
			}),
		).toBeUndefined();
		expect(reentry.process).toMatchObject({
			lifecycleStatus: "active",
			stateJson: JSON.stringify(state),
			currentExecution: { kind: "worker_start", id: reentry.start?.id },
		});
		expect(reentry.start?.id).not.toBe(mutation.start?.id);
	});
	it("reserves the selected LLM turn when a worker restart is requested", () => {
		const mutation = candidate("handoff_review");
		expect(
			applyTransition(mutation, registry, {
				turnId: "run_llm_review",
				state,
				effect: { runtime: "restart_worker" },
			}),
		).toBeUndefined();
		expect(mutation.process).toMatchObject({
			selectedTurnId: "run_llm_review",
			stateJson: JSON.stringify(state),
		});
		expect(mutation.worker).toEqual({ kind: "restart_worker" });
		expect(mutation.start).toMatchObject({ turnType: "llm", turnId: "run_llm_review" });
	});
	it("accepts runtime changes without reserving another start", () => {
		const mutation = candidate("implement");
		expect(
			applyTransition(mutation, registry, { state, effect: { runtime: "restart_worker" } }),
		).toBeUndefined();
		expect(mutation.process.stateJson).toBe(JSON.stringify(state));
		expect(mutation.worker).toEqual({ kind: "restart_worker" });
		expect(mutation.start).toBeUndefined();
	});
	it.each([
		undefined,
		"plan_review",
	])("rejects restarting a human turn with target %s", (turnId) => {
		const mutation = candidate("plan_review", "waiting");
		expect(
			applyTransition(mutation, registry, { turnId, effect: { runtime: "restart_worker" } }),
		).toMatchObject({ ok: false, code: "invalid_transition" });
		expect(mutation.process).toEqual(mutation.before);
	});
	it("applies state and lifecycle updates without scheduling a worker", () => {
		const mutation = candidate("generate_plan");
		expect(
			applyTransition(mutation, registry, { state, lifecycleStatus: "waiting" }),
		).toBeUndefined();
		expect(mutation.process).toMatchObject({
			stateJson: JSON.stringify(state),
			lifecycleStatus: "waiting",
		});
		expect(mutation.worker).toBeUndefined();
		expect(mutation.start).toBeUndefined();
	});
});
