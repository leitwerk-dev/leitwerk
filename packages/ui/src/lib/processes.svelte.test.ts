import type {
	FutureLaunchOverviewItem,
	ProcessBrowseResponseBody,
	ProcessOverviewItem,
} from "@leitwerk-dev/protocol/http-contracts";
import { get } from "svelte/store";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { durableFrame, processCreatedFrame } from "../test-support/process-events.js";
import { EMPTY_PROCESS_BROWSER_STATUS_COUNTS as EMPTY_STATUS_COUNTS } from "./process-browser.js";
import {
	browseItems,
	browseState,
	handleWsEvent,
	loadProcessBrowse,
	setProcessBrowseActive,
} from "./processes.svelte.js";
import type { UiRuntimeTransportConfig } from "./runtime-config.js";

const CONFIG_KEY = Symbol.for("leitwerk.uiRuntimeTransportConfig");
const BROWSE_REFRESH_DELAY_MS = 100;

type GlobalWithConfig = typeof globalThis & {
	[CONFIG_KEY]?: UiRuntimeTransportConfig;
};

let browseResponses: ProcessBrowseResponseBody[] = [];
let fetchMock: ReturnType<typeof vi.fn>;

function makeOverview(overrides: Partial<ProcessOverviewItem> = {}): ProcessOverviewItem {
	return {
		instanceId: "agt_1",
		processId: "review_process",
		processDisplayName: "Review",
		processTitle: "Review API",
		title: "Review API",
		subtitle: "review_process · 0 components",
		initialPromptPreview: "Review the API",
		selectedTurnId: "review",
		lifecycleStatus: "active",
		statusCategory: "active",
		projectCount: 0,
		externalId: null,
		externalLinkCount: 0,
		createdAt: "2026-01-01T10:00:00Z",
		updatedAt: "2026-01-01T11:00:00Z",
		closedAt: null,
		...overrides,
	};
}

function makeFuture(): FutureLaunchOverviewItem {
	return {
		id: "fut_1",
		kind: "launch",
		scheduleKind: "once",
		processId: "review_process",
		instanceId: null,
		nextRunAt: "2026-01-02T10:00:00Z",
		cronExpression: null,
		title: "Scheduled review",
		launcherId: "review-ui",
		launcherLabel: "Review",
		initialPromptPreview: "Review the API",
	};
}

function processEntry(item = makeOverview()) {
	return { kind: "process" as const, item, timelineAt: item.updatedAt };
}

function makeBrowseResponse(
	overrides: Partial<ProcessBrowseResponseBody> = {},
): ProcessBrowseResponseBody {
	return {
		items: [],
		pagination: {
			limit: 100,
			offset: 0,
			total: 0,
			processTotal: 0,
			futureExecutionTotal: 0,
			hasMore: false,
		},
		facets: {
			statusCounts: EMPTY_STATUS_COUNTS,
			processTypes: [],
		},
		...overrides,
	};
}

function browseFetches(): string[] {
	return fetchMock.mock.calls
		.map(([input]) => String(input))
		.filter((url) => url.startsWith("/api/processes/browse"));
}

beforeEach(() => {
	vi.useFakeTimers();
	browseResponses = [];
	fetchMock = vi.fn(async (input: RequestInfo | URL) => {
		const url = String(input);
		if (url.startsWith("/api/processes/browse")) {
			const next = browseResponses.shift();
			if (!next) throw new Error("Missing queued browse response");
			return Response.json(next);
		}
		if (url === "/api/processes/sidebar") {
			return Response.json({ types: [] });
		}
		throw new Error(`Unexpected request: ${url}`);
	});
	(globalThis as GlobalWithConfig)[CONFIG_KEY] = { fetchImpl: fetchMock as typeof fetch };
	setProcessBrowseActive(true);
});

afterEach(() => {
	setProcessBrowseActive(false);
	delete (globalThis as GlobalWithConfig)[CONFIG_KEY];
	vi.useRealTimers();
});

describe("active process browse WebSocket refreshes", () => {
	it("refreshes the entire loaded range and advances by the number returned before deduplication", async () => {
		const page = (offset: number, ids: string[], hasMore = true) =>
			makeBrowseResponse({
				items: ids.map((instanceId) => processEntry(makeOverview({ instanceId }))),
				pagination: {
					limit: 2,
					offset,
					total: 5,
					processTotal: 5,
					futureExecutionTotal: 0,
					hasMore,
				},
			});
		const query = { limit: 2 };
		browseResponses.push(page(0, ["a", "b"]), page(2, ["b", "c"]));
		await loadProcessBrowse(query);
		await loadProcessBrowse(query, { append: true });
		expect(get(browseItems)).toHaveLength(3);
		browseResponses.push(page(0, ["d", "a"]), page(2, ["b", "c"]), page(4, ["e"], false));
		handleWsEvent(processCreatedFrame());
		await vi.advanceTimersByTimeAsync(BROWSE_REFRESH_DELAY_MS);
		expect(get(browseItems).map((row) => row.kind === "process" && row.item.instanceId)).toEqual([
			"d",
			"a",
			"b",
			"c",
		]);
		await loadProcessBrowse(query, { append: true });
		expect(browseFetches().at(-1)).toContain("offset=4");
		expect(get(browseItems)).toHaveLength(5);
		expect(get(browseState).pagination?.hasMore).toBe(false);
	});

	it("does not append to a previous filter during or after a failed replacement", async () => {
		const previous = makeBrowseResponse({ items: [processEntry()] });
		previous.pagination.hasMore = true;
		browseResponses.push(previous);
		const all = { status: "all" };
		await loadProcessBrowse(all);

		const next = { status: "running" };
		// A new search can still be waiting for its debounce timer.
		await loadProcessBrowse(next, { append: true });
		fetchMock.mockRejectedValueOnce(new Error("Filter unavailable"));
		const loading = loadProcessBrowse(next);
		const append = () => loadProcessBrowse(next, { append: true });
		await append();
		await loading;
		await append();
		expect(browseFetches()).toHaveLength(2);
		expect(get(browseState).error).toContain("Filter unavailable");
		expect(get(browseItems)).toEqual(previous.items);

		const second = processEntry(makeOverview({ instanceId: "agt_2" }));
		browseResponses.push(previous, makeBrowseResponse({ items: [second] }));
		await loadProcessBrowse(all);
		await loadProcessBrowse(all, { append: true });
		expect(browseFetches().at(-1)).toContain("offset=1");
		expect(get(browseItems)).toEqual([...previous.items, second]);
	});

	it("refreshes rows, pagination, and facets for process.created", async () => {
		const created = makeOverview({ instanceId: "agt_created", title: "Created review" });
		browseResponses.push(
			makeBrowseResponse(),
			makeBrowseResponse({
				items: [processEntry(created)],
				pagination: {
					limit: 100,
					offset: 0,
					total: 1,
					processTotal: 1,
					futureExecutionTotal: 0,
					hasMore: false,
				},
				facets: {
					statusCounts: { ...EMPTY_STATUS_COUNTS, all: 1, running: 1 },
					processTypes: [{ value: "review_process", label: "Review", count: 1 }],
				},
			}),
		);
		const request = { limit: 100, query: "review", status: "running", processType: "" };
		await loadProcessBrowse(request);

		handleWsEvent(processCreatedFrame());
		await vi.advanceTimersByTimeAsync(BROWSE_REFRESH_DELAY_MS);

		expect(browseFetches()).toEqual([
			"/api/processes/browse?limit=100&query=review&status=running",
			"/api/processes/browse?limit=100&query=review&status=running",
		]);
		expect(
			get(browseItems).map((entry) =>
				entry.kind === "process" ? entry.item.instanceId : entry.item.id,
			),
		).toEqual(["agt_created"]);
		expect(get(browseState).pagination?.processTotal).toBe(1);
		expect(get(browseState).facets?.statusCounts.running).toBe(1);
	});

	it("removes a row and recomputes facets when process.updated changes filter membership", async () => {
		browseResponses.push(
			makeBrowseResponse({
				items: [processEntry()],
				pagination: {
					limit: 100,
					offset: 0,
					total: 1,
					processTotal: 1,
					futureExecutionTotal: 0,
					hasMore: false,
				},
				facets: {
					statusCounts: { ...EMPTY_STATUS_COUNTS, all: 1, running: 1 },
					processTypes: [{ value: "review_process", label: "Review", count: 1 }],
				},
			}),
			makeBrowseResponse({
				facets: {
					statusCounts: { ...EMPTY_STATUS_COUNTS, all: 1, completed: 1 },
					processTypes: [],
				},
			}),
		);
		await loadProcessBrowse({ limit: 100, status: "running" });

		handleWsEvent(
			durableFrame({
				type: "process.updated",
				instanceId: "agt_1",
				payload: {
					process: {
						lifecycleStatus: "completed",
						closedAt: "2026-01-01T12:00:00Z",
					},
					changedFields: ["lifecycleStatus", "closedAt"],
				},
			}),
		);
		await vi.advanceTimersByTimeAsync(BROWSE_REFRESH_DELAY_MS);

		expect(get(browseItems)).toEqual([]);
		expect(get(browseState).pagination?.processTotal).toBe(0);
		expect(get(browseState).facets?.statusCounts.completed).toBe(1);
	});

	it("refreshes future rows and totals for future.updated", async () => {
		browseResponses.push(
			makeBrowseResponse({
				items: [{ kind: "future", timelineAt: "2026-01-02T10:00:00Z", item: makeFuture() }],
				pagination: {
					limit: 100,
					offset: 0,
					total: 1,
					processTotal: 0,
					futureExecutionTotal: 1,
					hasMore: false,
				},
				facets: {
					statusCounts: { ...EMPTY_STATUS_COUNTS, all: 1, scheduled: 1 },
					processTypes: [{ value: "review_process", label: "Review", count: 1 }],
				},
			}),
			makeBrowseResponse(),
		);
		await loadProcessBrowse({ limit: 100, status: "scheduled" });

		handleWsEvent(
			durableFrame({
				type: "future.updated",
				payload: {
					futureExecutionId: "fut_1",
					operation: "deleted",
					kind: "launch",
				},
			}),
		);
		await vi.advanceTimersByTimeAsync(BROWSE_REFRESH_DELAY_MS);

		expect(get(browseItems)).toEqual([]);
		expect(get(browseState).pagination?.futureExecutionTotal).toBe(0);
		expect(get(browseState).facets?.statusCounts.scheduled).toBe(0);
	});

	it("does not refresh browse data after the route becomes inactive", async () => {
		browseResponses.push(makeBrowseResponse());
		await loadProcessBrowse({ limit: 100 });
		setProcessBrowseActive(false);

		handleWsEvent(
			durableFrame({
				type: "process.updated",
				instanceId: "agt_1",
				payload: { process: { updatedAt: "2026-01-01T12:00:00Z" } },
			}),
		);
		await vi.advanceTimersByTimeAsync(BROWSE_REFRESH_DELAY_MS);

		expect(browseFetches()).toHaveLength(1);
	});
});
