import type {
	ProcessBrowseFacets,
	ProcessBrowseItem,
	ProcessBrowsePagination,
	ProcessSidebarInstance,
	ProcessSidebarType,
} from "@leitwerk-dev/protocol/http-contracts";
import { get, writable } from "svelte/store";
import {
	fetchProcessBrowse,
	fetchProcessSidebar,
	fetchProcessSidebarInstances,
	type ProcessBrowseRequest,
	type ProcessSidebarQuery,
} from "./api.js";

// Batch bursts, but don't postpone updates indefinitely on a busy installation.
function batchRefresh(refresh: () => void) {
	let quiet: ReturnType<typeof setTimeout> | undefined;
	let deadline: ReturnType<typeof setTimeout> | undefined;
	let lastRefresh = Number.NEGATIVE_INFINITY;
	function clear() {
		clearTimeout(quiet);
		clearTimeout(deadline);
		quiet = deadline = undefined;
	}
	function flush() {
		clear();
		lastRefresh = Date.now();
		refresh();
	}
	return {
		clear,
		reset() {
			clear();
			lastRefresh = Number.NEGATIVE_INFINITY;
		},
		schedule(loadedRows = 0) {
			// A deep list needs multiple reads. Respond to the first change
			// promptly, then revalidate at most once per second during a burst.
			const delay = loadedRows > 100 ? lastRefresh + 1000 - Date.now() : 0;
			clearTimeout(quiet);
			quiet = setTimeout(flush, Math.max(100, delay));
			deadline ??= setTimeout(flush, Math.max(500, delay));
		},
	};
}

type ListRow = ProcessBrowseItem | { kind: string; id: string };

/** Match HTTP rows, rendered lists and saved positions by kind and ID. @internal */
export function processListRowKey(row: ListRow) {
	const id = "id" in row ? row.id : row.kind === "process" ? row.item.instanceId : row.item.id;
	return `${row.kind}:${id}`;
}

// A refresh replaces the entire requested window in server order. Keep the
// existing objects for unchanged rows so Svelte can skip their projections.
function reconcileRows<T extends ListRow>(current: T[], incoming: T[], append: boolean): T[] {
	const previous = new Map(current.map((row) => [processListRowKey(row), row]));
	const next = append ? previous : new Map<string, T>();
	for (const row of incoming) {
		const id = processListRowKey(row);
		const old = previous.get(id);
		next.set(id, old && JSON.stringify(old) === JSON.stringify(row) ? old : row);
	}
	const rows = [...next.values()];
	return rows.length === current.length && rows.every((row, i) => row === current[i])
		? current
		: rows;
}

/** @internal */
export const sidebarSummary = writable({
	types: [] as ProcessSidebarType[],
	loading: true,
	error: null as string | null,
});

const emptySidebarPage = {
	items: [] as ProcessSidebarInstance[],
	nextOffset: null as number | null,
	loading: false,
	error: null as string | null,
};
/** @internal */
export const sidebarInstances = writable(emptySidebarPage);

let summaryLoading = false;
let summaryQueued = false;
let activeSidebarQuery: ProcessSidebarQuery | null = null;
let failedSidebarRequest: { offset: number; windowEnd: number } | null = null;
let refreshSidebarAfterPage = false;
let sidebarSearch: ReturnType<typeof setTimeout> | undefined;
let sidebarController: AbortController | null = null;
const sidebarReload = batchRefresh(() => void refreshProcessSidebar());

/** @internal */
export function scheduleSidebarRefresh() {
	sidebarReload.schedule(activeSidebarQuery ? get(sidebarInstances).items.length : 0);
}

/** @internal */
export async function loadProcessSidebarSummary() {
	if (summaryLoading) {
		summaryQueued = true;
		return;
	}
	summaryLoading = true;
	sidebarSummary.update((state) => ({ ...state, loading: true, error: null }));
	try {
		const { types } = await fetchProcessSidebar();
		types.sort(
			(a, b) =>
				a.displayName.localeCompare(b.displayName) || a.processId.localeCompare(b.processId),
		);
		sidebarSummary.set({ types, loading: false, error: null });
	} catch (error) {
		sidebarSummary.update((state) => ({
			...state,
			loading: false,
			error: error instanceof Error ? error.message : "Couldn't load process types",
		}));
	} finally {
		summaryLoading = false;
		if (summaryQueued) {
			summaryQueued = false;
			void loadProcessSidebarSummary();
		}
	}
}

/** @internal */
export function setProcessSidebarQuery(query: ProcessSidebarQuery | null) {
	const typing =
		query?.query &&
		query.processId === activeSidebarQuery?.processId &&
		query.bucket === activeSidebarQuery.bucket;
	clearTimeout(sidebarSearch);
	sidebarController?.abort();
	activeSidebarQuery = query;
	failedSidebarRequest = null;
	refreshSidebarAfterPage = false;
	sidebarInstances.set(query ? { ...emptySidebarPage, loading: true } : emptySidebarPage);
	if (!query) return;
	if (typing) sidebarSearch = setTimeout(() => void loadSidebarPage(0), 180);
	else void loadSidebarPage(0);
}

async function loadSidebarPage(offset: number, windowEnd = 0): Promise<boolean> {
	const query = activeSidebarQuery;
	if (!query) return false;
	const controller = new AbortController();
	sidebarController = controller;
	const { signal } = controller;
	sidebarInstances.update((state) => ({ ...state, loading: true }));
	try {
		let nextOffset: number | null = offset;
		const incoming: ProcessSidebarInstance[] = [];
		do {
			// Interactive pages retain the server's 40-row default. Revalidate a
			// larger open list in up to 100-row chunks without expanding its range.
			const limit = windowEnd ? Math.min(100, windowEnd - nextOffset) : undefined;
			const page = await fetchProcessSidebarInstances(query, nextOffset, { signal, limit });
			if (signal.aborted) return false;
			incoming.push(...page.items);
			nextOffset = page.nextOffset;
		} while (nextOffset !== null && nextOffset < windowEnd);
		failedSidebarRequest = null;
		sidebarInstances.update((state) => ({
			items: reconcileRows(state.items, incoming, offset > 0),
			nextOffset,
			loading: false,
			error: null,
		}));
		if (refreshSidebarAfterPage) {
			refreshSidebarAfterPage = false;
			void refreshSidebarInstances();
		}
		return true;
	} catch (error) {
		if (signal.aborted) return false;
		failedSidebarRequest = { offset, windowEnd };
		sidebarInstances.update((state) => ({
			...state,
			loading: false,
			error: error instanceof Error ? error.message : "Couldn't load process instances",
		}));
		return false;
	} finally {
		if (sidebarController === controller) sidebarController = null;
	}
}

/** @internal */
export function loadMoreProcessSidebarInstances() {
	const state = get(sidebarInstances);
	if (state.loading) return;
	if (failedSidebarRequest) {
		const { offset, windowEnd } = failedSidebarRequest;
		return loadSidebarPage(offset, windowEnd);
	}
	if (state.nextOffset !== null) return loadSidebarPage(state.nextOffset);
}

function refreshSidebarInstances() {
	if (!activeSidebarQuery) return;
	const state = get(sidebarInstances);
	if (state.loading || failedSidebarRequest?.offset) {
		refreshSidebarAfterPage = true;
		return;
	}
	return loadSidebarPage(0, state.nextOffset ?? Math.ceil(state.items.length / 40) * 40);
}

/** @internal */
export async function refreshProcessSidebar() {
	sidebarReload.clear();
	await Promise.all([loadProcessSidebarSummary(), refreshSidebarInstances()]);
}

/** @internal */
export const browseItems = writable<ProcessBrowseItem[]>([]);
/** @internal */
export const browseState = writable({
	request: null as ProcessBrowseRequest | null,
	loading: false,
	error: null as string | null,
	pagination: null as ProcessBrowsePagination | null,
	facets: null as ProcessBrowseFacets | null,
});

interface BrowseWindow {
	request: ProcessBrowseRequest;
	end: number;
	inFlight: AbortController | null;
	refreshQueued: boolean;
}

let browseActive = false;
let browse: BrowseWindow | null = null;
const browseRefreshListeners = new Set<() => void>();
const browseReload = batchRefresh(() => {
	for (const listener of browseRefreshListeners) listener();
	if (browseActive && browse) void loadProcessBrowse(browse.request);
});

/** @internal */
export function cancelProcessBrowse() {
	browseReload.reset();
	browse?.inFlight?.abort();
	browse = null;
	if (get(browseState).loading) browseState.update((state) => ({ ...state, loading: false }));
}

/** @internal */
export function setProcessBrowseActive(active: boolean) {
	browseActive = active;
	if (!active) cancelProcessBrowse();
}

/** @internal */
export async function loadProcessBrowse(
	request: ProcessBrowseRequest = {},
	options: { append?: boolean; restoreCount?: number } = {},
) {
	const append = options.append ?? false;
	if (append) {
		// During search debounce, the displayed page still belongs to the old request.
		const { loading, error, pagination } = get(browseState);
		if (request !== browse?.request || loading || error || !pagination?.hasMore) return;
	} else {
		browseReload.clear();
		if (browse?.request !== request) {
			browse?.inFlight?.abort();
			browse = { request, end: options.restoreCount ?? 0, inFlight: null, refreshQueued: false };
		}
	}
	const active = browse;
	if (!active) return;
	if (active.inFlight) {
		active.refreshQueued = true;
		return;
	}
	const controller = new AbortController();
	active.inFlight = controller;
	const { signal } = controller;
	browseState.update((state) => ({ ...state, loading: true, error: null }));
	try {
		const previous = get(browseItems);
		const first = append ? { ...request, offset: active.end } : request;
		let page = await fetchProcessBrowse(first, signal);
		if (signal.aborted) return;
		const incoming = [...page.items];
		// Publish only after revalidating all loaded pages. A mid-window failure
		// leaves the old rows, facets and pagination intact for a retry.
		while (
			!append &&
			page.pagination.hasMore &&
			incoming.length < active.end &&
			page.items.length
		) {
			page = await fetchProcessBrowse({ ...request, offset: incoming.length }, signal);
			if (signal.aborted) return;
			incoming.push(...page.items);
		}
		const rows = reconcileRows(previous, incoming, append);
		// OFFSET follows the server's page, even if a concurrent reorder
		// repeated a row the operator already saw.
		active.end = page.pagination.offset + page.items.length;
		if (rows !== previous) browseItems.set(rows);
		browseState.set({
			request,
			loading: false,
			error: null,
			pagination: page.pagination,
			facets: page.facets,
		});
	} catch (err) {
		if (signal.aborted) return;
		browseState.update((state) => ({
			...state,
			loading: false,
			error: err instanceof Error ? err.message : "Couldn't browse processes",
		}));
	} finally {
		active.inFlight = null;
		if (active.refreshQueued && !signal.aborted) {
			active.refreshQueued = false;
			void loadProcessBrowse(request);
		}
	}
}

/** Dashboard previews follow the same batched updates as the process browser. @internal */
export function onProcessBrowseRefresh(listener: () => void) {
	browseRefreshListeners.add(listener);
	return () => {
		browseRefreshListeners.delete(listener);
	};
}

/** @internal */
export function scheduleProcessBrowseRefresh() {
	if (browseRefreshListeners.size > 0 || (browseActive && browse))
		browseReload.schedule(browse?.end);
}
