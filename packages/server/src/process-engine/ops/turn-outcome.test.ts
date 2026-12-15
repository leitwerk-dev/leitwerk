import type { ProcessInstance } from "@leitwerk-dev/domain";
import {
	compileProcess,
	type DefinedProcessInput,
	flow,
	resolveOutcomeContract,
	SafeOutcomePlanningError,
} from "@leitwerk-dev/process-sdk";
import { describe, expect, it } from "vitest";
import { buildProcessActionRegistry } from "../../process-action-registry.js";
import { createOwnedTestDeps as createTestDeps } from "../../test-helpers/owned-test-deps.js";
import {
	createDefaultTestProcessGraphRegistry,
	createProcessGraphRegistry,
	createTicketFixture,
} from "../../test-helpers/process-fixtures.js";
import { buildTurnOutcomeWrites } from "./turn-outcome.js";

const processGraphs = createDefaultTestProcessGraphRegistry();

function makeProcess(server: DefinedProcessInput["server"]) {
	return compileProcess({ ...createTicketFixture(), server });
}

function createAgent(overrides: Partial<ProcessInstance> = {}): {
	deps: ReturnType<typeof createTestDeps>;
	process: ProcessInstance;
} {
	const deps = createTestDeps();
	const process = deps.processes.create({
		processId: "ticket_issue_process",
		selectedTurnId: "generate_plan",
		lifecycleStatus: "active",
		...overrides,
	});
	return { deps, process };
}

describe("buildTurnOutcomeWrites", () => {
	it("plans generate_plan.plan_saved from process turn outcome handlers", async () => {
		const { deps, process } = createAgent();
		const prepared = { evidence: ["ev-1"] };
		deps.events.create({
			instanceId: process.id,
			eventType: "turn.prepared",
			data: { turnRecordId: "trn_plan_1", data: prepared },
		});
		const registry = buildProcessActionRegistry({
			processes: new Map([
				[
					"ticket_issue_process",
					makeProcess({
						turnOutcomeHandlers: {
							generate_plan: [
								async (event, ctx) => {
									if (event.outcome !== "plan_saved") {
										return;
									}
									expect(event.prepared).toEqual(prepared);
									await ctx.transition({
										turnId: "plan_review",
										lifecycleStatus: "waiting",
										state: {},
									});
									const summary =
										typeof event.params.summary === "string" ? event.params.summary : "";
									const planMarkdown =
										typeof event.params.planMarkdown === "string" ? event.params.planMarkdown : "";
									const acceptanceCriteria = Array.isArray(event.params.acceptanceCriteria)
										? event.params.acceptanceCriteria.filter(
												(value): value is string => typeof value === "string",
											)
										: [];
									ctx.applyLifecycleEffects?.({
										processPatch: { planRevision: 1 },
									});
									ctx.emitEvent("plan_saved", {
										planRevision: 1,
										summary,
										planMarkdown,
										acceptanceCriteria,
									});
									ctx.queueInput({
										source: "action_prompt",
										kind: "instruction",
										bodyMarkdown: "First",
									});
								},
								async (_event, ctx) => {
									ctx.applyLifecycleEffects?.({ processPatch: { planRevision: 2 } });
									ctx.queueInput({
										source: "action_prompt",
										kind: "instruction",
										bodyMarkdown: "Second",
									});
								},
							],
						},
					}),
				],
			]),
		});
		const planned = await buildTurnOutcomeWrites({
			process,
			projects: [],
			turnRecords: deps.turnRecords,
			events: deps.events,
			processGraphs,
			payload: {
				instanceId: process.id,
				turnRecordId: "trn_plan_1",
				turnId: "generate_plan",
				turnType: "llm",
				outcome: "plan_saved",
				params: {
					planMarkdown: "## Plan",
					acceptanceCriteria: ["A"],
					summary: "Initial plan",
				},
			},
			processActionRegistry: registry,
		});
		expect("ok" in planned).toBe(false);
		if ("ok" in planned) return;
		expect(planned.processPatch).toMatchObject({
			selectedTurnId: "plan_review",
			lifecycleStatus: "waiting",
			planRevision: 2,
			stateJson: JSON.stringify({}),
		});
		expect(planned.queuedInputs.map((input) => input.bodyMarkdown)).toEqual(["First", "Second"]);
		expect(planned.events.slice(0, 2).map((event) => event.eventType)).toEqual([
			"turn_outcome_recorded",
			"plan_saved",
		]);
		expect(deps.processes.getById(process.id)).toEqual(process);
		expect(planned.extensionEvents).toEqual(
			expect.arrayContaining([
				{
					type: "plan_saved",
					payload: {
						instanceId: process.id,
						planRevision: 1,
						summary: "Initial plan",
						planMarkdown: "## Plan",
						acceptanceCriteria: ["A"],
					},
				},
				{
					type: "turn_outcome",
					payload: {
						instanceId: process.id,
						turnRecordId: "trn_plan_1",
						turnId: "generate_plan",
						outcome: "plan_saved",
						params: {
							planMarkdown: "## Plan",
							acceptanceCriteria: ["A"],
							summary: "Initial plan",
						},
						turnResultMarkdown: null,
					},
				},
			]),
		);
	});

	it("preserves a waiting lifecycle effect instead of restarting a same-turn outcome", async () => {
		const processId = "awaitable_delivery_process";
		const turnId = "deliver";
		const definition = flow
			.process(processId)
			.displayName("Awaitable delivery")
			.entry(turnId)
			.codecs({
				params: { parse: () => ({}), serialize: (value) => value },
				state: { parse: () => ({}), serialize: (value) => value },
			})
			.initialState(() => ({}))
			.turn(
				flow
					.automatic(turnId)
					.description("Deliver")
					.run(() => ({ outcome: "created" }))
					.outcome("created", (outcome) =>
						outcome.description("Wait for an external event").wait(),
					),
			)
			.define();
		const processGraphs = createProcessGraphRegistry([definition]);
		const registry = buildProcessActionRegistry({ processes: processGraphs });
		const deps = createTestDeps();
		const process = deps.processes.create({
			processId,
			selectedTurnId: turnId,
			lifecycleStatus: "active",
		});

		const planned = await buildTurnOutcomeWrites({
			process,
			projects: [],
			turnRecords: deps.turnRecords,
			processGraphs,
			payload: {
				instanceId: process.id,
				turnRecordId: "trn_awaiting_delivery",
				turnId,
				turnType: "automatic",
				outcome: "created",
				params: {},
			},
			processActionRegistry: registry,
		});

		expect("ok" in planned).toBe(false);
		if ("ok" in planned) return;
		expect(planned.processPatch).toMatchObject({ lifecycleStatus: "waiting" });
		expect(planned.processPatch.selectedTurnId).toBeUndefined();
		expect(planned.processPatch.currentExecution).toBeUndefined();
		expect(planned.turnStartWrites).toEqual([]);
		expect(planned.workerIntent).toBeUndefined();
	});

	it("records outcomes without applying fallback effects when no turn outcome handler is registered", async () => {
		const { deps, process } = createAgent({
			selectedTurnId: "address_review",
			lifecycleStatus: "active",
		});
		const registry = buildProcessActionRegistry({ processes: processGraphs });
		const planned = await buildTurnOutcomeWrites({
			process,
			projects: [],
			turnRecords: deps.turnRecords,
			processGraphs,
			payload: {
				instanceId: process.id,
				turnRecordId: "trn_polish_1",
				turnId: "address_review",
				turnType: "llm",
				outcome: "comments_addressed",
				params: { summary: "Addressed comments" },
			},
			processActionRegistry: registry,
		});
		expect("ok" in planned).toBe(false);
		if ("ok" in planned) return;
		expect(planned.processPatch).toMatchObject({
			selectedTurnId: "verify_build",
			lifecycleStatus: "error",
			currentExecution: { kind: "worker_start" },
		});
		expect(planned.turnStartWrites).toEqual([
			expect.objectContaining({
				kind: "create",
				input: expect.objectContaining({
					turnId: "verify_build",
					state: expect.objectContaining({ kind: "preparation_failed" }),
				}),
			}),
		]);
		expect(planned.extensionEvents).toEqual([
			{
				type: "turn_outcome",
				payload: {
					instanceId: process.id,
					turnRecordId: "trn_polish_1",
					turnId: "address_review",
					outcome: "comments_addressed",
					params: { summary: "Addressed comments" },
					turnResultMarkdown: null,
				},
			},
		]);
	});

	it("rejects outcomes not declared by the selected turn", async () => {
		const { deps, process } = createAgent({
			processId: "mr_polish_process",
			selectedTurnId: "fix_build",
			lifecycleStatus: "active",
		});
		const registry = buildProcessActionRegistry({ processes: processGraphs });
		const planned = await buildTurnOutcomeWrites({
			process,
			projects: [],
			turnRecords: deps.turnRecords,
			processGraphs,
			payload: {
				instanceId: process.id,
				turnRecordId: "trn_fix_1",
				turnId: "fix_build",
				turnType: "llm",
				outcome: "build_unfixable",
				params: {},
			},
			processActionRegistry: registry,
		});
		expect("ok" in planned).toBe(true);
		if (!("ok" in planned)) return;
		expect(planned.code).toBe("outcome_not_registered");
	});

	it("emits review_requested from process turn outcome handlers", async () => {
		const { deps, process } = createAgent({
			selectedTurnId: "implement",
			lifecycleStatus: "active",
		});
		const registry = buildProcessActionRegistry({
			processes: new Map([
				[
					"ticket_issue_process",
					makeProcess({
						turnOutcomeHandlers: {
							implement: async (event, ctx) => {
								if (event.outcome === "done") {
									ctx.emitEvent("review_requested", {
										changedProjects: Array.isArray(event.params.changedProjects)
											? event.params.changedProjects.filter(
													(value): value is string => typeof value === "string",
												)
											: [],
									});
								}
							},
						},
					}),
				],
			]),
		});
		const project = deps.projects.create({
			instanceId: process.id,
			key: "backend",
			repoLocator: "https://example.com/backend.git",
			baseBranch: "main",
			workBranch: "feature/test",
		});
		const planned = await buildTurnOutcomeWrites({
			process,
			projects: [project],
			turnRecords: deps.turnRecords,
			processGraphs,
			payload: {
				instanceId: process.id,
				turnRecordId: "trn_impl_1",
				turnId: "implement",
				turnType: "llm",
				outcome: "done",
				params: { summary: "done", changedProjects: ["backend"] },
			},
			processActionRegistry: registry,
		});
		expect("ok" in planned).toBe(false);
		if ("ok" in planned) return;
		expect(planned.extensionEvents).toEqual(
			expect.arrayContaining([
				{
					type: "review_requested",
					payload: { instanceId: process.id, changedProjects: ["backend"] },
				},
				{
					type: "turn_outcome",
					payload: {
						instanceId: process.id,
						turnRecordId: "trn_impl_1",
						turnId: "implement",
						outcome: "done",
						params: { summary: "done", changedProjects: ["backend"] },
						turnResultMarkdown: null,
					},
				},
			]),
		);
	});

	it("applies outcome state before following the declared outcome transition", async () => {
		const { deps } = createAgent({ selectedTurnId: "address_review", lifecycleStatus: "active" });
		const process = deps.processes.create({
			processId: "ticket_issue_process",
			selectedTurnId: "commit_and_complete",
			lifecycleStatus: "active",
			stateJson: JSON.stringify({ readyForHumanReview: false }),
		});
		const registry = buildProcessActionRegistry({
			processes: new Map([
				[
					"ticket_issue_process",
					compileProcess({
						...createTicketFixture(),
						stateCodec: {
							parse: (value: unknown) => {
								const record =
									typeof value === "object" && value !== null
										? (value as Record<string, unknown>)
										: {};
								return {
									readyForHumanReview: record.readyForHumanReview === true,
								};
							},
							serialize: (v: unknown) => v,
						},
						initialState: () => ({ readyForHumanReview: false }),
						server: {
							turnOutcomeHandlers: {
								commit_and_complete: async (_event, ctx) => {
									await ctx.transition({
										state: {
											readyForHumanReview: true,
										},
									});
								},
							},
						},
					}),
				],
			]),
		});
		const planned = await buildTurnOutcomeWrites({
			process,
			projects: [],
			turnRecords: deps.turnRecords,
			processGraphs,
			payload: {
				instanceId: process.id,
				turnRecordId: "trn_commit_1",
				turnId: "commit_and_complete",
				turnType: "llm",
				outcome: "committed",
				params: { summary: "committed" },
			},
			processActionRegistry: registry,
		});
		expect("ok" in planned).toBe(false);
		if ("ok" in planned) return;
		expect(planned.processPatch).toMatchObject({
			selectedTurnId: "implementation_review",
			lifecycleStatus: "waiting",
			stateJson: JSON.stringify({
				readyForHumanReview: true,
			}),
		});
	});

	it("returns safe outcome-planning failures without reducing them to operation_failed", async () => {
		const { deps, process } = createAgent();
		const registry = buildProcessActionRegistry({
			processes: new Map([
				[
					"ticket_issue_process",
					makeProcess({
						turnOutcomeHandlers: {
							generate_plan: () => {
								throw new SafeOutcomePlanningError(
									"invalid_candidates",
									"Candidate evidence is invalid",
								);
							},
						},
					}),
				],
			]),
		});
		const planned = await buildTurnOutcomeWrites({
			process,
			projects: [],
			turnRecords: deps.turnRecords,
			processGraphs,
			payload: {
				instanceId: process.id,
				turnRecordId: "trn_plan_1",
				turnId: "generate_plan",
				turnType: "llm",
				outcome: "plan_saved",
				params: {
					planMarkdown: "## Plan",
					acceptanceCriteria: ["A"],
					summary: "Initial plan",
				},
			},
			processActionRegistry: registry,
		});
		expect(planned).toEqual({
			ok: false,
			code: "invalid_candidates",
			message: "Candidate evidence is invalid",
		});
	});
});

it("rejects direct terminal submissions against the frozen union before running effects", async () => {
	const variant = (tag: string) => ({
		type: "object" as const,
		properties: { kind: { type: "string" as const, enum: [tag] } },
		required: ["kind"],
		additionalProperties: false,
	});
	let effects = 0;
	const turn = flow
		.llm("decide")
		.description("Decide")
		.prompt(() => "Decide")
		.outcomeTool("done", (outcome) =>
			outcome
				.description("Done")
				.union("action", [variant("skip"), variant("write")], { required: true })
				.strictSchema()
				.effect(() => {
					effects += 1;
				})
				.complete(),
		);
	const definition = flow
		.process("union_terminal_test")
		.displayName("Union test")
		.entry("decide")
		.codecs({
			params: { parse: () => ({}), serialize: (value) => value },
			state: { parse: () => ({}), serialize: (value) => value },
		})
		.initialState(() => ({}))
		.turn(turn)
		.define();
	const graphs = createProcessGraphRegistry([definition]);
	const registry = buildProcessActionRegistry({ processes: graphs });
	const deps = createTestDeps();
	const process = deps.processes.create({
		processId: definition.id,
		selectedTurnId: "decide",
		lifecycleStatus: "active",
	});
	const contract = resolveOutcomeContract(turn.definition, { params: {}, state: {} });
	contract.outcomes.done.parameters.action.anyOf = [variant("skip")];
	const submit = (action: unknown) =>
		buildTurnOutcomeWrites({
			process,
			projects: [],
			turnRecords: deps.turnRecords,
			processGraphs: graphs,
			processActionRegistry: registry,
			outcomeContract: { ...contract },
			payload: {
				instanceId: process.id,
				turnRecordId: "terminal",
				turnId: "decide",
				outcome: "done",
				params: { action },
			},
		});
	for (const invalid of [{ kind: "skip", placeholder: "none" }, { kind: "write" }, {}])
		expect(await submit(invalid)).toMatchObject({ ok: false, code: "invalid_action" });
	expect(effects).toBe(0);
	const accepted = await submit({ kind: "skip" });
	expect(accepted).not.toHaveProperty("ok", false);
	expect(effects).toBe(1);
});
