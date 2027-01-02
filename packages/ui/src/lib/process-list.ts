import { get, writable } from "svelte/store";
import { mergeUniqueBy } from "./process-history.js";

/** Each active query owns its loaded range. Replace a refreshed range atomically. @internal */
export function createProcessList<Query, Item, Metadata extends object = Record<never, never>>(
	fetchPage: (
		query: Query,
		offset: number,
	) => Promise<{ items: Item[]; nextOffset: number | null } & Metadata>,
	key: (item: Item) => string,
	initial: Metadata,
	fallback: string,
) {
	const empty = {
		...initial,
		items: [] as Item[],
		nextOffset: null as number | null,
		loading: false,
		error: null as string | null,
	};
	const state = writable(empty);
	type Range = { offset: number; end: number };
	type View = { query: Query; start: number; end: number; failed?: Range; refreshPending: boolean };
	let current: View | null = null;

	async function load(view: View, range: Range) {
		state.update((state) => ({ ...state, loading: true, error: null }));
		try {
			const incoming: Item[] = [];
			let offset = range.offset;
			for (;;) {
				const page = await fetchPage(view.query, offset);
				if (current !== view) return false;
				const next = page.nextOffset;
				if (next !== null && next <= offset)
					throw new Error("The list stopped advancing. Refresh to try again.");
				incoming.push(...page.items);
				if (next !== null && next < range.end) {
					offset = next;
					continue;
				}
				const previous = range.offset === view.start ? [] : get(state).items;
				view.end = next ?? offset + page.items.length;
				view.failed = undefined;
				state.set({
					...page,
					items: mergeUniqueBy(previous, incoming, key),
					loading: false,
					error: null,
				});
				break;
			}
			if (view.refreshPending && current === view) {
				view.refreshPending = false;
				void refresh();
			}
			return true;
		} catch (error) {
			if (current !== view) return false;
			// A queued refresh still applies after a successful retry.
			view.failed = range;
			state.update((state) => ({
				...state,
				loading: false,
				error: error instanceof Error ? error.message : fallback,
			}));
			return false;
		}
	}

	function refresh() {
		if (!current) return;
		if (get(state).loading) {
			current.refreshPending = true;
			return;
		}
		return load(current, { offset: current.start, end: current.end });
	}

	return {
		subscribe: state.subscribe,
		get query() {
			return current?.query;
		},
		select(query: Query | null, start = 0, keepPrevious = false) {
			current = query === null ? null : { query, start, end: start, refreshPending: false };
			if (!keepPrevious) state.set(empty);
			if (current) return load(current, { offset: start, end: start });
		},
		refresh,
		more() {
			const { loading, nextOffset } = get(state);
			if (!current || loading) return;
			if (current.failed) return load(current, current.failed);
			if (nextOffset !== null) return load(current, { offset: nextOffset, end: nextOffset });
		},
	};
}
