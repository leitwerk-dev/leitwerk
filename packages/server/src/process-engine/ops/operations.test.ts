import {
	CONTINUE_FROM_PI_ENTRY_ID_METADATA_KEY,
	CONTINUE_FROM_TURN_RECORD_ID_METADATA_KEY,
	CONTINUE_PROMPT_METADATA_KEY,
	FAILED_TURN_RECOVERY_METADATA_KEY,
} from "@leitwerk-dev/domain";
import { humanTurn } from "@leitwerk-dev/process-sdk";
import { describe, expect, it } from "vitest";
import { buildProcessActionRegistry } from "../../process-action-registry.js";
import { createProcessOperationCoordinator } from "../../process-operation-coordinator.js";
import { createAcceptedLlmTurnStart } from "../../test-helpers/accepted-turn-start.js";
import { createOwnedTestDeps } from "../../test-helpers/owned-test-deps.js";
import {
	createFixtureProcess,
	createProcessGraphRegistry,
} from "../../test-helpers/process-fixtures.js";
import { createTestLlmTurn } from "../../test-helpers/turn-fixtures.js";
import { createProcessEngine } from "../engine.js";

const definition = createFixtureProcess({
	id: "issues",
	entry: "create",
	turns: {
		create: createTestLlmTurn(
			"Create issue",
			{ created: { description: "Created", parameters: {}, complete: true } },
			{
				turnResultMarkdown: {
					mode: "outcome_tool_argument",
					parameterName: "markdown",
					required: true,
				},
			},
		),
	},
});
const processGraphs = createProcessGraphRegistry([definition]);
const registry = buildProcessActionRegistry({ processes: processGraphs });

function setup({ registryReady = true } = {}) {
	const deps = createOwnedTestDeps();
	const engine = createProcessEngine({
		...deps,
		processOperations: createProcessOperationCoordinator(),
		getSupervisor: () => undefined,
		processGraphs,
		getProcessActionRegistry: () => (registryReady ? registry : undefined),
	});
	const { id } = deps.processes.create({
		processId: definition.id,
		selectedTurnId: definition.entry,
		lifecycleStatus: "active",
	});
	const payload = {
		instanceId: id,
		turnId: "create",
		turnRecordId: "attempt",
		turnType: "llm",
		outcome: "created",
		params: {},
		pathType: "primary",
		resultPiEntryId: "result",
		turnResultMarkdown: "Created issue",
	} as const;
	const running = () =>
		deps.turnRecords.create({
			id: payload.turnRecordId,
			instanceId: id,
			turnId: payload.turnId,
			status: "running",
		});
	return { deps, engine, id, payload, running };
}

describe("process commands", () => {
	it("reserves the selected turn without creating an attempt when model preflight is absent", async () => {
		const { deps, id, engine } = setup();
		deps.processes.update(id, { selectedTurnId: null, lifecycleStatus: "discovered" });
		expect(await engine.startProcess(id, "create")).toMatchObject({
			ok: true,
			process: {
				selectedTurnId: "create",
				lifecycleStatus: "error",
				currentExecution: { kind: "worker_start" },
			},
		});
		expect(deps.turnStarts.listByInstance(id)).toMatchObject([
			{ state: { kind: "preparation_failed", code: "model_required" } },
		]);
		expect(deps.turnRecords.listByInstance(id)).toEqual([]);
	});

	it("rejects continuation while the turn is still active", async () => {
		const { deps, id, engine, running } = setup();
		const turn = running();
		expect(await engine.continueFailedTurn(id, turn.id)).toMatchObject({
			ok: false,
			code: "invalid_transition",
		});
		expect(deps.turnStarts.listByInstance(id)).toHaveLength(1);
	});

	it("rejects the whole batch when a system event targets a semantic reference", async () => {
		const { deps, id, engine } = setup();
		const input = { source: "app_steer", kind: "instruction", bodyMarkdown: "First" } as const;
		expect(
			await engine.queueInputs(id, [
				input,
				{ ...input, kind: "system_event", target: { semanticRef: "plan" } },
			]),
		).toMatchObject({ ok: false, code: "invalid_process_input" });
		expect(deps.inputs.listByInstance(id)).toEqual([]);
	});

	it("retains product references when the primary path changes", async () => {
		const { id, deps, engine } = setup();
		const productRefs = { plan: { entryId: "product", turnRecordId: null } };
		const semanticEntryRefs = {
			currentPrimaryPathLeaf: { entryId: "leaf", turnRecordId: "attempt" },
		};
		expect((await engine.updateProductRefs(id, productRefs)).ok).toBe(true);
		expect((await engine.updateSemanticEntryRefs(id, semanticEntryRefs)).ok).toBe(true);
		expect(JSON.parse(deps.processes.getById(id)?.stateJson ?? "{}")).toMatchObject({
			productRefs,
			semanticEntryRefs,
		});
	});
});

describe("turn outcome admission", () => {
	it("cannot manufacture an attempt from an accepted start without its linked turn record", async () => {
		const { deps, engine, id, payload } = setup();
		const lease = deps.leases.create({ instanceId: id, workerId: "worker", state: "busy" });
		const start = createAcceptedLlmTurnStart(
			{ deps },
			{ instanceId: id, id: payload.turnRecordId, turnId: payload.turnId },
			lease.id,
		);
		deps.processes.update(id, { currentExecution: { kind: "worker_start", id: start.id } });
		expect(await engine.recordTurnOutcome(id, payload)).toMatchObject({
			ok: false,
			code: "stale_turn_record",
			stage: "pre_commit",
		});
		expect(deps.turnRecords.listByInstance(id)).toEqual([]);
		expect(deps.turnAnnotations.listByInstance(id)).toEqual([]);
		expect(deps.events.listByInstance(id)).toEqual([]);
		expect(deps.processes.getById(id)?.lifecycleStatus).toBe("active");
	});

	it.each([
		[{ turnRecordId: "" }, "missing_turn_record_id"],
		[{ turnRecordId: "older" }, "stale_turn_record"],
		[{ turnType: "automatic" }, "stale_turn"],
		[{ turnId: "other" }, "stale_turn"],
		[{ outcome: "unknown" }, "outcome_not_registered"],
	] as const)("rejects an outcome with %j before writing", async (fields, code) => {
		const { deps, id, engine, payload, running } = setup();
		const turn = running();
		const result = await engine.recordTurnOutcome(id, { ...payload, ...fields });
		expect(result).toMatchObject({ ok: false, code, stage: "pre_commit" });
		expect(deps.turnRecords.getById(turn.id)).toEqual(turn);
	});

	it("keeps the first terminal report when another arrives for the failed start", async () => {
		const { deps, id, engine, payload, running } = setup();
		const turn = running();
		const fail = (errorSummary: string) =>
			engine.recordTurnFailed(id, { ...payload, errorSummary });
		expect((await fail("Original failure")).ok).toBe(true);
		expect((await fail("Late failure")).ok).toBe(false);
		expect((await engine.recordTurnOutcome(id, payload)).ok).toBe(false);
		expect(deps.turnRecords.getById(turn.id)).toMatchObject({
			status: "failed",
			errorSummary: "Original failure",
		});
		expect(deps.processes.getById(id)?.lifecycleStatus).toBe("error");
	});

	it("requires the authored result markdown and both external receipt fields before completing", async () => {
		const { deps, engine, id, payload, running } = setup();
		const turn = running();
		expect(
			await engine.recordTurnOutcome(id, { ...payload, turnResultMarkdown: null }),
		).toMatchObject({ ok: false, code: "turn_result_markdown_missing" });
		deps.processes.update(id, { metadata: { _leitwerk: { requiresExternalReceipt: true } } });
		expect(await engine.recordTurnOutcome(id, payload)).toMatchObject({
			ok: false,
			code: "ticket_receipt_missing",
		});
		deps.processes.update(id, { externalId: "EXT-123" });
		expect(await engine.recordTurnOutcome(id, payload)).toMatchObject({
			ok: false,
			code: "ticket_receipt_missing",
		});
		expect(deps.turnRecords.getById(turn.id)?.status).toBe("running");
		deps.processes.update(id, { externalUrl: "https://tracker.test/EXT-123" });
		expect(await engine.recordTurnOutcome(id, payload)).toMatchObject({
			ok: true,
			process: { lifecycleStatus: "completed" },
		});
	});

	it("rejects actions and outcomes before the registry is available", async () => {
		const { id, deps, engine, payload, running } = setup({ registryReady: false });
		const turn = running();
		expect(await engine.executeProcessAction(id, "approve", {})).toMatchObject({
			ok: false,
			code: "registry_not_ready",
		});
		expect(await engine.recordTurnOutcome(id, payload)).toMatchObject({
			ok: false,
			code: "registry_not_ready",
		});
		expect(deps.turnRecords.getById(turn.id)?.status).toBe("running");
	});
});

describe("errorActions execution", () => {
	it("runs an errorAction from error -> waiting, clears recovery/retry/continuation metadata, and rejects it outside error", async () => {
		const errorDef = createFixtureProcess({
			id: "recoverable_error",
			entry: "watch",
			turns: {
				watch: humanTurn({
					description: "Watch",
					actions: {
						done: { label: "Done", acceptanceState: "accepted", complete: true },
					},
				}),
				repair: createTestLlmTurn(
					"Repair",
					{ fixed: { description: "Fixed", parameters: {}, to: "watch" } },
					{
						errorActions: {
							resume_waiting: {
								label: "Resume waiting",
								acceptanceState: "accepted",
								to: "watch",
							},
						},
					},
				),
			},
		});
		const graphs = createProcessGraphRegistry([errorDef]);
		const localRegistry = buildProcessActionRegistry({ processes: graphs });
		const deps = createOwnedTestDeps();
		const engine = createProcessEngine({
			...deps,
			processOperations: createProcessOperationCoordinator(),
			getSupervisor: () => undefined,
			processGraphs: graphs,
			getProcessActionRegistry: () => localRegistry,
		});
		const { id } = deps.processes.create({
			processId: errorDef.id,
			selectedTurnId: "repair",
			lifecycleStatus: "error",
			metadata: {
				[FAILED_TURN_RECOVERY_METADATA_KEY]: {
					strategy: "continue",
					failureCode: "outcome_rejected",
				},
				[CONTINUE_FROM_PI_ENTRY_ID_METADATA_KEY]: "entry_1",
				[CONTINUE_FROM_TURN_RECORD_ID_METADATA_KEY]: "trn_1",
				[CONTINUE_PROMPT_METADATA_KEY]: "Retry",
				retryForkPiEntryId: "entry_0",
				retryFromTurnRecordId: "trn_0",
			},
		});
		expect(await engine.executeProcessAction(id, "resume_waiting", {})).toMatchObject({
			ok: true,
			process: {
				selectedTurnId: "watch",
				lifecycleStatus: "waiting",
				metadata: null,
			},
		});
		deps.processes.update(id, { selectedTurnId: "repair", lifecycleStatus: "active" });
		expect(await engine.executeProcessAction(id, "resume_waiting", {})).toMatchObject({
			ok: false,
		});
	});
});
