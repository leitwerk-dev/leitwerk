import {
	type PrimaryPathWsFrame,
	WS_PRIMARY_PATH_TYPES,
	type WsFrame,
} from "@leitwerk-dev/protocol";
import { get, writable } from "svelte/store";
import { fetchProcessDetail, type ProcessDetailData } from "./api";
import { applyPrimaryPathFrame, isFullPrimaryPathDetailFrame } from "./primary-path-detail.js";
import { replayPrimaryPathFramesAfterSnapshot } from "./primary-path-replay.js";
import { mergeProcessHistory, retainProcessHistory } from "./process-history.js";
import { scheduleProcessBrowseRefresh, scheduleSidebarRefresh } from "./process-lists.js";
import { classifyWsEvent, type WsAction } from "./ws-classifier.js";

export {
	browseItems,
	browseState,
	cancelProcessBrowse,
	loadMoreProcessSidebarInstances,
	loadProcessBrowse,
	loadProcessSidebarSummary,
	onProcessBrowseRefresh,
	refreshProcessSidebar,
	setProcessBrowseActive,
	setProcessSidebarQuery,
	sidebarInstances,
	sidebarSummary,
} from "./process-lists.js";

export const detailState = writable({
	data: null as ProcessDetailData | null,
	loading: false,
	error: null as string | null,
	loadedAtMs: 0,
});

let detailInstanceId: string | null = null;
let detailReload: ReturnType<typeof setTimeout> | undefined;
let refreshAfterSnapshot = false;
let retriedInitialSnapshot = false;
const pendingPrimaryPathFrames: PrimaryPathWsFrame[] = [];
let detailRequest: AbortController | null = null;
let historyRequest: AbortController | null = null;
export const historyState = writable({ loading: false, error: null as string | null });

export async function loadEarlierProcessHistory() {
	const current = get(detailState).data;
	const before = current?.timeline.history?.beforeTurnRecordId;
	if (!current || !before || get(historyState).loading) return;
	const request = new AbortController();
	historyRequest = request;
	historyState.set({ loading: true, error: null });
	try {
		const older = await fetchProcessDetail(current.process.id, before, request.signal);
		if (request.signal.aborted) return;
		detailState.update((state) =>
			state.data?.process.id === current.process.id &&
			state.data.timeline.history?.beforeTurnRecordId === before
				? { ...state, data: mergeProcessHistory(state.data, older) }
				: state,
		);
		historyState.set({ loading: false, error: null });
	} catch (error) {
		if (request.signal.aborted) return;
		historyState.set({
			loading: false,
			error: error instanceof Error ? error.message : "Couldn't load earlier steps",
		});
	} finally {
		if (historyRequest === request) historyRequest = null;
	}
}

function bufferPrimaryPathFrame(frame: PrimaryPathWsFrame) {
	if (frame.type === WS_PRIMARY_PATH_TYPES.SUMMARY_UPDATED) {
		// Summaries replace earlier summaries, so buffering a slow page request stays bounded.
		const prior = pendingPrimaryPathFrames.findIndex(
			(buffered) =>
				buffered.type === WS_PRIMARY_PATH_TYPES.SUMMARY_UPDATED &&
				buffered.payload.turnRecordId === frame.payload.turnRecordId,
		);
		const buffered = pendingPrimaryPathFrames[prior];
		if (buffered?.type === WS_PRIMARY_PATH_TYPES.SUMMARY_UPDATED) {
			if (
				buffered.payload.summary.throughEventSequence >= frame.payload.summary.throughEventSequence
			)
				return;
			pendingPrimaryPathFrames.splice(prior, 1);
		}
	}
	pendingPrimaryPathFrames.push(frame);
}

/** @internal */
export async function loadProcessDetail(instanceId: string) {
	if (detailInstanceId && detailInstanceId !== instanceId) clearDetail();
	detailInstanceId = instanceId;
	clearTimeout(detailReload);
	detailReload = undefined;
	refreshAfterSnapshot = false;
	detailRequest?.abort();
	const request = new AbortController();
	detailRequest = request;
	detailState.update((state) => ({ ...state, loading: true, error: null }));
	try {
		const result = await fetchProcessDetail(instanceId, undefined, request.signal);
		if (request.signal.aborted) return;
		const loadedAtMs = Date.now();
		const previous = get(detailState).data;
		const retained = retainProcessHistory(result, previous);
		if (
			previous?.timeline.history?.beforeTurnRecordId !==
			retained.timeline.history?.beforeTurnRecordId
		) {
			historyRequest?.abort();
			historyRequest = null;
			historyState.set({ loading: false, error: null });
		}
		const data = pendingPrimaryPathFrames.length
			? {
					...retained,
					primaryPath: replayPrimaryPathFramesAfterSnapshot(
						retained.primaryPath,
						pendingPrimaryPathFrames,
					),
				}
			: retained;
		pendingPrimaryPathFrames.length = 0;
		detailState.set({
			data,
			loading: false,
			error: null,
			loadedAtMs,
		});
	} catch (err) {
		if (request.signal.aborted) return;
		detailState.update((state) => ({
			...state,
			error: err instanceof Error ? err.message : "Couldn't load this process",
			loading: false,
		}));
	} finally {
		if (detailRequest === request) {
			detailRequest = null;
			if (refreshAfterSnapshot) void refreshProcessDetail(instanceId);
		}
	}
}

/** A mutation can finish after the operator has left this process. @internal */
export async function refreshProcessDetail(instanceId: string) {
	if (detailInstanceId === instanceId) await loadProcessDetail(instanceId);
}

function scheduleLoadProcessDetail(instanceId: string) {
	detailReload ??= setTimeout(() => {
		detailReload = undefined;
		if (!detailRequest) {
			void refreshProcessDetail(instanceId);
			return;
		}
		refreshAfterSnapshot = true;
		// Usually the pending read finishes and starts the queued refresh.
		// If there is still nothing to show after a second, replace it once.
		// Further updates must let that replacement finish.
		if (!get(detailState).data && !retriedInitialSnapshot) {
			detailReload = setTimeout(() => {
				retriedInitialSnapshot = true;
				void refreshProcessDetail(instanceId);
			}, 1_000);
		}
	}, 120);
}

export function clearDetail(instanceId?: string) {
	// A keyed route may mount its successor before the old route is destroyed.
	if (instanceId !== undefined && detailInstanceId !== instanceId) return;
	detailRequest?.abort();
	detailRequest = null;
	historyRequest?.abort();
	historyRequest = null;
	historyState.set({ loading: false, error: null });
	detailInstanceId = null;
	pendingPrimaryPathFrames.length = 0;
	clearTimeout(detailReload);
	detailReload = undefined;
	refreshAfterSnapshot = false;
	retriedInitialSnapshot = false;
	detailState.set({
		data: null,
		loading: false,
		error: null,
		loadedAtMs: 0,
	});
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
	if (detailInstanceId === action.instanceId && current.loading)
		bufferPrimaryPathFrame(action.frame);
	if (current.data?.process.id !== action.instanceId) {
		return;
	}
	const primaryPath = applyPrimaryPathFrame(current.data.primaryPath, action.frame);
	if (primaryPath === current.data.primaryPath) return;
	detailState.set({
		...current,
		data: {
			...current.data,
			primaryPath,
		},
	});
}

export function handleWsEvent(frame: WsFrame) {
	for (const listener of reasoningFrameListeners) listener(frame);
	const actions = classifyWsEvent(frame, detailInstanceId);

	for (const action of actions) {
		switch (action.kind) {
			case "reload_list":
				scheduleSidebarRefresh();
				break;
			case "refresh_active_browse":
				scheduleProcessBrowseRefresh();
				break;
			case "reload_detail":
				scheduleLoadProcessDetail(action.instanceId);
				break;
			case "remove_deleted_detail":
				if (detailInstanceId === action.instanceId) {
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
