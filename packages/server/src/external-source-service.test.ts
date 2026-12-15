import {
	automaticTurn,
	createEmptyStructuralProcessState,
	defineProcess,
	type ExternalActionSource,
	type ExternalSourceResolveContext,
	emptyParamsCodec,
	humanTurn,
	llmTurn,
	requiredAssistantMarkdown,
	requiredOutcomeMarkdown,
} from "@leitwerk-dev/process-sdk";
import { describe, expect, it, vi } from "vitest";
import { getDefaultConfig } from "./config/config-loader.js";
import { createExternalSourceService } from "./external-source-service.js";
import { buildProcessActionRegistry } from "./process-action-registry.js";
import { accept } from "./process-engine/decision.js";
import { createProcessEngine } from "./process-engine/engine.js";
import { defineOperation } from "./process-engine/operation.js";
import { createEngineRunner } from "./process-engine/runner.js";
import type { ProcessEngine } from "./process-engine/types.js";
import { createProcessOperationCoordinator } from "./process-operation-coordinator.js";
import { createFakeWorkerSupervisor } from "./test-helpers/fake-worker-supervisor.js";
import { createOwnedTestDeps as createTestDeps } from "./test-helpers/owned-test-deps.js";
import { createProcessGraphRegistry } from "./test-helpers/process-fixtures.js";
import { prepareSuccessfulLlmTurnStarts as createSuccessfulLlmTurnStarts } from "./test-helpers/turn-start-preflight-fixtures.js";
import { createTurnWaitService } from "./turn-wait-service.js";

const stateCodec = {
	parse(value: unknown): Record<string, unknown> {
		return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
	},
	serialize(value: Record<string, unknown>): unknown {
		return value;
	},
};

function source(overrides: Partial<ExternalActionSource> = {}): ExternalActionSource {
	return {
		kind: "example.file.presence",
		label: "Example file",
		description: "Wait for the example file",
		config: { path: "/tmp/example" },
		...overrides,
	};
}

function createLlmTestConfig() {
	const config = getDefaultConfig();
	config.pi.default_model_profile = "fixture-profile";
	config.pi.model_profiles = [
		{ id: "fixture-profile", provider: "fixture-provider", model_id: "fixture-model" },
	];
	return config;
}

const prepareSuccessfulLlmTurnStarts = createSuccessfulLlmTurnStarts();

function createHarness(
	options: {
		fileDoneSource?: ExternalActionSource;
		fileDoneWhen?: (ctx: ExternalSourceResolveContext) => boolean;
	} = {},
) {
	const processDef = defineProcess<Record<string, never>, Record<string, unknown>>({
		id: "external_source_process",
		displayName: "External Source Process",
		entry: "review",
		paramsCodec: emptyParamsCodec,
		stateCodec,
		initialState: () => ({ ...createEmptyStructuralProcessState() }),
		turns: {
			review: humanTurn({
				description: "Review",
				actions: { accept: { label: "Accept", acceptanceState: "accepted", complete: true } },
				externalActions: {
					file_done: {
						id: "file_done",
						source: options.fileDoneSource ?? source(),
						label: "File done",
						description: "Complete from file",
						when: options.fileDoneWhen,
						complete: true,
					},
					file_instruction: {
						id: "file_instruction",
						source: source({ kind: "example.file.instruction", inputMode: "instruction" }),
						label: "File instruction",
						description: "Revise from file",
						publishInput: { productName: "message", inputField: "instruction" },
						to: "draft",
					},
				},
			}),
			draft: llmTurn({
				description: "Draft",
				waitFor: ({ state }) => !!state.productRefs,
				optionalConsumedProducts: ["message"],
				prompt: ({ input }) => input.message ?? "draft",
				turnResultMarkdown: requiredAssistantMarkdown,
				turnEnd: { outcome: "drafted", to: "review" },
			}),
		},
	});
	const deps = createTestDeps();
	const processGraphs = createProcessGraphRegistry([processDef]);
	const processActionRegistry = buildProcessActionRegistry({
		processes: processGraphs,
	});
	const supervisor = createFakeWorkerSupervisor();
	const engineDeps = {
		...deps,
		config: createLlmTestConfig(),
		processOperations: createProcessOperationCoordinator(),
		getSupervisor: () => supervisor,
		processGraphs,
		getProcessActionRegistry: () => processActionRegistry,
		prepareTurnStarts: prepareSuccessfulLlmTurnStarts,
	};
	const commands = { run: createEngineRunner(engineDeps) } as unknown as ProcessEngine;
	const service = createExternalSourceService({
		...deps,
		commands,
		processActionRegistry,
	});
	return { deps, processActionRegistry, processGraphs, service };
}

function createWaitingProcess(deps: ReturnType<typeof createTestDeps>) {
	return deps.processes.create({
		processId: "external_source_process",
		selectedTurnId: "review",
		lifecycleStatus: "waiting",
		paramsJson: "{}",
		stateJson: JSON.stringify({
			...createEmptyStructuralProcessState(),
		}),
	});
}

describe("ExternalSourceService", () => {
	it.each([
		"automatic",
		"llm",
	] as const)("treats %s external events as readiness wakeups without starts, leases or turn records", async (kind) => {
		const predicate = vi.fn(() => false);
		const work = {
			description: "Work",
			waitFor: predicate,
			externalActions: {
				changed: { id: "changed", source: source(), label: "Fix MR", to: "work" },
			},
		};
		const turn =
			kind === "automatic"
				? automaticTurn({
						...work,
						run: () => ({ outcome: "done", params: {} }),
						outcomes: {
							done: {
								description: "Wait",
								parameters: {},
								effect: () => ({ processPatch: { lifecycleStatus: "waiting" } }),
							},
						},
					})
				: llmTurn({
						...work,
						prompt: "Work",
						turnResultMarkdown: requiredOutcomeMarkdown,
						outcomes: { done: { description: "Done", parameters: {}, complete: true } },
					});
		const definition = defineProcess({
			id: "observed_worker",
			displayName: "Observed worker",
			entry: "work",
			paramsCodec: stateCodec,
			stateCodec,
			initialState: () => ({}),
			turns: { work: turn },
		});
		const deps = createTestDeps();
		const processGraphs = createProcessGraphRegistry([definition]);
		const registry = buildProcessActionRegistry({ processes: processGraphs });
		const supervisor = createFakeWorkerSupervisor();
		const commands = createProcessEngine({
			...deps,
			processGraphs,
			processOperations: createProcessOperationCoordinator(),
			getSupervisor: () => supervisor,
		});
		const process = deps.processes.create({
			processId: definition.id,
			stateJson: "{}",
			paramsJson: "{}",
		});
		const service = createExternalSourceService({
			...deps,
			commands,
			processActionRegistry: registry,
		});
		const waits = createTurnWaitService({
			...deps,
			processGraphs,
			registry,
			commands,
			require() {
				throw new Error("No adapters");
			},
		});
		expect(await commands.startProcess(process.id, "work")).toMatchObject({ ok: true });
		await service.reconcileAllArmings();
		expect(service.listArmed("example.file.presence")).toHaveLength(1);
		expect(
			registry.getSelectedTurnSummary(
				definition.id,
				deps.processes.getById(process.id) ?? process,
				[],
			)?.externalTriggers,
		).toEqual([expect.objectContaining({ label: "Fix MR", externalActionId: "changed" })]);
		for (let i = 0; i < 25; i++) {
			expect(
				await service.fire({
					instanceId: process.id,
					armingId: "work:changed",
					event: { changed: true },
				}),
			).toMatchObject({ ok: true });
			await waits.check(process.id);
		}
		expect(predicate).toHaveBeenCalledTimes(1);
		expect(deps.processes.getById(process.id)).toMatchObject({
			selectedTurnId: "work",
			lifecycleStatus: "waiting",
			currentExecution: null,
		});
		expect(deps.turnStarts.listByInstance(process.id)).toEqual([]);
		expect(deps.turnRecords.listByInstance(process.id)).toEqual([]);
		expect(deps.leases.listByInstance(process.id)).toEqual([]);
		expect(supervisor.spawnCalls).toEqual([]);
	});
	it("does not arm an external action whose process condition is false", async () => {
		const { deps, service } = createHarness({ fileDoneWhen: () => false });
		const process = createWaitingProcess(deps);

		await service.reconcileAllArmings();

		expect(service.listArmed("example.file.presence")).toEqual([]);
		expect(
			deps.events
				.listByInstance(process.id, 10)
				.some((event) => event.data.armingId === "review:file_done"),
		).toBe(false);
	});

	it("lists selected-turn external action armings and completes them", async () => {
		const { deps, service } = createHarness();
		const process = createWaitingProcess(deps);

		await service.reconcileAllArmings();
		const armed = service.listArmed("example.file.presence");

		expect(armed).toEqual([
			expect.objectContaining({
				id: "review:file_done",
				instanceId: process.id,
				turnId: "review",
				externalActionId: "file_done",
				source: expect.objectContaining({ kind: "example.file.presence" }),
			}),
		]);
		expect(deps.events.listByInstance(process.id, 10)).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					eventType: "external_source_armed",
					data: expect.objectContaining({
						armingId: "review:file_done",
						externalActionId: "file_done",
						sourceKind: "example.file.presence",
					}),
				}),
			]),
		);

		const result = await service.fire({
			instanceId: process.id,
			armingId: "review:file_done",
			event: { path: "/tmp/example", pollInterval: "1s" },
		});

		expect(result.ok).toBe(true);
		expect(deps.processes.getById(process.id)).toMatchObject({
			selectedTurnId: null,
			lifecycleStatus: "completed",
		});
		expect(deps.turnRecords.listByInstance(process.id)).toEqual([
			expect.objectContaining({
				turnId: "review",
				turnType: "external",
				status: "succeeded",
			}),
		]);
		expect(deps.turnAnnotations.listByInstance(process.id)).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					annotationType: "external_trigger",
					payload: expect.objectContaining({
						externalActionId: "file_done",
						sourceKind: "example.file.presence",
					}),
				}),
			]),
		);
		expect(deps.events.listByInstance(process.id, 20)).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					eventType: "external_source_consumed",
					data: expect.objectContaining({ path: "/tmp/example", pollInterval: "1s" }),
				}),
			]),
		);
	});

	it("requires instance identity when two processes expose the same arming id", async () => {
		const { deps, service } = createHarness();
		const processA = createWaitingProcess(deps);
		const processB = createWaitingProcess(deps);

		const duplicateArmings = service.listArmed("example.file.presence").map((arming) => arming.id);
		expect(duplicateArmings).toHaveLength(2);
		expect(new Set(duplicateArmings)).toEqual(new Set(["review:file_done"]));

		const result = await service.fire({
			instanceId: processB.id,
			armingId: "review:file_done",
			event: { path: "/tmp/b" },
		});

		expect(result.ok).toBe(true);
		expect(deps.processes.getById(processA.id)).toMatchObject({
			selectedTurnId: "review",
			lifecycleStatus: "waiting",
		});
		expect(deps.processes.getById(processB.id)).toMatchObject({
			selectedTurnId: null,
			lifecycleStatus: "completed",
		});
	});

	it("serves repeated provider reads from reconciled armings without rescanning processes", async () => {
		const { deps, service } = createHarness();
		const processA = createWaitingProcess(deps);
		createWaitingProcess(deps);
		const listAll = vi.spyOn(deps.processes, "listAll");
		const getById = vi.spyOn(deps.processes, "getById");

		await service.reconcileAllArmings();
		listAll.mockClear();
		getById.mockClear();

		expect(service.listArmed("example.file.presence")).toHaveLength(2);
		expect(service.listArmed("example.file.instruction")).toHaveLength(2);
		expect(listAll).not.toHaveBeenCalled();
		expect(getById).not.toHaveBeenCalled();

		service.invalidateArmings(processA.id);
		expect(service.listArmed("example.file.presence")).toHaveLength(2);
		expect(getById).toHaveBeenCalledTimes(1);
		expect(getById).toHaveBeenCalledWith(processA.id);
		expect(listAll).not.toHaveBeenCalled();
	});

	it("instance-scoped arming reconciliation does not duplicate other processes' armed events", async () => {
		const { deps, service } = createHarness();
		const processA = createWaitingProcess(deps);
		const processB = createWaitingProcess(deps);

		await service.reconcileAllArmings();
		await service.reconcileArmings(processA.id);
		await service.reconcileAllArmings();

		const processBArmedEvents = deps.events
			.listByInstance(processB.id, 20)
			.filter((event) => event.eventType === "external_source_armed");
		expect(processBArmedEvents).toHaveLength(2);
		expect(
			processBArmedEvents.filter((event) => event.data.armingId === "review:file_done"),
		).toHaveLength(1);
	});

	it("maps after-success arming reconciliation failures to post-commit failures", async () => {
		const resolverError = new Error("resolver exploded with secret details");
		const { deps, processActionRegistry, processGraphs } = createHarness({
			fileDoneSource: source({
				resolve() {
					throw resolverError;
				},
			}),
		});
		const process = createWaitingProcess(deps);
		let run: ReturnType<typeof createEngineRunner>;
		const service = createExternalSourceService({
			...deps,
			commands: {
				run: ((operation: never, input: never) => run(operation, input)) as ProcessEngine["run"],
			} as ProcessEngine,
			processActionRegistry,
		});
		run = createEngineRunner(
			{
				...deps,
				processOperations: createProcessOperationCoordinator(),
				getSupervisor: () => undefined,
				processGraphs,
			},
			{
				afterSuccess: async (instanceId) => {
					await service.reconcileArmings(instanceId);
				},
			},
		);
		const MarkCommitted = defineOperation<"mark_committed", { instanceId: string }, void>({
			kind: "mark_committed",
			decide(ctx) {
				return accept({
					writes: {
						events: [
							{
								instanceId: ctx.instanceId,
								eventType: "marker_committed",
								data: { committed: true },
							},
						],
					},
				});
			},
		});

		const result = await run(MarkCommitted, { instanceId: process.id });

		expect(result).toMatchObject({
			ok: false,
			code: "post_commit_failed",
			stage: "post_commit",
			process: { id: process.id },
		});
		if (result.ok) return;
		expect(result.message).toBe("Process operation failed after commit");
		expect(result.message).not.toContain("secret details");
		expect(deps.events.listByInstance(process.id, 10)).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					eventType: "marker_committed",
					data: { committed: true },
				}),
			]),
		);
		expect(
			deps.events
				.listByInstance(process.id, 10)
				.filter((event) => event.eventType === "external_source_armed"),
		).toEqual([]);
	});

	it("does not write armed events when the engine arming operation fails", async () => {
		const { deps, processActionRegistry } = createHarness();
		const process = createWaitingProcess(deps);
		const service = createExternalSourceService({
			...deps,
			commands: {
				async run() {
					return {
						ok: false,
						code: "record_failed",
						message: "record failed",
						stage: "pre_commit",
					} as const;
				},
			} as unknown as ProcessEngine,
			processActionRegistry,
		});

		await expect(service.reconcileAllArmings()).rejects.toThrow("record failed");
		expect(deps.events.listByInstance(process.id, 10)).toEqual([]);
	});

	it("does not implicitly queue instruction-mode process input", async () => {
		const { deps, service } = createHarness();
		const process = createWaitingProcess(deps);

		const result = await service.fire({
			instanceId: process.id,
			armingId: "review:file_instruction",
			input: { instruction: "Please revise this file." },
			event: { path: "/tmp/example-instruction" },
		});

		if (!result.ok) {
			throw new Error(JSON.stringify(result));
		}
		expect(deps.processes.getById(process.id)).toMatchObject({
			selectedTurnId: "draft",
			lifecycleStatus: "waiting",
			currentExecution: null,
		});
		expect(deps.inputs.listByInstance(process.id)).toEqual([]);
		const [externalTurnRecord] = deps.turnRecords.listByInstance(process.id);
		expect(externalTurnRecord).toMatchObject({
			turnId: "review",
			turnType: "external",
			turnResultMarkdown: "Please revise this file.",
		});
		expect(JSON.parse(deps.processes.getById(process.id)?.stateJson ?? "{}")).toMatchObject({
			productRefs: {
				message: { turnRecordId: externalTurnRecord?.id },
			},
		});
	});

	it("coalesces queued fires by merge key before draining", async () => {
		const { deps, service } = createHarness();
		const process = createWaitingProcess(deps);

		const first = await service.fire({
			instanceId: process.id,
			armingId: "review:file_instruction",
			input: { instruction: "First" },
			event: { path: "/tmp/first" },
		});
		expect(first.ok).toBe(true);

		const second = await service.fire({
			instanceId: process.id,
			armingId: "review:file_instruction",
			input: { instruction: "Second", text: "Ignored by instruction precedence" },
			event: { path: "/tmp/second" },
			mergeKey: "review-file",
		});
		expect(second.ok).toBe(true);
		const third = await service.fire({
			instanceId: process.id,
			armingId: "review:file_instruction",
			input: { instruction: "Third" },
			event: { path: "/tmp/third" },
			mergeKey: "review-file",
		});
		expect(third.ok).toBe(true);

		const [pending] = deps.pendingExternalSourceFires.listByInstance(process.id);
		expect(pending).toMatchObject({
			armingId: "review:file_instruction",
			mergeKey: "review-file",
			queuedCount: 2,
			input: { instruction: "Second\n\nThird", text: "Second\n\nThird" },
		});
		expect(pending?.input.providerInputs).toEqual([
			{ instruction: "Second", text: "Ignored by instruction precedence" },
			{ instruction: "Third" },
		]);
		expect(pending?.event.providerEvents).toEqual([
			{ path: "/tmp/second" },
			{ path: "/tmp/third" },
		]);

		deps.processes.update(process.id, {
			selectedTurnId: "review",
			lifecycleStatus: "waiting",
			stateJson: JSON.stringify({
				...createEmptyStructuralProcessState(),
			}),
		});
		await service.drainQueued(process.id);

		expect(deps.pendingExternalSourceFires.listByInstance(process.id)).toHaveLength(0);
		expect(deps.turnRecords.listByInstance(process.id)).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ turnResultMarkdown: "First" }),
				expect.objectContaining({ turnResultMarkdown: "Second\n\nThird" }),
			]),
		);
	});

	it.each([
		["completed", "review", "external_source_terminal"],
		["waiting", "draft", "external_source_no_longer_exposed"],
		["waiting", "review", "external_source_input_missing"],
	] as const)("drops queued fires for %s/%s with %s", async (lifecycleStatus, selectedTurnId, code) => {
		const { deps, service } = createHarness();
		const process = createWaitingProcess(deps);
		deps.processes.update(process.id, { lifecycleStatus: "active" });
		for (const path of ["/tmp/first", "/tmp/second"]) {
			const result = await service.fire({
				instanceId: process.id,
				armingId: "review:file_instruction",
				input: { instruction: "" },
				event: { path },
			});
			expect(result).toMatchObject({ ok: true, data: { queued: true } });
		}
		expect(deps.pendingExternalSourceFires.listByInstance(process.id)).toHaveLength(2);

		deps.processes.update(process.id, { lifecycleStatus, selectedTurnId });
		await service.drainQueued(process.id);

		expect(deps.pendingExternalSourceFires.listByInstance(process.id)).toEqual([]);
		const dropped = deps.events
			.listByInstance(process.id, 20)
			.filter((event) => event.eventType === "external_source_dropped");
		expect(dropped.map((event) => event.data.path).sort()).toEqual(["/tmp/first", "/tmp/second"]);
		for (const event of dropped) {
			expect(event.data).toMatchObject({ armingId: "review:file_instruction", code });
		}
		expect(deps.turnRecords.listByInstance(process.id)).toEqual([]);
	});

	it("queues a competing fire and drains it when the same action is exposed again", async () => {
		const { deps, service } = createHarness();
		const process = createWaitingProcess(deps);

		const first = await service.fire({
			instanceId: process.id,
			armingId: "review:file_instruction",
			input: { instruction: "First" },
			event: { path: "/tmp/first" },
		});
		expect(first.ok).toBe(true);

		const second = await service.fire({
			instanceId: process.id,
			armingId: "review:file_instruction",
			input: { instruction: "Second" },
			event: { path: "/tmp/second" },
		});
		expect(second.ok).toBe(true);
		expect(second.data).toMatchObject({ queued: true });
		expect(deps.pendingExternalSourceFires.listByInstance(process.id)).toHaveLength(1);

		deps.processes.update(process.id, {
			selectedTurnId: "review",
			lifecycleStatus: "waiting",
			stateJson: JSON.stringify({
				...createEmptyStructuralProcessState(),
			}),
		});
		await service.drainQueued(process.id);

		expect(deps.pendingExternalSourceFires.listByInstance(process.id)).toHaveLength(0);
		expect(deps.turnRecords.listByInstance(process.id)).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ turnResultMarkdown: "First" }),
				expect.objectContaining({ turnResultMarkdown: "Second" }),
			]),
		);
	});
});

it("records observations without transitions, retains facts on refresh failure, and rejects stale generations", async () => {
	const { deps, service } = createHarness({
		fileDoneSource: source({ resolve: ({ state }) => state }),
	});
	const process = createWaitingProcess(deps);
	const arming = service.listArmed("example.file.presence")[0];
	const identity = {
		instanceId: process.id,
		armingId: arming.id,
		generation: arming.generation ?? "missing",
	};
	if (!service.observe) throw new Error("Observation service missing");
	const observation = {
		summary: "File pending",
		observedAt: "2026-09-12T00:00:00Z",
		subject: "file",
		revision: "a",
	};
	expect((await service.observe({ ...identity, observation })).ok).toBe(true);
	expect((await service.observe({ ...identity, refreshError: "Unavailable" })).ok).toBe(true);
	expect(deps.processes.getById(process.id)?.lifecycleStatus).toBe("waiting");
	expect(deps.turnRecords.listByInstance(process.id)).toHaveLength(0);
	const annotations = deps.turnAnnotations
		.listByInstance(process.id)
		.filter((annotation) => annotation.annotationType === "external_observation");
	expect(annotations).toHaveLength(1);
	expect(annotations[0].payload).toMatchObject({ observation, refreshError: "Unavailable" });
	deps.processes.update(process.id, { stateJson: JSON.stringify({ revision: "b" }) });
	expect(
		(await service.observe({ ...identity, observation: { ...observation, summary: "Stale" } })).ok,
	).toBe(false);
	expect(
		deps.turnAnnotations
			.listByInstance(process.id)
			.find((annotation) => annotation.id === annotations[0].id)?.payload.observation,
	).toEqual(observation);
});

it.each([
	{ observedAt: "not a date" },
	{ links: [{ id: "unsafe", label: "Unsafe", url: "javascript:alert(1)" }] },
	{ links: [{ id: "private", label: "Private", url: "https://user:secret@example.test/" }] },
	{
		links: [
			{ id: "same", label: "One", url: "https://example.test/1" },
			{ id: "same", label: "Two", url: "https://example.test/2" },
		],
	},
])("rejects malformed observation reporting without replacing durable facts: %j", async (invalid) => {
	const { deps, service } = createHarness();
	const process = createWaitingProcess(deps);
	const arming = service.listArmed("example.file.presence")[0];
	const identity = {
		instanceId: process.id,
		armingId: arming.id,
		generation: arming.generation ?? "missing",
	};
	const observation = {
		summary: "Pending",
		observedAt: "2026-09-12T00:00:00Z",
		subject: "file",
		revision: "a",
	};
	expect((await service.observe({ ...identity, observation })).ok).toBe(true);
	expect(
		(await service.observe({ ...identity, observation: { ...observation, ...invalid } })).ok,
	).toBe(false);
	const saved = deps.turnAnnotations
		.listByInstance(process.id)
		.find((item) => item.annotationType === "external_observation");
	expect(saved?.payload.observation).toEqual(observation);
});

it.each([
	false,
	true,
])("keeps external event consumption independent of invalid reporting (throws: %s)", async (throws) => {
	const { deps, service } = createHarness({
		fileDoneSource: source({
			describeEvent() {
				if (throws) throw new Error("Description failed");
				return {
					summary: "Done",
					links: [{ id: "bad", label: "Bad", url: "javascript:alert(1)" }],
				};
			},
		}),
	});
	const process = createWaitingProcess(deps);
	expect(
		(await service.fire({ instanceId: process.id, armingId: "review:file_done", event: {} })).ok,
	).toBe(true);
	expect(deps.processes.getById(process.id)?.lifecycleStatus).toBe("completed");
	const recorded = deps.turnAnnotations
		.listByInstance(process.id)
		.find((item) => item.annotationType === "external_trigger");
	expect(recorded).toBeDefined();
	expect(recorded?.payload).not.toHaveProperty("eventDescription");
});

it("rejects a captured event after its subscription changes without queuing it", async () => {
	const { deps, service } = createHarness({
		fileDoneSource: source({ resolve: ({ state }) => state }),
	});
	const process = createWaitingProcess(deps);
	const arming = service.listArmed("example.file.presence")[0];
	deps.processes.update(process.id, { stateJson: JSON.stringify({ revision: "new" }) });
	const result = await service.fire({
		instanceId: process.id,
		armingId: arming.id,
		generation: arming.generation,
		event: { revision: "old" },
	});
	expect(result).toMatchObject({ ok: false, code: "external_source_superseded" });
	expect(deps.processes.getById(process.id)?.lifecycleStatus).toBe("waiting");
	expect(deps.pendingExternalSourceFires.listByInstance(process.id)).toHaveLength(0);
	expect(deps.turnRecords.listByInstance(process.id)).toHaveLength(0);
	const current = service.listArmed("example.file.presence")[0];
	expect(
		(
			await service.fire({
				instanceId: process.id,
				armingId: current.id,
				generation: current.generation,
				event: { revision: "new" },
			})
		).ok,
	).toBe(true);
});

it("commits observation business state without selecting a turn and fences stale updates", async () => {
	const { deps, service } = createHarness({
		fileDoneSource: source({
			resolve: ({ state, projects, process }) => ({
				state,
				projects,
				revision: process.planRevision,
			}),
		}),
	});
	if (!service.observe) throw new Error("Observation service missing");
	const process = createWaitingProcess(deps);
	const armed = service.listArmed("example.file.presence")[0];
	const identity = {
		instanceId: process.id,
		armingId: armed.id,
		generation: armed.generation ?? "missing",
	};
	const observation = {
		summary: "CI green",
		observedAt: "2026-10-06T10:00:00Z",
		subject: "mr",
		revision: "a",
	};
	expect(
		await service.observe({ ...identity, observation, state: { status: "CI green" } }),
	).toMatchObject({ ok: true });
	expect(deps.processes.getById(process.id)).toMatchObject({
		selectedTurnId: "review",
		lifecycleStatus: "waiting",
		stateJson: '{"status":"CI green"}',
	});
	expect(deps.turnRecords.listByInstance(process.id)).toHaveLength(0);
	expect(
		await service.observe({ ...identity, observation, state: { status: "stale" } }),
	).toMatchObject({ ok: false });
	const current = service.listArmed("example.file.presence")[0];
	deps.processes.update(process.id, { lifecycleStatus: "aborted" });
	expect(
		await service.observe({
			...identity,
			generation: current.generation ?? "missing",
			observation,
			state: { status: "stopped" },
		}),
	).toMatchObject({ ok: false });
	expect(deps.processes.getById(process.id)?.stateJson).toBe('{"status":"CI green"}');
});
