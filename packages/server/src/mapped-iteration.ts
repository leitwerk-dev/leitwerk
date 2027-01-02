import type { MappedItem, TurnStartRecord } from "@leitwerk-dev/domain";
import type { MappedTurnIteration } from "@leitwerk-dev/process-sdk";
import type { RepositoryBundle } from "./db/repositories.js";

/** @internal */
export function mappedIteration(
	runId: string,
	itemCount: number,
	item: Pick<MappedItem, "itemIndex" | "itemKey" | "label" | "itemJson">,
): MappedTurnIteration {
	return {
		runId,
		itemCount,
		itemKey: item.itemKey,
		itemIndex: item.itemIndex,
		itemLabel: item.label,
		item: JSON.parse(item.itemJson),
	};
}

/** Resolve only the active frozen item that belongs to this reservation. @internal */
export function currentMappedIteration(
	start: Pick<TurnStartRecord, "instanceId" | "turnId" | "iteration">,
	mappedRuns: Pick<RepositoryBundle["mappedRuns"], "getById" | "getItem"> | undefined,
): MappedTurnIteration | undefined {
	const ref = start.iteration;
	if (!ref || !mappedRuns) return undefined;
	const run = mappedRuns.getById(ref.runId);
	if (
		!run ||
		run.instanceId !== start.instanceId ||
		run.turnId !== start.turnId ||
		run.status !== "active" ||
		run.nextIndex !== ref.itemIndex
	)
		return undefined;
	const item = mappedRuns.getItem(run.id, ref.itemIndex);
	if (
		!item ||
		item.instanceId !== start.instanceId ||
		item.itemKey !== ref.itemKey ||
		item.status !== "pending"
	)
		return undefined;
	return mappedIteration(run.id, run.itemCount, item);
}
