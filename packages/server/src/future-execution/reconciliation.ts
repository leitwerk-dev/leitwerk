import type { RepositoryBundle } from "../db/repositories.js";
import type { ModelStatusCacheSnapshot } from "../model-providers/model-status-cache.js";
import type { ProcessActionRegistry } from "../process-action-registry.js";
import type { ProcessGraphRegistry } from "../process-graph.js";
import {
	evaluateAtStableAvailabilityRevision,
	type ServerProcessModelPolicy,
} from "../process-model-policy/index.js";
import type { ProcessOperationCoordinator } from "../process-operation-coordinator.js";
import type { Broadcaster } from "../ws/broadcast.js";
import {
	projectFutureExecutionModelState,
	sameModelPolicyState,
	toFutureExecutionBlockReason,
} from "./model-projection.js";
import {
	type FutureUpdatedFrame,
	futureUpdatedFrame,
	publishFutureUpdates,
	runFutureExecutionExclusive,
} from "./support.js";

/** Revalidates durable future blocks after startup or an availability transition. */
export async function reconcileFutureExecutionModelBlocks(input: {
	futureExecutions: Pick<
		RepositoryBundle["futureExecutions"],
		"listAll" | "getById" | "applyOccurrence"
	>;
	processes: Pick<RepositoryBundle["processes"], "getById">;
	projects: Pick<RepositoryBundle["projects"], "listByInstance">;
	turnRecords: RepositoryBundle["turnRecords"];
	processGraphs: ProcessGraphRegistry;
	processActionRegistry: ProcessActionRegistry;
	processOperations: ProcessOperationCoordinator;
	policy: ServerProcessModelPolicy;
	availability: ModelStatusCacheSnapshot;
	getModelAvailabilitySnapshot: () => ModelStatusCacheSnapshot;
	profileIds?: ReadonlySet<string>;
	instanceId?: string;
	broadcaster: Broadcaster;
	asOf: string;
}) {
	const frames: FutureUpdatedFrame[] = [];
	for (const candidate of input.futureExecutions.listAll()) {
		if (input.instanceId && candidate.instanceId !== input.instanceId) continue;
		await runFutureExecutionExclusive(input.processOperations, candidate.id, async () => {
			const current = input.futureExecutions.getById(candidate.id);
			// Only an operator's schedule edit or Run Now may retry credential validation.
			if (!current || current.blockedReason?.code === "repository_credentials_unavailable") return;
			if (
				current.modelSelection &&
				input.profileIds &&
				!input.profileIds.has(current.modelSelection.modelProfileId)
			)
				return;
			const evaluation = await evaluateAtStableAvailabilityRevision({
				availability: input.availability,
				getModelAvailabilitySnapshot: input.getModelAvailabilitySnapshot,
				evaluate: (availability) =>
					projectFutureExecutionModelState({ ...input, availability }, current),
			});
			const patch = evaluation.ok
				? evaluation.value
				: {
						modelSelection: current.modelSelection,
						blockedReason: toFutureExecutionBlockReason(
							{
								ok: false,
								code: "stale_evaluation_snapshot",
								selection: current.modelSelection ?? null,
								availabilityRevision: evaluation.availability.revision,
							},
							input.asOf,
							current.blockedReason,
						),
					};
			if (!patch || sameModelPolicyState(current, patch)) return;
			const updated = input.futureExecutions.applyOccurrence({ expected: current, patch });
			if (updated) frames.push(futureUpdatedFrame(updated, "updated"));
		});
	}
	const reaction = await publishFutureUpdates(input.broadcaster, frames);
	return { changed: frames.length, reaction };
}
