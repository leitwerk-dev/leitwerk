import { describe, expect, it } from "vitest";
import { createProcessOperationCoordinator } from "../../process-operation-coordinator.js";
import { createOwnedTestDeps as createTestDeps } from "../../test-helpers/owned-test-deps.js";
import { createDefaultTestProcessGraphRegistry } from "../../test-helpers/process-fixtures.js";
import { createSelectedTurnStart } from "../../test-helpers/unit-deps.js";
import { createEngineRunner } from "../runner.js";
import { RetryStartup } from "./retry-startup.js";

function setup(
	kind: "bootstrap_failed" | "preparation_failed",
	iteration?: { runId: string; itemKey: string; itemIndex: number },
) {
	const base = createTestDeps();
	const run = createEngineRunner({
		...base,
		processOperations: createProcessOperationCoordinator(),
		getSupervisor: () => undefined,
		processGraphs: createDefaultTestProcessGraphRegistry(),
	});
	const process = base.processes.create({
		processId: "ticket_issue_process",
		selectedTurnId: "generate_plan",
		lifecycleStatus: "error",
	});
	createSelectedTurnStart(base, {
		id: "tsr_old",
		instanceId: process.id,
		turnId: "generate_plan",
		turnType: "llm",
		proposedTurnRecordId: "trn_old",
		iteration,
		state:
			kind === "bootstrap_failed"
				? {
						kind,
						start: {
							kind: "llm",
							model: { profileId: "p", providerId: "openai", modelId: "gpt", thinkingLevel: "low" },
							providerOptions: {},
							providerWorkerConfig: null,
							piResourceSnapshotDigest: "d",
							workerRuntimeProfileId: "local",
							piSettings: {},
						},
						failedWorkerLeaseId: null,
						code: "x",
						safeSummary: "x",
					}
				: {
						kind,
						requestedModelProfileId: "p",
						providerOptions: {},
						code: "model_unavailable",
						safeSummary: "x",
					},
	});

	return {
		deps: base,
		instanceId: process.id,
		retry: (startRecordId = "tsr_old") =>
			run(RetryStartup, { instanceId: process.id, startRecordId }),
	};
}

describe("RetryStartup", () => {
	it("prepares current resources for an LLM bootstrap retry without creating an attempt", async () => {
		const { deps, retry, instanceId } = setup("bootstrap_failed");
		const result = await retry();
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		const replacement = deps.turnStarts.getById(result.data.startRecordId);
		expect(replacement).toMatchObject({
			startKind: "startup_retry",
			state: {
				kind: "preparation_failed",
				requestedModelProfileId: "p",
				providerOptions: {},
				code: "model_required",
			},
		});
		expect(replacement).not.toHaveProperty("state.start.piResourceSnapshotDigest");
		expect(deps.turnStarts.getById("tsr_old")?.state.kind).toBe("bootstrap_failed");
		expect(deps.turnRecords.listByInstance(instanceId)).toEqual([]);
		expect(result.process.lifecycleStatus).toBe("error");
	});
	it("retains the mapped item on preparation retry and fences the old start", async () => {
		const iteration = { runId: "mlr_1", itemKey: "b", itemIndex: 1 };
		const { deps, retry, instanceId } = setup("preparation_failed", iteration);
		const result = await retry();
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(deps.turnStarts.getById(result.data.startRecordId)?.iteration).toEqual(iteration);
		expect(result.process.lifecycleStatus).toBe("error");
		expect(await retry()).toMatchObject({ ok: false, code: "stale_turn_start" });
		expect(deps.turnStarts.listByInstance(instanceId)).toHaveLength(2);
	});
});
