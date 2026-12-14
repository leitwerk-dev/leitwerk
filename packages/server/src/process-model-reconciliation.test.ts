import type { ProcessInstance } from "@leitwerk-dev/domain";
import { describe, expect, it, vi } from "vitest";
import type { ServerProcessModelPolicy } from "./process-model-policy/index.js";
import {
	applyProcessModelAvailabilityTransitions,
	reconcilePersistedProcessModelIntegrity,
	recoverModelAvailabilityFailures,
} from "./process-model-reconciliation.js";
import { createOwnedTestDeps as createTestDeps } from "./test-helpers/owned-test-deps.js";
import {
	createModelAvailabilitySnapshot,
	createTestModelPolicy,
	createTestProcessInstance,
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

function errorProcess() {
	return createTestProcessInstance({
		id: "p1",
		lifecycleStatus: "error",
		currentExecution: { kind: "worker_start", id: "s1" },
		planRevision: 1,
		selectedTurnModelProfileId: "profile",
		selectedTurnModelKind: "inherited",
		selectedTurnModelSource: "catalog_default",
	});
}

function failedStart(code: "model_unavailable" | "model_stale" | "provider_preflight_failed") {
	return createTestTurnStart({
		instanceId: "p1",
		state: {
			kind: "preparation_failed" as const,
			requestedModelProfileId: "profile",
			providerOptions: {},
			code,
			safeSummary: "Unavailable",
			modelSelectionProvenance: { kind: "inherited" as const, source: "catalog_default" as const },
			availabilityRevision: 1,
		},
	});
}

const recoveryAvailability = createModelAvailabilitySnapshot([], 2);

function recoveryPolicy(): ServerProcessModelPolicy {
	const base = createTestModelPolicy().policy;
	return {
		...base,
		evaluate: (request) =>
			request.kind === "preparation_recovery"
				? {
						ok: true,
						selection: {
							modelProfileId: "profile",
							provenance: { kind: "inherited", source: "catalog_default" },
						},
						availabilityRevision: 2,
					}
				: base.evaluate(request),
	};
}

function recover(
	commands: Parameters<typeof recoverModelAvailabilityFailures>[0]["commands"],
	overrides: Partial<Parameters<typeof recoverModelAvailabilityFailures>[0]> = {},
) {
	return recoverModelAvailabilityFailures({
		processes: { listAll: () => [errorProcess()] },
		turnStarts: { getById: (id) => (id === "s1" ? failedStart("model_unavailable") : null) },
		commands,
		policy: recoveryPolicy(),
		availability: recoveryAvailability,
		cause: "availability_transition",
		...overrides,
	});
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
	it.each([
		["a current pre-acceptance availability failure", undefined],
		["inherited recovery when the requested profile changes", new Set(["replacement"])],
	])("retries %s", async (_case, profileIds) => {
		const retryStartupAutomatically = vi.fn(async () => ({
			ok: true as const,
			process: errorProcess(),
			data: {
				status: "retried" as const,
				reason: "Restored",
				starts: 2,
				maxStarts: 3,
				nextRetryAt: null,
			},
		}));
		const recovered = await recover({ retryStartupAutomatically }, { profileIds });
		expect(recovered).toBe(1);
		expect(retryStartupAutomatically).toHaveBeenCalledWith("p1", "s1", {
			availabilityCause: "availability_transition",
		});
	});

	it("suppresses the benign stale turn-start race", async () => {
		const warn = vi.fn();
		const retryStartupAutomatically = vi.fn(async () => ({
			ok: false as const,
			code: "stale_turn_start" as const,
			error: "already replaced",
		}));
		const recovered = await recover({ retryStartupAutomatically }, { logger: { warn } });
		expect(retryStartupAutomatically).toHaveBeenCalledExactlyOnceWith("p1", "s1", {
			availabilityCause: "availability_transition",
		});
		expect(recovered).toBe(0);
		expect(warn).not.toHaveBeenCalled();
	});

	it("never retries provider preflight failures", async () => {
		const retryStartupAutomatically = vi.fn();
		await recover(
			{ retryStartupAutomatically },
			{
				turnStarts: {
					getById: (id) => (id === "s1" ? failedStart("provider_preflight_failed") : null),
				},
				cause: "startup_reconciliation",
			},
		);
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
