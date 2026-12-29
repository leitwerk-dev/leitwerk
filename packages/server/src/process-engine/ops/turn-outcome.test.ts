import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ResolvedTurnStart, TurnOutcomePayload } from "@leitwerk-dev/domain";
import {
	automaticTurn,
	type ExtensionProcessDefinition,
	emptyParamsCodec,
	llmTurn,
	mappedLlmTurn,
	requiredOutcomeMarkdown,
	resolveOutcomeContract,
	SafeOutcomePlanningError,
} from "@leitwerk-dev/process-sdk";
import { describe, expect, it, vi } from "vitest";
import { getDefaultConfig } from "../../config/config-loader.js";
import { createExtensionHost } from "../../extensions/extension-host.js";
import { buildProcessActionRegistry } from "../../process-action-registry.js";
import { createProcessOperationCoordinator } from "../../process-operation-coordinator.js";
import { createRecoveryBackoff } from "../../supervisor/recovery-backoff.js";
import { decideRecovery } from "../../supervisor/turn-recovery.js";
import { createAcceptedWorkerTurn } from "../../test-helpers/accepted-turn-start.js";
import { createFakeWorkerSupervisor } from "../../test-helpers/fake-worker-supervisor.js";
import { createOwnedTestDeps } from "../../test-helpers/owned-test-deps.js";
import {
	createFixtureAutomaticTurn,
	createFixtureProcess,
	createProcessGraphRegistry,
	createTicketFixture,
} from "../../test-helpers/process-fixtures.js";
import { createTestDeps } from "../../test-helpers/unit-deps.js";
import { createProcessEngine } from "../engine.js";
import { reconcileProcessesOnStartup } from "../startup-reconciliation.js";

function fixture(
	definition: ExtensionProcessDefinition,
	turnId: string,
	preparedStart?: Extract<ResolvedTurnStart, { kind: "llm" }>,
) {
	const deps = createOwnedTestDeps();
	const processGraphs = createProcessGraphRegistry([definition]);
	const registry = buildProcessActionRegistry({ processes: processGraphs });
	const extensionHost = createExtensionHost();
	const emit = vi.spyOn(extensionHost, "emit");
	const { id } = deps.processes.create({
		processId: definition.id,
		selectedTurnId: turnId,
		lifecycleStatus: "active",
	});
	const supervisor = createFakeWorkerSupervisor([id]);
	const engine = createProcessEngine({
		...deps,
		processGraphs,
		extensionHost,
		processOperations: createProcessOperationCoordinator(),
		getSupervisor: () => supervisor,
		getProcessActionRegistry: () => registry,
	});
	const turnType = definition.turns[turnId]?.kind === "automatic" ? "automatic" : "llm";
	const record = createAcceptedWorkerTurn(
		{ deps },
		{ instanceId: id, id: "attempt", status: "running", turnId, turnType },
		{ preparedStart },
	);
	const submit = (
		outcome: string,
		params: Record<string, unknown>,
		fields?: Partial<TurnOutcomePayload>,
	) =>
		engine.recordTurnOutcome(id, {
			instanceId: id,
			turnRecordId: record.id,
			turnId,
			turnType,
			outcome,
			params,
			turnResultMarkdown: "Result",
			...fields,
		});
	return { deps, id, submit, emit, supervisor };
}

const plan = { summary: "Initial plan", planMarkdown: "## Plan", acceptanceCriteria: ["A"] };

describe("turn outcomes", () => {
	it("checks worker state against the codec even on a static route without handlers", async () => {
		const { submit, deps, id, emit } = fixture(
			{
				...createFixtureProcess({
					id: "check",
					entry: "verify",
					turns: {
						verify: automaticTurn({
							description: "Verify",
							run: () => ({ outcome: "done" }),
							turnEnd: { outcome: "done", params: {}, complete: true },
						}),
					},
				}),
				stateCodec: {
					parse(value) {
						if (value === "invalid") throw new Error("Invalid state");
						return value;
					},
					serialize: (value) => value,
				},
			},
			"verify",
		);
		expect(await submit("done", {}, { state: "invalid" })).toMatchObject({
			ok: false,
			stage: "pre_commit",
		});
		expect(deps.processes.getById(id)?.stateJson).toBeNull();
		expect(deps.turnRecords.getById("attempt")?.status).toBe("running");
		expect(emit).not.toHaveBeenCalled();
	});

	it("uses the declared markdown parameter when the worker sends malformed optional text", async () => {
		const { submit, deps, id } = fixture(
			createFixtureProcess({
				id: "report",
				entry: "publish",
				turns: {
					publish: automaticTurn({
						description: "Publish",
						run: () => ({ outcome: "done" }),
						outcomes: {
							done: {
								description: "Done",
								parameters: { body: { type: "string", required: true, description: "Body" } },
								publishedProduct: "report",
								turnResultMarkdownParameter: "body",
								complete: true,
							},
						},
					}),
				},
			}),
			"publish",
		);
		const malformed = JSON.parse(
			'{"turnResultMarkdown":42,"resultSummary":true,"resultPiEntryId":42}',
		);
		expect(await submit("done", { body: "  Body  " }, malformed)).toMatchObject({ ok: true });
		expect(deps.turnRecords.getById("attempt")).toMatchObject({
			turnResultMarkdown: "  Body  ",
			resultPiEntryId: "automatic:attempt:report",
		});
		expect(
			deps.turnAnnotations.findByKey(id, "turn_milestone:attempt")?.payload,
		).not.toHaveProperty("resultSummary");
	});

	it("applies handlers in order and persists their inputs and events before notifying extensions", async () => {
		const prepared = { evidence: ["ev-1"] };
		const definition: ExtensionProcessDefinition = {
			...createTicketFixture(),
			server: {
				turnOutcomeHandlers: {
					generate_plan: [
						async (event, ctx) => {
							expect(event.prepared).toEqual(prepared);
							await ctx.transition({
								turnId: "plan_review",
								lifecycleStatus: "waiting",
								state: {},
							});
							ctx.applyLifecycleEffects?.({ processPatch: { planRevision: 1 } });
							ctx.emitEvent("plan_saved", { planRevision: 1, ...plan });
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
			},
		};
		const { deps, id, submit, emit } = fixture(definition, "generate_plan");
		deps.events.create({
			instanceId: id,
			eventType: "turn.prepared",
			data: { turnRecordId: "attempt", data: prepared },
		});
		const result = await submit("plan_saved", plan);
		expect(result).toMatchObject({
			ok: true,
			process: {
				selectedTurnId: "plan_review",
				lifecycleStatus: "waiting",
				planRevision: 2,
				stateJson: "{}",
			},
		});
		expect(deps.inputs.listByInstance(id).map((input) => input.bodyMarkdown)).toEqual([
			"First",
			"Second",
		]);
		expect(
			deps.events
				.listByInstance(id)
				.reverse()
				.map((e) => e.eventType),
		).toEqual([
			"turn.prepared",
			"turn_outcome_recorded",
			"plan_saved",
			"turn_selected",
			"turn.lifecycle",
		]);
		expect(emit).toHaveBeenCalledWith("plan_saved", { instanceId: id, planRevision: 1, ...plan });
		expect(emit).toHaveBeenCalledWith("turn_outcome", {
			instanceId: id,
			turnRecordId: "attempt",
			turnId: "generate_plan",
			outcome: "plan_saved",
			params: plan,
			turnResultMarkdown: "Result",
		});
	});

	it("follows a declared route when a handler reselects the active LLM turn", async () => {
		const { submit, deps, id } = fixture(
			{
				...createTicketFixture(),
				server: {
					turnOutcomeHandlers: {
						generate_plan: async (_event, ctx) => {
							await ctx.transition({ turnId: "generate_plan" });
						},
					},
				},
			},
			"generate_plan",
		);
		expect(await submit("plan_saved", plan)).toMatchObject({
			ok: true,
			process: {
				selectedTurnId: "plan_review",
				lifecycleStatus: "waiting",
				currentExecution: null,
			},
		});
		expect(deps.turnStarts.listByInstance(id)).toHaveLength(1);
	});

	it.each(["automatic", "llm"])("honors a wait on the same %s turn", async (kind) => {
		const created = {
			description: "Wait for an external event",
			parameters: {},
			effect: () => ({ processPatch: { lifecycleStatus: "waiting" as const } }),
		};
		const definition = createFixtureProcess({
			id: "delivery",
			entry: "deliver",
			turns: {
				deliver:
					kind === "automatic"
						? automaticTurn({
								description: "Deliver",
								run: () => ({ outcome: "created" }),
								outcomes: { created },
							})
						: llmTurn({
								description: "Deliver",
								prompt: "Deliver",
								outcomes: {
									created: {
										...created,
										branches: { again: { to: "deliver" } },
										choose: () => "again",
									},
								},
							}),
			},
		});
		const { submit, deps, id, supervisor } = fixture(definition, "deliver");
		expect(await submit("created", {})).toMatchObject({
			ok: true,
			process: { selectedTurnId: "deliver", lifecycleStatus: "waiting", currentExecution: null },
		});
		expect(deps.turnStarts.listByInstance(id)).toHaveLength(1);
		expect(supervisor.spawnCalls).toEqual([]);
	});

	it.each([
		true,
		false,
	])("applies the declared automatic route after reselection (complete=%s)", async (complete) => {
		const deliver = createFixtureAutomaticTurn();
		deliver.turnEnd = { outcome: "done", complete };
		const { submit, deps, id, supervisor } = fixture(
			{
				...createFixtureProcess({ id: "delivery", entry: "deliver", turns: { deliver } }),
				server: {
					turnOutcomeHandlers: {
						deliver: (_event, ctx) => ctx.transition({ turnId: "deliver" }),
					},
				},
			},
			"deliver",
		);
		expect(await submit("done", {})).toMatchObject({
			ok: true,
			process: {
				selectedTurnId: complete ? null : "deliver",
				lifecycleStatus: complete ? "completed" : "active",
				currentExecution: complete ? null : { kind: "worker_start" },
			},
		});
		expect(deps.turnStarts.listByInstance(id)).toHaveLength(complete ? 1 : 2);
		expect(supervisor.stopCalls).toHaveLength(1);
		expect(supervisor.spawnCalls).toEqual(complete ? [] : [id]);
	});

	it("links the milestone to the start reached after skipping an empty mapped turn", async () => {
		const { submit, deps, id } = fixture(
			createFixtureProcess({
				id: "delivery",
				entry: "load",
				turns: {
					load: automaticTurn({
						description: "Load",
						run: () => ({ outcome: "done" }),
						turnEnd: { outcome: "done", to: "review" },
					}),
					review: mappedLlmTurn({
						description: "Review",
						prompt: "Review",
						outcomes: { done: { description: "Done", parameters: {} } },
						forEach: {
							items: () => [],
							itemCodec: emptyParamsCodec,
							resultCodec: emptyParamsCodec,
							key: () => "item",
							yields: { done: () => ({}) },
							collect: ({ state }) => state,
							routing: { kind: "static", to: "publish" },
						},
					}),
					publish: createFixtureAutomaticTurn(),
				},
			}),
			"load",
		);
		expect(await submit("done", {})).toMatchObject({
			ok: true,
			process: { selectedTurnId: "publish" },
		});
		const start = deps.turnStarts.listByInstance(id).find((start) => start.turnId === "publish");
		expect(start).toBeDefined();
		expect(deps.turnAnnotations.findByKey(id, "turn_milestone:attempt")?.payload).toMatchObject({
			selectedTurnIdAfter: "publish",
			targetStartId: start?.id,
			targetTurnRecordId: start?.proposedTurnRecordId,
		});
	});

	it("requires the completion and matching snapshot for recovery-enabled LLM turns", async () => {
		const { deps, id, submit } = fixture(createTicketFixture(), "address_review");
		const resultPiEntryId = "result";
		const report = () =>
			submit("comments_addressed", { summary: "Addressed comments" }, { resultPiEntryId });
		const record = (eventType: string, digest?: string) =>
			deps.events.create({
				instanceId: id,
				eventType,
				data: { turnRecordId: "attempt", resultPiEntryId, digest },
			});
		record("turn.recovery_enabled");
		expect(await report()).toMatchObject({ ok: false, code: "stale_turn_record" });
		record("turn.completion_recorded", "a".repeat(64));
		expect(await report()).toMatchObject({ ok: false, code: "stale_turn_record" });
		record("turn.snapshot_committed", "b".repeat(64));
		expect(await report()).toMatchObject({ ok: false, code: "stale_turn_record" });
		expect(deps.turnRecords.getById("attempt")?.status).toBe("running");
		record("turn.snapshot_committed", "a".repeat(64));
		expect(await report()).toMatchObject({ ok: true });
	});

	it("reopens SQLite during snapshot backoff and reconciles a lost terminal reply without a second transition", async ({
		onTestFinished,
	}) => {
		const dir = mkdtempSync(join(tmpdir(), "lw-restart-"));
		onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
		const sqlitePath = join(dir, "state.sqlite");
		const original = createTestDeps({ sqlitePath });
		const definition = createTicketFixture();
		const turnId = "address_review";
		const { id } = original.processes.create({
			processId: definition.id,
			selectedTurnId: turnId,
			lifecycleStatus: "active",
		});
		const turn = createAcceptedWorkerTurn(
			{ deps: original },
			{ instanceId: id, id: "attempt", turnId, turnType: "llm", status: "running" },
		);
		const identity = {
			turnRecordId: turn.id,
			resultPiEntryId: "pi-result",
			digest: "a".repeat(64),
		};
		const clock = vi.spyOn(Date, "now").mockReturnValue(100000);
		onTestFinished(() => {
			clock.mockRestore();
		});
		const supervisor = createFakeWorkerSupervisor([id]);
		const report = vi.fn();
		const request = (
			repos: typeof original,
			operation: "snapshot" | "completion" | "terminal",
			requestId: string,
		) =>
			decideRecovery(
				repos,
				id,
				{ ...identity, operation, requestId, ...(operation === "snapshot" ? { status: 500 } : {}) },
				Date.now(),
				() => 0.5,
			);
		expect(request(original, "completion", "done").decision).toBe("allow");
		expect(request(original, "snapshot", "first").delayMs).toBe(5000);
		clock.mockReturnValue(105000);
		expect(request(original, "snapshot", "first").decision).toBe("allow");
		expect(request(original, "snapshot", "second").delayMs).toBe(30000);
		const first = createRecoveryBackoff(original, () => supervisor, report);
		expect(first.defer(id, turn.id, supervisor.getWorker(id)?.workerId)).toBe(true);
		expect(supervisor.getWorker(id)).toBeUndefined();
		original.db.$client.close();
		const deps = createOwnedTestDeps({ sqlitePath });
		const restarted = createRecoveryBackoff(deps, () => supervisor, report);
		const processGraphs = createProcessGraphRegistry([definition]);
		const registry = buildProcessActionRegistry({ processes: processGraphs });
		const config = getDefaultConfig();
		config.workers.resume_on_boot = true;
		await reconcileProcessesOnStartup({
			...deps,
			config,
			supervisor,
			commands: {},
			processActionRegistry: registry,
			deferRecovery: restarted.defer,
		});
		clock.mockReturnValue(134999);
		restarted.tick();
		expect(supervisor.getWorker(id)).toBeUndefined();
		clock.mockReturnValue(135000);
		restarted.tick();
		restarted.tick();
		expect(supervisor.spawnCalls).toEqual([id]);
		expect(request(deps, "completion", "replacement").decision).toBe("allow");
		deps.events.create({ instanceId: id, eventType: "turn.snapshot_committed", data: identity });
		const extensionHost = createExtensionHost();
		const emit = vi.spyOn(extensionHost, "emit");
		const engine = createProcessEngine({
			...deps,
			processGraphs,
			extensionHost,
			processOperations: createProcessOperationCoordinator(),
			getSupervisor: () => supervisor,
			getProcessActionRegistry: () => registry,
		});
		expect(
			await engine.recordTurnOutcome(id, {
				instanceId: id,
				turnRecordId: turn.id,
				turnId,
				turnType: "llm",
				resultPiEntryId: identity.resultPiEntryId,
				outcome: "comments_addressed",
				params: { summary: "Addressed comments" },
				turnResultMarkdown: "Result",
			}),
		).toMatchObject({ ok: true });
		expect(request(deps, "terminal", "lost").decision).toBe("committed");
		expect(emit.mock.calls.filter(([name]) => name === "turn_outcome")).toHaveLength(1);
		expect(
			deps.turnStarts.listByInstance(id).filter((s) => s.turnId === "verify_build"),
		).toHaveLength(1);
		expect(report).not.toHaveBeenCalled();
	});

	it("reserves the next LLM start without creating an attempt when no handler overrides the route", async () => {
		const { submit, deps, id, emit } = fixture(createTicketFixture(), "address_review");
		const result = await submit("comments_addressed", { summary: "Addressed comments" });
		expect(result).toMatchObject({
			ok: true,
			process: { selectedTurnId: "verify_build", currentExecution: { kind: "worker_start" } },
		});
		const current = result.process?.currentExecution;
		expect(current?.kind === "worker_start" && deps.turnStarts.getById(current.id)).toMatchObject({
			turnId: "verify_build",
			state: { kind: "preparation_failed" },
		});
		expect(deps.turnRecords.listByInstance(id)).toMatchObject([
			{ id: "attempt", status: "succeeded" },
		]);
		expect(emit).toHaveBeenCalledWith(
			"turn_outcome",
			expect.objectContaining({ outcome: "comments_addressed" }),
		);
	});

	it("rejects undeclared outcomes without completing the attempt", async () => {
		const { submit, deps } = fixture(createTicketFixture(), "fix_build");
		expect(await submit("build_unfixable", {})).toMatchObject({
			ok: false,
			code: "outcome_not_registered",
		});
		expect(deps.turnRecords.getById("attempt")?.status).toBe("running");
	});

	it("validates changed projects before emitting a review request", async () => {
		const { submit, deps, id, emit } = fixture(
			{
				...createTicketFixture(),
				server: {
					turnOutcomeHandlers: {
						implement: async (event, ctx) => {
							ctx.emitEvent("review_requested", {
								changedProjects: event.params.changedProjects as string[],
							});
						},
					},
				},
			},
			"implement",
		);
		const params = { summary: "done", changedProjects: ["backend"] };
		expect(await submit("done", params)).toMatchObject({ ok: false });
		expect(emit).not.toHaveBeenCalled();
		deps.projects.create({
			instanceId: id,
			key: "backend",
			repoLocator: "https://example.com/backend.git",
			baseBranch: "main",
			workBranch: "feature/test",
		});
		expect(await submit("done", params)).toMatchObject({ ok: true });
		expect(emit).toHaveBeenCalledWith("review_requested", {
			instanceId: id,
			changedProjects: ["backend"],
		});
		expect(emit).toHaveBeenCalledWith("turn_outcome", expect.objectContaining({ params }));
	});

	it("applies a state-only handler before following the declared outcome route", async () => {
		const { submit } = fixture(
			{
				...createTicketFixture(),
				server: {
					turnOutcomeHandlers: {
						commit_and_complete: async (_event, ctx) => {
							await ctx.transition({ state: { readyForHumanReview: true } });
						},
					},
				},
			},
			"commit_and_complete",
		);
		expect(await submit("committed", { summary: "committed" })).toMatchObject({
			ok: true,
			process: {
				selectedTurnId: "implementation_review",
				lifecycleStatus: "waiting",
				stateJson: JSON.stringify({ readyForHumanReview: true }),
			},
		});
	});

	it("reports safe handler errors without committing partial work", async () => {
		const { submit, deps, id, emit } = fixture(
			{
				...createTicketFixture(),
				server: {
					turnOutcomeHandlers: {
						generate_plan: (_event, ctx) => {
							ctx.queueInput({
								source: "action_prompt",
								kind: "instruction",
								bodyMarkdown: "Discard",
							});
							throw new SafeOutcomePlanningError(
								"invalid_candidates",
								"Candidate evidence is invalid",
							);
						},
					},
				},
			},
			"generate_plan",
		);
		expect(await submit("plan_saved", plan)).toMatchObject({
			ok: false,
			stage: "pre_commit",
			code: "invalid_candidates",
			message: "Candidate evidence is invalid",
		});
		expect(deps.inputs.listByInstance(id)).toEqual([]);
		expect(deps.events.listByInstance(id)).toEqual([]);
		expect(emit).not.toHaveBeenCalled();
	});

	it("validates the frozen union on the accepted start before running effects", async () => {
		const variant = (tag: string) => ({
			type: "object" as const,
			properties: { kind: { type: "string" as const, enum: [tag] } },
			required: ["kind"],
			additionalProperties: false,
		});
		const effect = vi.fn(() => undefined);
		const turn = llmTurn({
			description: "Decide",
			prompt: "Decide",
			turnResultMarkdown: requiredOutcomeMarkdown,
			outcomes: {
				done: {
					description: "Done",
					parameters: {
						action: { description: "", anyOf: [variant("skip"), variant("write")], required: true },
					},
					strictSchema: true,
					effect,
					complete: true,
				},
			},
		});
		const definition = createFixtureProcess({
			id: "union_terminal_test",
			entry: "decide",
			turns: { decide: turn },
		});
		const contract = resolveOutcomeContract(turn, { params: {}, state: {} });
		contract.outcomes.done.parameters.action.anyOf = [variant("skip")];
		const { submit } = fixture(definition, "decide", {
			kind: "llm",
			outcomeContract: JSON.parse(JSON.stringify(contract)),
			model: { profileId: "p", providerId: "provider", modelId: "m", thinkingLevel: "off" },
			providerOptions: {},
			providerWorkerConfig: null,
			piResourceSnapshotDigest: "digest",
			workerRuntimeProfileId: "local",
			piSettings: {},
		});
		for (const action of [{ kind: "skip", placeholder: "none" }, { kind: "write" }, {}])
			expect(await submit("done", { action })).toMatchObject({ ok: false, code: "invalid_action" });
		expect(effect).not.toHaveBeenCalled();
		expect(await submit("done", { action: { kind: "skip" } })).toMatchObject({ ok: true });
		expect(effect).toHaveBeenCalledOnce();
	});

	it("strips null optional parameters before validation, recording, and effects", async () => {
		let seenParams: Record<string, unknown> | undefined;
		const definition = createFixtureProcess({
			id: "strip_nulls",
			entry: "decide",
			turns: {
				decide: llmTurn({
					description: "Decide",
					prompt: "Decide",
					outcomes: {
						done: {
							description: "Done",
							parameters: {
								summary: { type: "string", required: true, description: "Summary" },
								note: { type: "string", description: "Optional note" },
							},
							effect: ({ event }) => {
								seenParams = event.params;
								return undefined;
							},
							complete: true,
						},
					},
				}),
			},
		});
		const { submit, deps, id, emit } = fixture(definition, "decide");
		expect(await submit("done", { summary: "ok", note: null })).toMatchObject({ ok: true });
		expect(seenParams).toEqual({ summary: "ok" });
		const recorded = deps.events
			.listByInstance(id)
			.find((event) => event.eventType === "turn_outcome_recorded");
		expect(recorded?.data).toMatchObject({ params: { summary: "ok" } });
		expect((recorded?.data as { params: Record<string, unknown> }).params).not.toHaveProperty(
			"note",
		);
		expect(emit).toHaveBeenCalledWith(
			"turn_outcome",
			expect.objectContaining({ params: { summary: "ok" } }),
		);
	});
});
