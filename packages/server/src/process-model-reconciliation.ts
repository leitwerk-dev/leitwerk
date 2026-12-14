import type { ProcessInstance } from "@leitwerk-dev/domain";
import type { RepositoryBundle } from "./db/repositories.js";
import type { ModelStatusCacheSnapshot } from "./model-providers/model-status-cache.js";
import type { ProcessEngine } from "./process-engine/types.js";
import type { ServerProcessModelPolicy } from "./process-model-policy/index.js";

interface LoggerLike {
	info?: (...args: unknown[]) => void;
	warn?: (...args: unknown[]) => void;
}

function isClosed(process: ProcessInstance): boolean {
	return process.lifecycleStatus === "completed" || process.lifecycleStatus === "aborted";
}

/** Applies every model-status change to future rows and only restorations to process recovery. @internal */
export async function applyProcessModelAvailabilityTransitions(input: {
	snapshot: ModelStatusCacheSnapshot;
	reconcileFutureExecutions(profileIds: ReadonlySet<string>): Promise<void>;
	recoverProcesses(profileIds: ReadonlySet<string>): Promise<void>;
}): Promise<void> {
	const changed = new Set(
		input.snapshot.availabilityTransitions.map((transition) => transition.profileId),
	);
	if (changed.size === 0) return;
	await input.reconcileFutureExecutions(changed);

	const restored = new Set(
		input.snapshot.availabilityTransitions
			.filter(
				(transition) =>
					transition.to === "available" &&
					(transition.from === "unavailable" || transition.from === "stale"),
			)
			.map((transition) => transition.profileId),
	);
	if (restored.size > 0) await input.recoverProcesses(restored);
}

/**
 * Replaces only current, unaccepted starts parked by model availability. The
 * ProcessEngine operation supplies per-process coordination and current-start
 * rejection, making repeated transition/startup scans idempotent.
 *
 * @internal
 */
export async function recoverModelAvailabilityFailures(input: {
	processes: Pick<RepositoryBundle["processes"], "listAll">;
	turnStarts: Pick<RepositoryBundle["turnStarts"], "getById">;
	commands: Pick<ProcessEngine, "retryStartupAutomatically">;
	policy: ServerProcessModelPolicy;
	availability: ModelStatusCacheSnapshot;
	cause: "availability_transition" | "startup_reconciliation";
	profileIds?: ReadonlySet<string>;
	logger?: { warn(payload: Record<string, unknown>, message: string): void };
}): Promise<number> {
	let recovered = 0;
	for (const process of input.processes.listAll()) {
		if (process.lifecycleStatus !== "error" || process.currentExecution?.kind !== "worker_start") {
			continue;
		}
		const start = input.turnStarts.getById(process.currentExecution.id);
		if (!start || start.state.kind !== "preparation_failed") continue;
		if (start.state.code !== "model_unavailable" && start.state.code !== "model_stale") continue;
		if (
			input.profileIds &&
			start.state.modelSelectionProvenance?.kind !== "inherited" &&
			(!start.state.requestedModelProfileId ||
				!input.profileIds.has(start.state.requestedModelProfileId))
		) {
			continue;
		}
		const evaluation = input.policy.evaluate({
			kind: "preparation_recovery",
			cause: input.cause,
			process,
			currentStart: start,
			availability: input.availability,
		});
		if (!evaluation.ok || !evaluation.selection) continue;
		const result = await input.commands.retryStartupAutomatically(process.id, start.id, {
			availabilityCause: input.cause,
		});
		if (result.ok && result.data.status === "retried") recovered += 1;
		else if (!result.ok && result.code !== "stale_turn_start") {
			input.logger?.warn(
				{ instanceId: process.id, startRecordId: start.id, code: result.code },
				"Model availability recovery was rejected",
			);
		}
	}
	return recovered;
}

/** Parks intrinsically malformed durable model state without rewriting model choices. @internal */
export async function reconcilePersistedProcessModelIntegrity(input: {
	processes: RepositoryBundle["processes"];
	commands: Pick<ProcessEngine, "parkProcessLifecycle">;
	policy: ServerProcessModelPolicy;
	logger?: LoggerLike;
}): Promise<void> {
	let parkedCount = 0;
	for (const process of input.processes.listAll()) {
		if (isClosed(process) || process.lifecycleStatus === "error") continue;
		const integrity = input.policy.inspectPersistedState(process);
		if (integrity.kind === "valid") continue;

		const issueCodes = integrity.issues.map((issue) => issue.code);
		const result = await input.commands.parkProcessLifecycle(process.id, {
			reason: `Persisted model state is malformed (${issueCodes.join(", ")})`,
		});
		if (result.ok) {
			parkedCount += 1;
			input.logger?.warn?.(
				{ instanceId: process.id, processId: process.processId, issues: integrity.issues },
				"Parked malformed persisted process model state during startup",
			);
		} else {
			input.logger?.warn?.(
				{ instanceId: process.id, processId: process.processId, issues: integrity.issues, result },
				"Failed to park malformed persisted process model state during startup",
			);
		}
	}
	input.logger?.info?.(
		{ parkedCount },
		"Persisted process model integrity reconciliation complete",
	);
}
