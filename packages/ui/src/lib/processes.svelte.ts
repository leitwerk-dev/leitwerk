import { WS_PRIMARY_PATH_TYPES, type WsFrame } from "@leitwerk-dev/protocol";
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
	fetchProcessDetail,
	fetchProcessSidebar,
	fetchProcessSidebarInstances,
	type ProcessBrowseRequest,
	type ProcessDetailData,
	type ProcessSidebarQuery,
} from "./api";
import { applyPrimaryPathFrame, isFullPrimaryPathDetailFrame } from "./primary-path-detail.js";
import { replayPrimaryPathFramesAfterSnapshot } from "./primary-path-replay.js";
import { mergeProcessHistory, mergeUniqueBy } from "./process-history.js";
import { createRequestGuard } from "./request-guard.js";
import { classifyWsEvent, type WsAction } from "./ws-classifier.js";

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
export const sidebarInstances = writable(emptySidebarPage);

export const browseItems = writable<ProcessBrowseItem[]>([]);
export const browseState = writable({
	loading: false,
	error: null as string | null,
	pagination: null as ProcessBrowsePagination | null,
	facets: null as ProcessBrowseFacets | null,
});

export const detailState = writable({
	data: null as ProcessDetailData | null,
	loading: false,
	error: null as string | null,
	loadedAtMs: 0,
});

const PROCESS_BROWSE_WS_REFRESH_DELAY_MS = 100;

function createReloadScheduler() {
	let timer: ReturnType<typeof setTimeout> | null = null;
	return {
		clear() {
			if (timer) clearTimeout(timer);
			timer = null;
		},
		schedule(reload: () => void, delayMs: number) {
			this.clear();
			timer = setTimeout(() => {
				timer = null;
				reload();
			}, delayMs);
		},
	};
}

let browseActive = false;
let activeBrowseRequest: ProcessBrowseRequest | null = null;
const sidebarReload = createReloadScheduler();
let activeSidebarQuery: ProcessSidebarQuery | null = null;
let failedSidebarRequest: { offset: number; windowEnd: number } | null = null;
let refreshSidebarAfterPage = false;
const browseReload = createReloadScheduler();
const browseRefreshListeners = new Set<() => void>();
let detailInstanceId: string | null = null;
const detailReload = createReloadScheduler();
const pendingPrimaryPathFramesByInstanceId = new Map<
	string,
	Array<Extract<WsAction, { kind: "apply_primary_path_frame" }>["frame"]>
>();

const sidebarSummaryGuard = createRequestGuard();
const sidebarPageGuard = createRequestGuard();
const browseGuard = createRequestGuard();
const detailGuard = createRequestGuard();
const historyGuard = createRequestGuard();
export const historyState = writable({ loading: false, error: null as string | null });

export async function loadEarlierProcessHistory() {
	const current = get(detailState).data;
	const before = current?.timeline.history?.beforeTurnRecordId;
	if (!current || !before || get(historyState).loading) return;
	const generation = historyGuard.next();
	historyState.set({ loading: true, error: null });
	try {
		const older = await fetchProcessDetail(current.process.id, before);
		if (historyGuard.isStale(generation)) return;
		detailState.update((state) =>
			state.data?.process.id === current.process.id
				? { ...state, data: mergeProcessHistory(state.data, older) }
				: state,
		);
		historyState.set({ loading: false, error: null });
	} catch (error) {
		if (historyGuard.isStale(generation)) return;
		historyState.set({
			loading: false,
			error: error instanceof Error ? error.message : "Couldn't load earlier steps",
		});
	}
}

export function setProcessBrowseActive(active: boolean) {
	browseActive = active;
	if (!active) {
		browseReload.clear();
		activeBrowseRequest = null;
	}
}

function clearPendingPrimaryPathFrames(instanceId?: string) {
	if (typeof instanceId === "string") {
		pendingPrimaryPathFramesByInstanceId.delete(instanceId);
		return;
	}
	pendingPrimaryPathFramesByInstanceId.clear();
}

function bufferPrimaryPathFrame(action: Extract<WsAction, { kind: "apply_primary_path_frame" }>) {
	const queuedFrames = pendingPrimaryPathFramesByInstanceId.get(action.instanceId) ?? [];
	if (action.frame.type === WS_PRIMARY_PATH_TYPES.SUMMARY_UPDATED) {
		// Summaries replace earlier summaries, so buffering a slow page request stays bounded.
		const id = action.frame.payload.turnRecordId;
		const prior = queuedFrames.findIndex(
			(frame) =>
				frame.type === WS_PRIMARY_PATH_TYPES.SUMMARY_UPDATED && frame.payload.turnRecordId === id,
		);
		if (prior >= 0) queuedFrames.splice(prior, 1);
	}
	queuedFrames.push(action.frame);
	pendingPrimaryPathFramesByInstanceId.set(action.instanceId, queuedFrames);
}

function takePendingPrimaryPathFrames(instanceId: string) {
	const queuedFrames = pendingPrimaryPathFramesByInstanceId.get(instanceId) ?? [];
	pendingPrimaryPathFramesByInstanceId.delete(instanceId);
	return queuedFrames;
}

export function setCurrentDetailInstanceId(instanceId: string | null) {
	if (detailInstanceId === instanceId) {
		return;
	}
	if (detailInstanceId) {
		clearPendingPrimaryPathFrames(detailInstanceId);
	}
	detailInstanceId = instanceId;
	if (!instanceId) {
		detailReload.clear();
	}
}

export async function loadProcessSidebarSummary() {
	const gen = sidebarSummaryGuard.next();
	sidebarSummary.update((state) => ({ ...state, loading: true, error: null }));
	try {
		const { types } = await fetchProcessSidebar();
		if (sidebarSummaryGuard.isStale(gen)) return;
		types.sort(
			(a, b) =>
				a.displayName.localeCompare(b.displayName) || a.processId.localeCompare(b.processId),
		);
		sidebarSummary.set({ types, loading: false, error: null });
	} catch (error) {
		if (sidebarSummaryGuard.isStale(gen)) return;
		sidebarSummary.update((state) => ({
			...state,
			loading: false,
			error: error instanceof Error ? error.message : "Couldn't load process types",
		}));
	}
}

export function setProcessSidebarQuery(query: ProcessSidebarQuery | null) {
	activeSidebarQuery = query;
	failedSidebarRequest = null;
	refreshSidebarAfterPage = false;
	sidebarPageGuard.invalidate();
	sidebarInstances.set(query ? { ...emptySidebarPage, loading: true } : emptySidebarPage);
	if (query) void loadSidebarPage(0);
}

const sidebarInstanceKey = (item: ProcessSidebarInstance) => `${item.kind}:${item.id}`;

async function loadSidebarPage(offset: number, windowEnd = 0): Promise<boolean> {
	const query = activeSidebarQuery;
	if (!query) return false;
	const gen = sidebarPageGuard.next();
	sidebarInstances.update((state) => ({ ...state, loading: true }));
	try {
		let nextOffset: number | null = offset;
		const incoming: ProcessSidebarInstance[] = [];
		do {
			const page = await fetchProcessSidebarInstances(query, nextOffset);
			if (sidebarPageGuard.isStale(gen)) return false;
			incoming.push(...page.items);
			nextOffset = page.nextOffset;
		} while (nextOffset !== null && nextOffset < windowEnd);
		failedSidebarRequest = null;
		sidebarInstances.update((state) => ({
			items: mergeUniqueBy(offset > 0 ? state.items : [], incoming, sidebarInstanceKey),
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
		if (sidebarPageGuard.isStale(gen)) return false;
		failedSidebarRequest = { offset, windowEnd };
		sidebarInstances.update((state) => ({
			...state,
			loading: false,
			error: error instanceof Error ? error.message : "Couldn't load process instances",
		}));
		return false;
	}
}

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
	if (state.loading) {
		refreshSidebarAfterPage = true;
		return;
	}
	return loadSidebarPage(0, state.nextOffset ?? state.items.length);
}

export async function refreshProcessSidebar() {
	sidebarReload.clear();
	await Promise.all([loadProcessSidebarSummary(), refreshSidebarInstances()]);
}

export async function loadProcessBrowse(
	request: ProcessBrowseRequest = {},
	options: { append?: boolean } = {},
) {
	if (options.append) {
		// During search debounce, the displayed page still belongs to the old request.
		const { loading, error, pagination } = get(browseState);
		if (request !== activeBrowseRequest || loading || error || !pagination?.hasMore) return;
		request = { ...request, offset: get(browseItems).length };
	} else {
		browseReload.clear();
		activeBrowseRequest = request;
	}
	const gen = browseGuard.next();
	browseState.update((state) => ({ ...state, loading: true, error: null }));
	try {
		const result = await fetchProcessBrowse(request);
		if (browseGuard.isStale(gen)) return;
		if (options.append) {
			browseItems.update((items) =>
				mergeUniqueBy(items, result.items, (entry) =>
					entry.kind === "process" ? `process:${entry.item.instanceId}` : `future:${entry.item.id}`,
				),
			);
		} else {
			browseItems.set(result.items);
		}
		browseState.set({
			loading: false,
			error: null,
			pagination: result.pagination,
			facets: result.facets,
		});
	} catch (err) {
		if (browseGuard.isStale(gen)) return;
		browseState.update((state) => ({
			...state,
			loading: false,
			error: err instanceof Error ? err.message : "Couldn't browse processes",
		}));
	}
}

/** Dashboard previews follow the same batched updates as the process browser. @internal */
export function onProcessBrowseRefresh(listener: () => void) {
	browseRefreshListeners.add(listener);
	return () => {
		browseRefreshListeners.delete(listener);
	};
}

function scheduleActiveProcessBrowseReload(delayMs = PROCESS_BROWSE_WS_REFRESH_DELAY_MS) {
	if (browseRefreshListeners.size === 0 && (!browseActive || !activeBrowseRequest)) return;
	browseReload.schedule(() => {
		for (const listener of browseRefreshListeners) listener();
		if (browseActive && activeBrowseRequest) void loadProcessBrowse(activeBrowseRequest);
	}, delayMs);
}

export async function loadProcessDetail(instanceId: string) {
	detailReload.clear();
	const gen = detailGuard.next();
	setCurrentDetailInstanceId(instanceId);
	detailState.update((state) => ({ ...state, loading: true, error: null }));
	try {
		const result = await fetchProcessDetail(instanceId);
		if (detailGuard.isStale(gen)) return;
		const loadedAtMs = Date.now();
		const previous = get(detailState).data;
		const retained =
			previous?.process.id === instanceId &&
			previous.timeline.history &&
			previous.timeline.turns.some((turn) => turn.id === result.timeline.turns[0]?.id)
				? mergeProcessHistory(result, previous)
				: result;
		const replayedPrimaryPath = replayPrimaryPathFramesAfterSnapshot(
			result.primaryPath,
			takePendingPrimaryPathFrames(instanceId),
		);
		detailState.set({
			data: {
				...retained,
				primaryPath: replayedPrimaryPath,
			},
			loading: false,
			error: null,
			loadedAtMs,
		});
	} catch (err) {
		if (detailGuard.isStale(gen)) return;
		detailState.update((state) => ({
			...state,
			error: err instanceof Error ? err.message : "Couldn't load this process",
			loading: false,
		}));
	}
}

function scheduleLoadProcessDetail(instanceId: string, delayMs = 120) {
	if (detailInstanceId === instanceId)
		detailReload.schedule(() => void loadProcessDetail(instanceId), delayMs);
}

export function clearDetail() {
	historyGuard.invalidate();
	historyState.set({ loading: false, error: null });
	setCurrentDetailInstanceId(null);
	clearPendingPrimaryPathFrames();
	detailReload.clear();
	detailState.set({
		data: null,
		loading: false,
		error: null,
		loadedAtMs: 0,
	});
	detailGuard.invalidate();
}

const reasoningFrameListeners = new Set<(frame: WsFrame) => void>();
export function subscribeReasoningFrames(listener: (frame: WsFrame) => void) {
	reasoningFrameListeners.add(listener);
	return () => {
		reasoningFrameListeners.delete(listener);
	};
}

function executePrimaryPathFrame(action: WsAction & { kind: "apply_primary_path_frame" }) {
	const current = get(detailState);
	if (isFullPrimaryPathDetailFrame(action.frame)) return;
	if (detailInstanceId === action.instanceId && current.loading) bufferPrimaryPathFrame(action);
	if (current.data?.process.id !== action.instanceId) {
		return;
	}
	detailState.set({
		...current,
		data: {
			...current.data,
			primaryPath: applyPrimaryPathFrame(current.data.primaryPath, action.frame),
		},
	});
}

export function handleWsEvent(frame: WsFrame) {
	for (const listener of reasoningFrameListeners) listener(frame);
	const actions = classifyWsEvent(frame, detailInstanceId);

	for (const action of actions) {
		switch (action.kind) {
			case "reload_list":
				sidebarReload.schedule(
					() => void refreshProcessSidebar(),
					PROCESS_BROWSE_WS_REFRESH_DELAY_MS,
				);
				break;
			case "refresh_active_browse":
				scheduleActiveProcessBrowseReload();
				break;
			case "reload_detail":
				scheduleLoadProcessDetail(action.instanceId);
				break;
			case "remove_deleted_detail":
				if (detailInstanceId === action.instanceId) {
					clearPendingPrimaryPathFrames(action.instanceId);
					clearDetail();
					void import("./router.svelte.js").then(({ buildProcessesPath, navigate }) => {
						navigate(buildProcessesPath(), { replace: true });
					});
				}
				break;
			case "apply_primary_path_frame":
				executePrimaryPathFrame(action);
				break;
			case "ignored":
				break;
		}
	}
}
