import type { ProcessInstance } from "@leitwerk-dev/domain";
import { describe, expect, it, vi } from "vitest";
import {
	applyProcessModelAvailabilityTransitions,
	reconcilePersistedProcessModelIntegrity,
	recoverModelAvailabilityFailures,
} from "./process-model-reconciliation.js";
import { createOwnedTestDeps as createTestDeps } from "./test-helpers/owned-test-deps.js";
import {
	createTestModelPolicy,
	createTestTurnStart,
} from "./test-helpers/process-model-fixtures.js";

function availabilitySnapshot() {
	return {
		revision: 4,
		capturedAt: "2026-01-01T00:00:00.000Z",
		profiles: [],
		availabilityTransitions: [
			{ profileId: "degraded", from: "available" as const, to: "unavailable" as const },
			{ profileId: "stale", from: "unavailable" as const, to: "stale" as const },
			{ profileId: "restored", from: "stale" as const, to: "available" as const },
		],
	};
}

function pendingStart(code: "model_unavailable" | "model_stale" | "provider_preflight_failed") {
	const { processes, turnStarts } = createTestDeps();
	const process = processes.create({
		processId: "policy",
		selectedTurnId: "run",
		lifecycleStatus: "error",
	});
	for (const id of ["old", "current"]) {
		turnStarts.create(
			createTestTurnStart({
				id,
				instanceId: process.id,
				proposedTurnRecordId: `turn_${id}`,
				state: {
					kind: "preparation_failed",
					requestedModelProfileId: "profile",
					providerOptions: {},
					code,
					safeSummary: "Unavailable",
					availabilityRevision: 1,
					modelSelectionProvenance: { kind: "inherited", source: "catalog_default" },
				},
			}),
		);
	}
	processes.update(process.id, { currentExecution: { kind: "worker_start", id: "current" } });
	return { process, turnStarts };
}

describe("process model availability transition wiring", () => {
	it("reconciles every changed profile but recovers processes only for restorations", async () => {
		const reconcileFutureExecutions = vi.fn(async () => {});
		const recoverProcesses = vi.fn(async () => {});

		await applyProcessModelAvailabilityTransitions({
			snapshot: availabilitySnapshot(),
			reconcileFutureExecutions,
			recoverProcesses,
		});

		expect([...reconcileFutureExecutions.mock.calls[0][0]].sort()).toEqual([
			"degraded",
			"restored",
			"stale",
		]);
		expect([...recoverProcesses.mock.calls[0][0]]).toEqual(["restored"]);
	});
});

describe("model availability recovery", () => {
	it("only retries the current start when the captured profile returns", async () => {
		const { process, turnStarts } = pendingStart("model_unavailable");
		const retryStartupAutomatically = vi.fn(async () => ({
			ok: true as const,
			process,
			data: {
				status: "retried" as const,
				reason: "Restored",
				starts: 2,
				maxStarts: 3,
				nextRetryAt: null,
			},
		}));
		const recover = (profileId: string) =>
			recoverModelAvailabilityFailures({
				turnStarts,
				commands: { retryStartupAutomatically },
				profileIds: new Set([profileId]),
			});
		expect(await recover("replacement")).toBe(0);
		expect(await recover("profile")).toBe(1);
		expect(retryStartupAutomatically).toHaveBeenCalledExactlyOnceWith(process.id, "current", {
			availabilityCause: "availability_transition",
		});
	});

	it("suppresses the benign stale turn-start race at startup", async () => {
		const { process, turnStarts } = pendingStart("model_stale");
		const warn = vi.fn();
		const retryStartupAutomatically = vi.fn(async () => ({
			ok: false as const,
			code: "stale_turn_start" as const,
			error: "already replaced",
		}));
		const recovered = await recoverModelAvailabilityFailures({
			turnStarts,
			commands: { retryStartupAutomatically },
			logger: { warn },
		});
		expect(retryStartupAutomatically).toHaveBeenCalledExactlyOnceWith(process.id, "current", {
			availabilityCause: "startup_reconciliation",
		});
		expect(recovered).toBe(0);
		expect(warn).not.toHaveBeenCalled();
	});

	it("never retries provider preflight failures", async () => {
		const { turnStarts } = pendingStart("provider_preflight_failed");
		const retryStartupAutomatically = vi.fn();
		await recoverModelAvailabilityFailures({ turnStarts, commands: { retryStartupAutomatically } });
		expect(retryStartupAutomatically).not.toHaveBeenCalled();
	});
});

describe("persisted process model startup reconciliation", () => {
	it("parks malformed open processes without rewriting their model state", async () => {
		const deps = createTestDeps();
		const { policy } = createTestModelPolicy();
		const process = deps.processes.create({
			processId: "policy",
			selectedTurnId: "run",
			lifecycleStatus: "waiting",
			turnConfigsJson: JSON.stringify({ run: [] }),
			defaultModelProfileId: "removed",
		});
		const park = vi.fn(async (instanceId: string) => {
			deps.processes.update(instanceId, { lifecycleStatus: "error" });
			return {
				ok: true as const,
				process: deps.processes.getById(instanceId) as ProcessInstance,
				data: undefined,
			};
		});

		await reconcilePersistedProcessModelIntegrity({
			processes: deps.processes,
			commands: { parkProcessLifecycle: park },
			policy,
		});

		expect(park).toHaveBeenCalledWith(process.id, {
			reason: "Persisted model state is malformed (invalid_turn_configs_json)",
		});
		expect(deps.processes.getById(process.id)).toMatchObject({
			lifecycleStatus: "error",
			turnConfigsJson: JSON.stringify({ run: [] }),
			defaultModelProfileId: "removed",
		});
	});

	it("leaves valid missing-profile state and closed processes unchanged", async () => {
		const deps = createTestDeps();
		const { policy } = createTestModelPolicy({ profiles: [{ id: "available" }] });
		const valid = deps.processes.create({
			processId: "policy",
			selectedTurnId: "run",
			lifecycleStatus: "active",
			defaultModelProfileId: "missing",
			turnConfigsJson: JSON.stringify({ run: { modelProfileId: "missing" } }),
		});
		deps.processes.create({
			processId: "policy",
			selectedTurnId: "run",
			lifecycleStatus: "completed",
			turnConfigsJson: JSON.stringify({ run: [] }),
		});
		const park = vi.fn();

		await reconcilePersistedProcessModelIntegrity({
			processes: deps.processes,
			commands: { parkProcessLifecycle: park },
			policy,
		});

		expect(park).not.toHaveBeenCalled();
		expect(deps.processes.getById(valid.id)?.lifecycleStatus).toBe("active");
	});

	it("is idempotent for processes already parked in error", async () => {
		const deps = createTestDeps();
		const { policy } = createTestModelPolicy();
		deps.processes.create({
			processId: "policy",
			selectedTurnId: "run",
			lifecycleStatus: "error",
			turnConfigsJson: JSON.stringify({ run: [] }),
		});
		const park = vi.fn();

		await reconcilePersistedProcessModelIntegrity({
			processes: deps.processes,
			commands: { parkProcessLifecycle: park },
			policy,
		});

		expect(park).not.toHaveBeenCalled();
	});
});
