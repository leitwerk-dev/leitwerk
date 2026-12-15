import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createExtensionHost } from "../extensions/extension-host.js";
import { createProcessOperationCoordinator } from "../process-operation-coordinator.js";
import { createFakeWorkerSupervisor } from "../test-helpers/fake-worker-supervisor.js";
import { createOwnedTestDeps } from "../test-helpers/owned-test-deps.js";
import {
	createProcessGraphRegistry,
	createTurnOwnershipFixtureProcess,
} from "../test-helpers/process-fixtures.js";
import { accept } from "./decision.js";
import { createProcessEngine } from "./engine.js";
import { createDeferredExtensionEvent, Mutation } from "./mutation.js";

const definition = createTurnOwnershipFixtureProcess();
const processGraphs = createProcessGraphRegistry([definition]);

function setup() {
	const deps = createOwnedTestDeps();
	const { id } = deps.processes.create({
		processId: definition.id,
		selectedTurnId: "automatic_turn",
		lifecycleStatus: "active",
	});
	const supervisor = createFakeWorkerSupervisor([id]);
	const extensionHost = createExtensionHost();
	const engine = createProcessEngine({
		...deps,
		processOperations: createProcessOperationCoordinator(),
		processGraphs,
		getSupervisor: () => supervisor,
		extensionHost,
	});
	return { deps, id, engine, supervisor, extensionHost };
}

describe("worker reconciliation after commit", () => {
	it.each([
		["automatic_turn", "active", []],
		["human_turn", "waiting", ["stop"]],
		["human_turn", "active", ["stop"]],
		["llm_turn", "active", ["stop", "spawn"]],
	] as const)("reconciles a running worker when selecting %s (%s)", async (selectedTurnId, lifecycleStatus, calls) => {
		const { id, engine, supervisor } = setup();
		const result = await engine.run(
			{
				kind: "select",
				decide({ process }) {
					const mutation = new Mutation(process);
					mutation.patch = { selectedTurnId, lifecycleStatus };
					return accept({ mutation });
				},
			},
			{ instanceId: id },
		);

		expect(result).toMatchObject({ ok: true, process: { selectedTurnId, lifecycleStatus } });
		expect(supervisor.callLog.map((call) => call.split(":")[0])).toEqual(calls);
	});

	it("delivers persisted input to a running worker before the authored event", async () => {
		const { deps, id, engine, supervisor, extensionHost } = setup();
		const order: string[] = [];
		vi.spyOn(supervisor, "deliverInputs").mockImplementation((_id, inputs) => {
			order.push(`deliver:${inputs[0].inputId}`);
		});
		extensionHost.on("plan_approved", () => {
			order.push("approved");
		});
		const result = await engine.run(
			{
				kind: "approve",
				decide({ process }) {
					const mutation = new Mutation(process);
					mutation.queuedInputs.push({ source: "system", kind: "instruction", bodyMarkdown: "Go" });
					mutation.extensionEvents.push(
						createDeferredExtensionEvent(id, "plan_approved", {
							planRevision: 1,
							externalId: null,
						}),
					);
					return accept({ mutation });
				},
			},
			{ instanceId: id },
		);

		expect(result.ok).toBe(true);
		const [input] = deps.inputs.listByInstance(id);
		expect(order).toEqual([`deliver:${input.id}`, "approved"]);
		expect(supervisor.spawnCalls).toEqual([]);
	});

	it("keeps the replacement worker when a failure listener retries immediately", async () => {
		const { deps, id, engine, supervisor, extensionHost } = setup();
		deps.turnRecords.create({
			instanceId: id,
			turnId: "automatic_turn",
			turnType: "automatic",
			status: "running",
		});
		extensionHost.on("turn_failed", async () => {
			await engine.retryProcess(id);
		});
		const result = await engine.recordWorkerFailure(id, {
			errorCode: "process_exited",
			message: "Worker exited",
			errorClass: "infrastructure",
		});
		expect(result.ok).toBe(true);
		expect(deps.processes.getById(id)?.lifecycleStatus).toBe("active");
		expect(supervisor.spawnCalls).toEqual([id]);
		expect(supervisor.getWorker(id)).toBeDefined();
	});

	it("preempts a graceful stop and waits for it to finish before restarting on retry", async () => {
		const { deps, id, engine, supervisor } = setup();
		const turn = deps.turnRecords.create({
			instanceId: id,
			turnId: "automatic_turn",
			turnType: "automatic",
			status: "running",
		});
		const stopping = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		onTestFinished(() => release.resolve());
		const order: string[] = [];
		vi.spyOn(supervisor, "stopWorker")
			.mockImplementationOnce(async () => {
				stopping.resolve();
				await release.promise;
				order.push("stopped");
			})
			.mockImplementationOnce(async () => {
				order.push("restart");
			});
		const worker = supervisor.getWorker(id);
		if (!worker) throw new Error("Missing worker");
		vi.spyOn(worker, "kill").mockImplementation((signal) => {
			order.push(String(signal));
			release.resolve();
		});
		const failed = engine.recordTurnFailed(id, {
			instanceId: id,
			turnRecordId: turn.id,
			turnId: turn.turnId,
			turnType: turn.turnType,
			pathType: turn.pathType,
			errorSummary: "Failed",
		});
		await Promise.race([stopping.promise, failed]);
		expect(supervisor.stopWorker).toHaveBeenCalledOnce();
		expect(deps.processes.getById(id)?.lifecycleStatus).toBe("error");
		const retried = engine.retryProcess(id);
		expect((await Promise.all([failed, retried])).map((result) => result.ok)).toEqual([true, true]);
		expect(order).toEqual(["SIGKILL", "stopped", "restart"]);
		expect(supervisor.spawnCalls).toEqual([id]);
		expect(deps.processes.getById(id)?.lifecycleStatus).toBe("active");
	});
});
