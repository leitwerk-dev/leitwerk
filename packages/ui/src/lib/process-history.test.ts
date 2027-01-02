import { createTestQuestionRequest } from "@leitwerk-dev/test-support/fixtures";
import { get } from "svelte/store";
import { afterEach, expect, it, vi } from "vitest";
import type { ProcessDetailData } from "./api.js";
import { mergeProcessHistory, retainProcessHistory } from "./process-history.js";
import {
	clearDetail,
	detailState,
	historyState,
	loadEarlierProcessHistory,
	loadProcessDetail,
} from "./processes.svelte.js";
import type { UiRuntimeTransportConfig } from "./runtime-config.js";

const CONFIG_KEY = Symbol.for("leitwerk.uiRuntimeTransportConfig");
type GlobalWithConfig = typeof globalThis & { [CONFIG_KEY]?: UiRuntimeTransportConfig };

function snapshot(id: string, turns: string[], before: string | null): ProcessDetailData {
	return {
		process: { id, lifecycleStatus: "waiting" },
		timeline: {
			turns: turns.map((id) => ({ id, startedAt: id, status: "completed" })),
			history: { beforeTurnRecordId: before },
			inputs: [],
			tracePreviewsByTurnRecordId: {},
		},
		primaryPath: {
			instanceId: id,
			turnAnnotations: [],
			throughEventSequence: 0,
			entriesOmitted: true,
			turnState: { activeTurn: null },
		},
		leafOutcomeSnapshots: [],
		questionRequests: [],
		toolApprovalRequests: [],
		instanceTree: { nodes: [], edges: [] },
		startup: { attempts: [], workerStarts: [] },
	} as unknown as ProcessDetailData;
}

afterEach(() => {
	clearDetail();
	delete (globalThis as GlobalWithConfig)[CONFIG_KEY];
});

it("keeps live state and newer records when older history arrives", () => {
	const live = snapshot("a", ["02", "03"], "02");
	live.process.lifecycleStatus = "active";
	const older = snapshot("a", ["01", "02"], null);
	older.timeline.turns[1].status = "in_progress";
	older.timeline.turns.push({
		...older.timeline.turns[1],
		id: "current:previous_step",
	});
	const merged = mergeProcessHistory(live, older);
	expect(merged.process.lifecycleStatus).toBe("active");
	expect(merged.timeline.turns.map((t) => t.id)).toEqual(["01", "02", "03"]);
	expect(merged.timeline.turns[1].status).toBe("completed");
	expect(merged.timeline.history?.beforeTurnRecordId).toBeNull();
});

it("keeps older annotations across refresh without reverting live data or reopening a request", async () => {
	const recent = snapshot("a", ["02"], "02");
	const earlier = snapshot("a", ["01"], null);
	const annotation = (id: string, value: string) => ({
		id,
		instanceId: "a",
		annotationType: "note",
		annotationKey: null,
		createdAt: "2026-01-01T00:00:00Z",
		updatedAt: "2026-01-01T00:01:00Z",
		references: [],
		payload: { value },
	});
	earlier.primaryPath.turnAnnotations = [annotation("first", "old"), annotation("shared", "stale")];
	recent.primaryPath.turnAnnotations = [annotation("shared", "new")];
	earlier.questionRequests = [createTestQuestionRequest({ instanceId: "a", turnRecordId: "01" })];
	const refreshed = snapshot("a", ["02"], "02");
	refreshed.primaryPath.throughEventSequence = 8;
	refreshed.primaryPath.turnAnnotations = [annotation("shared", "updated")];
	const responses = [recent, earlier, refreshed];
	(globalThis as GlobalWithConfig)[CONFIG_KEY] = {
		fetchImpl: async () => Response.json(responses.shift()),
	};
	await loadProcessDetail("a");
	await loadEarlierProcessHistory();
	expect(get(detailState).data?.primaryPath.turnAnnotations).toEqual([
		annotation("first", "old"),
		annotation("shared", "new"),
	]);
	await loadProcessDetail("a");
	const merged = get(detailState).data;
	expect(merged?.primaryPath.turnAnnotations).toEqual([
		annotation("first", "old"),
		annotation("shared", "updated"),
	]);
	expect(merged?.primaryPath.throughEventSequence).toBe(8);
	expect(merged?.questionRequests).toEqual([]);
});

it("keeps a path to the completed record when an older pinned turn is no longer live", () => {
	const previous = snapshot("a", ["01", "02", "03"], null);
	previous.timeline.turns[0].status = "in_progress";
	const recent = snapshot("a", ["02", "03"], "02");
	const refreshed = retainProcessHistory(recent, previous);
	expect(refreshed.timeline.history?.beforeTurnRecordId).toBe("02");
	const next = mergeProcessHistory(refreshed, snapshot("a", ["01"], null));
	expect(next.timeline.turns.map((turn) => turn.status)).toEqual([
		"completed",
		"completed",
		"completed",
	]);
});

it("discards an old cursor when a reconnect replaces the loaded history range", async () => {
	const pending = Promise.withResolvers<Response>();
	const responses = [snapshot("a", ["03", "04"], "03"), snapshot("a", ["05", "06"], "05")];
	(globalThis as GlobalWithConfig)[CONFIG_KEY] = {
		fetchImpl: async (url) =>
			String(url).includes("beforeTurnRecordId")
				? pending.promise
				: Response.json(responses.shift()),
	};
	await loadProcessDetail("a");
	const earlier = loadEarlierProcessHistory();
	await loadProcessDetail("a");
	expect(get(historyState).loading).toBe(false);
	pending.resolve(Response.json(snapshot("a", ["01", "02"], null)));
	await earlier;
	const timeline = get(detailState).data?.timeline;
	expect(timeline?.turns.map((turn) => turn.id)).toEqual(["05", "06"]);
	expect(timeline?.history?.beforeTurnRecordId).toBe("05");
});

it("discards a delayed history response after switching processes and permits retry after failure", async () => {
	const pending = Promise.withResolvers<Response>();
	const fetch = vi.fn(async (url: string) => {
		if (url.includes("beforeTurnRecordId")) return pending.promise;
		return Response.json(snapshot(url.includes("/a/") ? "a" : "b", ["02"], "02"));
	});
	(globalThis as GlobalWithConfig)[CONFIG_KEY] = { fetchImpl: fetch as typeof globalThis.fetch };
	await loadProcessDetail("a");
	expect(get(detailState).error).toBeNull();
	const earlier = loadEarlierProcessHistory();
	expect(get(historyState).loading).toBe(true);
	clearDetail();
	await loadProcessDetail("b");
	pending.resolve(Response.json(snapshot("a", ["01"], null)));
	await earlier;
	expect(get(detailState).data?.process.id).toBe("b");
	expect(get(detailState).data?.timeline.turns.map((t) => t.id)).toEqual(["02"]);
	fetch.mockImplementationOnce(async () => {
		throw new Error("offline");
	});
	await loadEarlierProcessHistory();
	expect(get(historyState).error).toBe("offline");
	expect(get(detailState).data?.process.id).toBe("b");
	fetch.mockImplementationOnce(async () => Response.json(snapshot("b", ["01"], null)));
	await loadEarlierProcessHistory();
	expect(get(historyState).error).toBeNull();
	expect(get(detailState).data?.timeline.turns.map((t) => t.id)).toEqual(["01", "02"]);
});
