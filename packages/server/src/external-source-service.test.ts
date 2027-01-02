import {
	automaticTurn,
	createEmptyStructuralProcessState,
	defineProcess,
	type ExternalActionSource,
	type ExternalSourceResolveContext,
	emptyParamsCodec,
	humanTurn,
	llmTurn,
	type ProcessEffectPlan,
	requiredAssistantMarkdown,
	requiredOutcomeMarkdown,
} from "@leitwerk-dev/process-sdk";
import { describe, expect, it, vi } from "vitest";
import { getDefaultConfig } from "./config/config-loader.js";
import { createExternalSourceService } from "./external-source-service.js";
import { buildProcessActionRegistry } from "./process-action-registry.js";
import { createProcessEngine } from "./process-engine/engine.js";
import { pendingTurnWait } from "./process-engine/turn-wait-state.js";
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
		repeatReview?: boolean;
		fileDoneWhen?: (ctx: ExternalSourceResolveContext) => boolean;
		instructionEffect?: () => ProcessEffectPlan<Record<string, unknown>>;
	} = {},
) {
	const processDef = defineProcess<unknown, unknown>({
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
						...(options.repeatReview ? { to: "review" } : { complete: true as const }),
					},
					file_instruction: {
						id: "file_instruction",
						source: source({ kind: "example.file.instruction", inputMode: "instruction" }),
						label: "File instruction",
						description: "Revise from file",
						publishInput: { productName: "message", inputField: "instruction" },
						effect: options.instructionEffect,
						to: "draft",
					},
				},
			}),
			draft: llmTurn({
				description: "Draft",
				waitFor: ({ state }) => !!stateCodec.parse(state).productRefs,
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
		afterSuccessHooks: new Set<(instanceId: string) => Promise<void>>(),
		processOperations: createProcessOperationCoordinator(),
		getSupervisor: () => supervisor,
		processGraphs,
		getProcessActionRegistry: () => processActionRegistry,
		prepareTurnStarts: prepareSuccessfulLlmTurnStarts,
	};
	const commands = createProcessEngine(engineDeps);
	const service = createExternalSourceService({
		...deps,
		commands,
		processActionRegistry,
	});
	return { deps, engineDeps, commands, service };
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

	it("queues an action on another turn without evaluating its condition or resolver", async () => {
		const when = vi.fn(() => true);
		const resolve = vi.fn();
		const { deps, service } = createHarness({
			fileDoneWhen: when,
			fileDoneSource: source({ resolve }),
		});
		const { id } = createWaitingProcess(deps);
		deps.processes.update(id, { selectedTurnId: "draft" });

		const result = await service.fire({ instanceId: id, armingId: "review:file_done" });
		expect(result).toMatchObject({ ok: true, data: { queued: true } });
		expect(when).not.toHaveBeenCalled();
		expect(resolve).not.toHaveBeenCalled();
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

	it("ignores queue bookkeeping supplied by a provider", async () => {
		const { deps, service } = createHarness();
		const other = createWaitingProcess(deps);
		const armingId = "review:file_done";
		deps.processes.update(other.id, { lifecycleStatus: "active" });
		await service.fire({ instanceId: other.id, armingId });
		const [queued] = deps.pendingExternalSourceFires.listByInstance(other.id);

		const { id } = createWaitingProcess(deps);
		const fire = { instanceId: id, armingId, pendingFireIds: [queued.id], queuedCount: 99 };
		expect(await service.fire(fire)).toMatchObject({ ok: true });
		expect(deps.pendingExternalSourceFires.listByInstance(other.id)).toEqual([queued]);
		const [consumed] = deps.events.listByInstanceEventTypes(id, ["external_source_consumed"]);
		expect(consumed.data).not.toHaveProperty("queuedCount");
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
		const { deps, engineDeps, commands, service } = createHarness({
			fileDoneSource: source({
				resolve() {
					throw new Error("resolver exploded with secret details");
				},
			}),
		});
		const process = createWaitingProcess(deps);
		engineDeps.afterSuccessHooks.add(service.reconcileArmings);
		const input = {
			source: "system",
			kind: "instruction",
			bodyMarkdown: "A durable instruction",
		} as const;
		expect(await commands.queueInputs(process.id, [input])).toMatchObject({
			ok: false,
			code: "post_commit_failed",
			stage: "post_commit",
			message: "Process operation failed after commit",
			process: { id: process.id },
		});
		expect(deps.inputs.listByInstance(process.id)).toMatchObject([input]);
		expect(deps.events.listByInstance(process.id, 10)).toEqual([]);
	});

	it.each([
		"before",
		"after",
	])("records each arming once when reconciliation fails %s commit and retries", async (stage) => {
		const { deps, engineDeps, service } = createHarness();
		const process = createWaitingProcess(deps);
		if (stage === "before") {
			vi.spyOn(engineDeps, "transaction").mockImplementationOnce((record) =>
				deps.transaction((repos) => {
					record(repos);
					throw new Error("Roll back armed events");
				}),
			);
		} else {
			engineDeps.afterSuccessHooks.add(vi.fn().mockRejectedValueOnce(new Error("After commit")));
		}
		await expect(service.reconcileAllArmings()).rejects.toThrow("Process operation failed");
		const armed = () => deps.events.listByInstanceEventTypes(process.id, ["external_source_armed"]);
		expect(armed()).toHaveLength(stage === "before" ? 0 : 2);
		await service.reconcileAllArmings();
		expect(
			armed()
				.map((event) => event.data.armingId)
				.sort(),
		).toEqual(["review:file_done", "review:file_instruction"]);
	});

	it("records only the diagnostic when a planned change lacks its published input", async () => {
		const { deps, service } = createHarness({
			instructionEffect: () => ({
				processPatch: { title: "Discard this change" },
				queueInput: [{ source: "system", kind: "instruction", bodyMarkdown: "Discard this too" }],
			}),
		});
		const process = createWaitingProcess(deps);
		const result = await service.fire({
			instanceId: process.id,
			armingId: "review:file_instruction",
			input: { instruction: "  " },
		});
		expect(result).toMatchObject({ ok: false, code: "external_source_input_missing" });
		expect(deps.processes.getById(process.id)).toEqual(process);
		expect(deps.inputs.listByInstance(process.id)).toEqual([]);
		expect(deps.turnRecords.listByInstance(process.id)).toEqual([]);
		expect(deps.events.listByInstance(process.id, 10)).toMatchObject([
			{ eventType: "external_source_failed", data: { code: "external_source_input_missing" } },
		]);
	});

	it("publishes instruction input and links the deferred turn without adding a queued input", async () => {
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
		const waiting = deps.processes.getById(process.id);
		expect(waiting).toMatchObject({
			selectedTurnId: "draft",
			lifecycleStatus: "waiting",
			currentExecution: null,
		});
		const start = waiting && pendingTurnWait(waiting)?.start;
		if (!start) throw new Error("Expected draft to be waiting for admission");
		expect(deps.turnAnnotations.listByInstance(process.id)).toMatchObject([
			{
				annotationType: "external_trigger",
				payload: {
					selectedTurnIdAfter: "draft",
					targetStartId: start.id,
					targetTurnRecordId: start.proposedTurnRecordId,
				},
			},
		]);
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

	it("continues draining after a committed fire's hook fails", async () => {
		const { deps, service, engineDeps } = createHarness();
		const { id } = createWaitingProcess(deps);
		deps.processes.update(id, { lifecycleStatus: "active" });
		for (const path of ["first", "second"])
			await service.fire({
				instanceId: id,
				armingId: "review:file_done",
				input: {},
				event: { path },
				mergeKey: path,
			});
		expect(deps.pendingExternalSourceFires.listByInstance(id)).toHaveLength(2);
		deps.processes.update(id, { lifecycleStatus: "waiting" });
		await service.reconcileArmings(id);
		engineDeps.afterSuccessHooks.add(vi.fn().mockRejectedValueOnce(new Error("After commit")));
		await service.drainQueued(id);
		expect(deps.processes.getById(id)?.lifecycleStatus).toBe("completed");
		expect(deps.pendingExternalSourceFires.listByInstance(id)).toEqual([]);
		expect(deps.events.listByInstanceEventTypes(id, ["external_source_consumed"])).toHaveLength(1);
	});

	it("drains every distinct group while the subscription stays armed", async () => {
		const { deps, service } = createHarness({ repeatReview: true });
		const { id } = createWaitingProcess(deps);
		deps.processes.update(id, { lifecycleStatus: "active" });
		for (let i = 0; i < 21; i++) {
			await service.fire({ instanceId: id, armingId: "review:file_done", mergeKey: String(i) });
		}
		deps.processes.update(id, { lifecycleStatus: "waiting" });
		await service.drainQueued(id);
		expect(deps.pendingExternalSourceFires.listByInstance(id)).toEqual([]);
		expect(deps.turnRecords.listByInstance(id)).toHaveLength(21);
	});

	it("reaches valid input after dropping twenty invalid groups", async () => {
		const { deps, service } = createHarness();
		const { id } = createWaitingProcess(deps);
		deps.processes.update(id, { lifecycleStatus: "active" });
		for (let i = 0; i <= 20; i++) {
			await service.fire({
				instanceId: id,
				armingId: "review:file_instruction",
				mergeKey: String(i),
				input: { instruction: i === 20 ? "Ready" : "" },
			});
		}
		deps.processes.update(id, { lifecycleStatus: "waiting" });
		await service.drainQueued(id);
		expect(deps.turnRecords.listByInstance(id)).toMatchObject([{ turnResultMarkdown: "Ready" }]);
		expect(deps.pendingExternalSourceFires.listByInstance(id)).toEqual([]);
	});

	it.each([
		"file",
		undefined,
	])("includes a fire queued while waiting for the lock with merge key %s", async (mergeKey) => {
		const { deps, service } = createHarness();
		const { id } = createWaitingProcess(deps);
		deps.processes.update(id, { lifecycleStatus: "active" });
		const queue = (instruction: string) =>
			service.fire({
				instanceId: id,
				armingId: "review:file_instruction",
				mergeKey,
				input: { instruction },
			});
		await queue("First");
		const competing = queue("Second");
		deps.processes.update(id, { lifecycleStatus: "waiting" });
		await Promise.all([competing, service.drainQueued(id)]);
		expect(deps.turnRecords.listByInstance(id)).toMatchObject([
			{ turnResultMarkdown: "First\n\nSecond" },
		]);
		expect(deps.pendingExternalSourceFires.listByInstance(id)).toEqual([]);
	});

	it.each([
		["file", " file ", true],
		[undefined, "  ", true],
		["file", " file ", false],
		[undefined, "  ", false],
	] as const)("consumes matching queued input when %j re-arms before %j arrives (fenced %s)", async (queuedKey, incomingKey, fenced) => {
		const { deps, service } = createHarness();
		const { id: instanceId } = createWaitingProcess(deps);
		const target = { instanceId, armingId: "review:file_instruction" };
		deps.processes.update(instanceId, { lifecycleStatus: "active" });
		await service.fire({ ...target, mergeKey: queuedKey, input: { instruction: "First" } });
		deps.processes.update(instanceId, { lifecycleStatus: "waiting" });
		const generation = service.listArmed("example.file.instruction")[0].generation;
		expect(generation).toBeTruthy();
		const result = await service.fire({
			...target,
			generation: fenced ? generation : undefined,
			mergeKey: incomingKey,
			input: { instruction: "Second" },
		});
		expect(result.ok).toBe(true);
		await service.drainQueued(instanceId);
		expect(deps.turnRecords.listByInstance(instanceId)).toMatchObject([
			{ turnResultMarkdown: "First\n\nSecond" },
		]);
		expect(
			deps.events.listByInstanceEventTypes(instanceId, [
				"external_source_consumed",
				"external_source_dropped",
			]),
		).toMatchObject([{ eventType: "external_source_consumed", data: { queuedCount: 2 } }]);
		expect(deps.pendingExternalSourceFires.listByInstance(instanceId)).toEqual([]);
	});

	it("leaves a queued group untouched when the incoming generation was superseded", async () => {
		const { deps, service } = createHarness();
		const { id: instanceId } = createWaitingProcess(deps);
		const { generation, id: armingId } = service.listArmed("example.file.instruction")[0];
		const target = { instanceId, armingId, mergeKey: "file" };
		deps.processes.update(instanceId, { lifecycleStatus: "active" });
		await service.fire({ ...target, input: { instruction: "First" } });
		const pending = deps.pendingExternalSourceFires.listByInstance(instanceId);
		expect(pending).toHaveLength(1);
		deps.processes.update(instanceId, { lifecycleStatus: "waiting" });
		deps.events.create({ instanceId, eventType: "turn_selected" });
		expect(
			await service.fire({ ...target, generation, input: { instruction: "Stale" } }),
		).toMatchObject({
			ok: false,
			code: "external_source_superseded",
		});
		expect(deps.pendingExternalSourceFires.listByInstance(instanceId)).toEqual(pending);
		expect(deps.turnRecords.listByInstance(instanceId)).toEqual([]);
		await service.drainQueued(instanceId);
		expect(deps.turnRecords.listByInstance(instanceId)).toMatchObject([
			{ turnResultMarkdown: "First" },
		]);
	});

	it("honors a new drain request at the retry limit", async () => {
		const { deps, service } = createHarness();
		const { id } = createWaitingProcess(deps);
		deps.processes.update(id, { lifecycleStatus: "active" });
		await service.fire({
			instanceId: id,
			armingId: "review:file_instruction",
			mergeKey: "file",
			input: { instruction: "First" },
		});
		deps.processes.update(id, { lifecycleStatus: "waiting" });
		const queue = deps.pendingExternalSourceFires;
		const list = queue.listByInstance.bind(queue);
		vi.spyOn(queue, "listByInstance").mockImplementation((instanceId) => {
			const rows = list(instanceId);
			const first = rows[0];
			if (first && first.queuedCount <= 20) {
				queue.update(first.id, { queuedCount: first.queuedCount + 1 });
				if (first.queuedCount === 20) void service.drainQueued(id);
			}
			return rows;
		});
		await service.drainQueued(id);
		expect(list(id)).toEqual([]);
		expect(deps.turnRecords.listByInstance(id)).toHaveLength(1);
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

	it.each([
		["success", "Second", null],
		["commit failure", "Second", "record_failed"],
		["hook failure", "Second", null],
		["hook failure", "", "external_source_input_missing"],
	] as const)("consumes or drops a competing fire once on %s with input %j", async (scenario, instruction, code) => {
		const { deps, engineDeps, service } = createHarness();
		const { id } = createWaitingProcess(deps);
		const fire = (path: string, instruction: string) =>
			service.fire({
				instanceId: id,
				armingId: "review:file_instruction",
				input: { instruction },
				event: { path },
			});
		expect(await fire("/tmp/first", "First")).toMatchObject({ ok: true });
		expect(await fire("/tmp/second", instruction)).toMatchObject({
			ok: true,
			data: { queued: true },
		});
		expect(deps.pendingExternalSourceFires.listByInstance(id)).toHaveLength(1);

		deps.processes.update(id, {
			selectedTurnId: "review",
			lifecycleStatus: "waiting",
			stateJson: JSON.stringify(createEmptyStructuralProcessState()),
		});
		await service.reconcileArmings(id);
		if (scenario === "commit failure") {
			vi.spyOn(engineDeps, "transaction").mockImplementationOnce(() => {
				throw new Error("Cannot commit the fire");
			});
		} else if (scenario === "hook failure") {
			engineDeps.afterSuccessHooks.add(vi.fn().mockRejectedValueOnce(new Error("After commit")));
		}
		await service.drainQueued(id);

		expect(deps.pendingExternalSourceFires.listByInstance(id)).toEqual([]);
		const records = deps.turnRecords.listByInstance(id);
		expect(records.map((record) => record.turnResultMarkdown).sort()).toEqual(
			code ? ["First"] : ["First", "Second"],
		);
		const second = deps.events
			.listByInstanceEventTypes(id, ["external_source_consumed", "external_source_dropped"])
			.filter((event) => event.data.path === "/tmp/second");
		expect(second).toMatchObject([
			code
				? { eventType: "external_source_dropped", data: { code } }
				: { eventType: "external_source_consumed" },
		]);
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
	if (!service.observe) throw new Error("Observation service missing");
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

it.each([
	"file",
	undefined,
])("recalculates the armed set under the lock after an observation for %s", async (mergeKey) => {
	const { deps, service, engineDeps } = createHarness({
		fileDoneWhen: ({ state }) => stateCodec.parse(state).ready === true,
	});
	const { id: instanceId } = createWaitingProcess(deps);
	deps.processes.update(instanceId, { lifecycleStatus: "active" });
	const pending = await service.fire({
		instanceId,
		armingId: "review:file_done",
		mergeKey,
		event: { path: "/tmp/queued" },
	});
	expect(pending).toMatchObject({ ok: true, data: { queued: true } });
	deps.processes.update(instanceId, { lifecycleStatus: "waiting" });
	await service.reconcileAllArmings();
	expect(service.listArmed("example.file.presence")).toHaveLength(0);
	const b = service.listArmed("example.file.instruction")[0];
	Object.assign(engineDeps, {
		afterRecord: (process: { id: string }) => service.invalidateArmings(process.id),
	});
	engineDeps.afterSuccessHooks.add(async (id) => {
		await service.reconcileArmings(id);
		await service.drainQueued(id);
	});
	if (!service.observe) throw new Error("observe missing");
	const observation = service.observe({
		instanceId,
		armingId: b.id,
		generation: b.generation ?? "",
		observation: {
			summary: "CI passed",
			observedAt: "2026-10-06T10:00:00Z",
			subject: "mr",
			revision: "a",
		},
		state: { ready: true },
	});
	const [result] = await Promise.all([observation, service.drainQueued(instanceId)]);
	expect(result.ok).toBe(true);
	expect(deps.processes.getById(instanceId)?.lifecycleStatus).toBe("completed");
	expect(deps.events.listByInstanceEventTypes(instanceId, ["external_source_armed"])).toHaveLength(
		2,
	);
	expect(deps.pendingExternalSourceFires.listByInstance(instanceId)).toHaveLength(0);
	expect(
		deps.events.listByInstanceEventTypes(instanceId, ["external_source_dropped"]),
	).toHaveLength(0);
	expect(
		deps.events.listByInstanceEventTypes(instanceId, ["external_source_consumed"]),
	).toHaveLength(1);
});

it("keeps polling independent of SQL until an instance is invalidated", async () => {
	const { deps, service } = createHarness();
	const { id } = createWaitingProcess(deps);
	createWaitingProcess(deps);
	await service.reconcileAllArmings();
	const baseline = service.listArmed("example.file.presence");
	const lookups = vi.spyOn(deps.events, "listByInstanceEventTypes");
	for (let i = 0; i < 20; i++) expect(service.listArmed("example.file.presence")).toEqual(baseline);
	expect(lookups).not.toHaveBeenCalled();
	deps.events.create({ instanceId: id, eventType: "turn_selected", data: {} });
	service.invalidateArmings(id);
	const after = service.listArmed("example.file.presence");
	expect(lookups).toHaveBeenCalledTimes(1);
	const selected = (list: typeof after) =>
		list.find((arming) => arming.instanceId === id)?.generation;
	expect(selected(after)).not.toBe(selected(baseline));
});
