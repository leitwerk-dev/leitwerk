import { WS_PRIMARY_PATH_TYPES, type WsFrame } from "@leitwerk-dev/protocol";
import type {
	ProcessBrowseFacets,
	ProcessBrowseItem,
	ProcessBrowsePagination,
	ProcessSidebarInstance,
	ProcessSidebarType,
} from "@leitwerk-dev/protocol/http-contracts";
import { derived, get, writable } from "svelte/store";
import {
	fetchProcessBrowse,
	fetchProcessDetail,
	fetchProcessHistory,
	fetchProcessSidebar,
	fetchProcessSidebarInstances,
	type ProcessBrowseRequest,
	type ProcessDetailData,
	type ProcessSidebarQuery,
} from "./api";
import { applyPrimaryPathFrame, isFullPrimaryPathDetailFrame } from "./primary-path-detail.js";
import { replayPrimaryPathFramesAfterSnapshot } from "./primary-path-replay.js";
import { mergeProcessHistory, sameHistoryRevision } from "./process-history.js";
import { createProcessList } from "./process-list.js";
import { createRequestGuard } from "./request-guard.js";
import { classifyWsEvent, type WsAction } from "./ws-classifier.js";

export const sidebarSummary = writable({
	types: [] as ProcessSidebarType[],
	loading: true,
	error: null as string | null,
});

export const sidebarInstances = createProcessList<ProcessSidebarQuery, ProcessSidebarInstance>(
	(query, offset) => fetchProcessSidebarInstances(query, offset),
	(item) => `${item.kind}:${item.id}`,
	{},
	"Couldn't load process instances",
);

const browser = createProcessList<
	ProcessBrowseRequest,
	ProcessBrowseItem,
	{
		pagination: ProcessBrowsePagination | null;
		facets: ProcessBrowseFacets | null;
	}
>(
	async (query, offset) => {
		const page = await fetchProcessBrowse(
			offset === (query.offset ?? 0) ? query : { ...query, offset },
		);
		return { ...page, nextOffset: page.pagination.hasMore ? offset + page.items.length : null };
	},
	(entry) =>
		entry.kind === "process" ? `process:${entry.item.instanceId}` : `future:${entry.item.id}`,
	{ pagination: null, facets: null },
	"Couldn't browse processes",
);
export const browseItems = derived(browser, (page) => page.items);
export const browseState = browser;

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
const sidebarReload = createReloadScheduler();
const browseReload = createReloadScheduler();
const browseRefreshListeners = new Set<() => void>();
let detailInstanceId: string | null = null;
const detailReload = createReloadScheduler();
const pendingPrimaryPathFramesByInstanceId = new Map<
	string,
	Array<Extract<WsAction, { kind: "apply_primary_path_frame" }>["frame"]>
>();

const sidebarSummaryGuard = createRequestGuard();
const detailGuard = createRequestGuard();
let pendingHistory: Promise<void> | null = null;
export const historyState = writable({ loading: false, error: null as string | null });

function resetHistory() {
	pendingHistory = null;
	historyState.set({ loading: false, error: null });
}

export function loadEarlierProcessHistory(): Promise<void> {
	if (pendingHistory) return pendingHistory;
	const current = get(detailState).data;
	const before = current?.timeline.history?.beforeTurnRecordId;
	if (!current || !before || current.process.id !== detailInstanceId) return Promise.resolve();
	historyState.set({ loading: true, error: null });
	// A reveal from the inspector can join a page already requested in the Chronicle.
	const request: Promise<void> = fetchProcessHistory(current.process.id, before)
		.then((older) => {
			if (pendingHistory !== request) return;
			if (!sameHistoryRevision(current, older)) {
				resetHistory();
				return loadProcessDetail(current.process.id);
			}
			detailState.update((state) =>
				state.data?.timeline.history?.beforeTurnRecordId === before
					? { ...state, data: mergeProcessHistory(state.data, older) }
					: state,
			);
			resetHistory();
		})
		.catch((error) => {
			if (pendingHistory !== request) return;
			pendingHistory = null;
			historyState.set({
				loading: false,
				error: error instanceof Error ? error.message : "Couldn't load earlier steps",
			});
		});
	pendingHistory = request;
	return request;
}

export function setProcessBrowseActive(active: boolean) {
	browseActive = active;
	if (!active) {
		browseReload.clear();
		browser.select(null);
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
		resetHistory();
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
	void sidebarInstances.select(query);
}

export const loadMoreProcessSidebarInstances = sidebarInstances.more;

export async function refreshProcessSidebar() {
	sidebarReload.clear();
	await Promise.all([loadProcessSidebarSummary(), sidebarInstances.refresh()]);
}

export async function loadProcessBrowse(
	request: ProcessBrowseRequest = {},
	options: { append?: boolean } = {},
) {
	if (options.append) {
		// During search debounce, the displayed page still belongs to the old request.
		if (request === browser.query && !get(browser).error) await browser.more();
		return;
	}
	browseReload.clear();
	if (browser.query === request) await browser.refresh();
	else await browser.select(request, request.offset, true);
}

/** Dashboard previews follow the same batched updates as the process browser. @internal */
export function onProcessBrowseRefresh(listener: () => void) {
	browseRefreshListeners.add(listener);
	return () => {
		browseRefreshListeners.delete(listener);
	};
}

function scheduleActiveProcessBrowseReload(delayMs = PROCESS_BROWSE_WS_REFRESH_DELAY_MS) {
	if (browseRefreshListeners.size === 0 && (!browseActive || !browser.query)) return;
	browseReload.schedule(() => {
		for (const listener of browseRefreshListeners) listener();
		if (browseActive) void browser.refresh();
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
		const cursor = result.timeline.history?.beforeTurnRecordId;
		const contiguous =
			previous &&
			cursor &&
			sameHistoryRevision(previous, result) &&
			(previous.timeline.history?.beforeTurnRecordId === cursor ||
				previous.timeline.turns.some((turn) => turn.id === cursor));
		if (!contiguous) resetHistory();
		const retained =
			contiguous && previous.timeline.history?.beforeTurnRecordId !== cursor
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
