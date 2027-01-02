/**
 * Only adjacent, explicitly linked retries of failed attempts form a group. Mapped
 * attempts also need the same frozen item. Check only the preceding item
 * so a retry chain never requires following parent pointers.
 */
export function groupRetryChains<T>(
	items: readonly T[],
	record: (item: T) => {
		id: string;
		turnId: string;
		parentTurnRecordId?: string | null;
		failed: boolean;
		iteration?: { runId: string; itemKey: string; index: number };
	} | null,
): T[][] {
	const groups: T[][] = [];
	let parent: ReturnType<typeof record> = null;
	let rootParent: string | null | undefined;
	for (const item of items) {
		const current = record(item);
		const group = groups.at(-1);
		if (
			group &&
			current &&
			parent?.failed &&
			current.parentTurnRecordId === parent.id &&
			current.turnId === parent.turnId &&
			current.iteration?.runId === parent.iteration?.runId &&
			current.iteration?.itemKey === parent.iteration?.itemKey &&
			current.iteration?.index === parent.iteration?.index &&
			current.id !== parent.id &&
			current.id !== rootParent
		) {
			group.push(item);
		} else {
			groups.push([item]);
			rootParent = current?.parentTurnRecordId;
		}
		parent = current;
	}
	return groups;
}
