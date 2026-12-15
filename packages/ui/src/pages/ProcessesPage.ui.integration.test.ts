// @vitest-environment jsdom

import { tick as flush } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	EMPTY_PROCESS_BROWSER_STATUS_COUNTS as EMPTY_COUNTS,
	readProcessBrowserView,
	writeProcessBrowserView,
} from "../lib/process-browser.js";
import { mountTest, unmountTests } from "../test-support/mount.js";
import ProcessesPage from "./ProcessesPage.svelte";

const mocks = await vi.hoisted(async () => {
	const { writable } = await import("svelte/store");
	return {
		browseItemsStore: writable([] as unknown[]),
		browseStateStore: writable({
			loading: false,
			error: null as string | null,
			pagination: null as null | Record<string, unknown>,
			facets: null as null | Record<string, unknown>,
		}),
		loadProcessBrowse: vi.fn().mockResolvedValue(undefined),
		followLink: vi.fn((event: MouseEvent) => event.preventDefault()),
	};
});

vi.mock("../lib/processes.svelte", () => ({
	browseItems: mocks.browseItemsStore,
	browseState: mocks.browseStateStore,
	loadProcessBrowse: mocks.loadProcessBrowse,
}));

vi.mock("../lib/router.svelte", () => ({
	buildFutureLaunchPath: vi.fn((id: string) => `/future-launches/${id}`),
	buildProcessPath: vi.fn((id: string) => `/processes/${id}`),
	followLink: mocks.followLink,
}));

function makeRow(overrides: Record<string, unknown> = {}) {
	return {
		instanceId: "agt_1",
		processId: "review_process",
		title: "Review navigation",
		subtitle: "review_process · 0 components",
		selectedTurnId: "review",
		lifecycleStatus: "active",
		statusCategory: "active",
		projectCount: 0,
		externalId: null,
		externalLinkCount: 0,
		processDisplayName: "Review",
		processTitle: "Review navigation",
		createdAt: "2026-01-01T10:00:00Z",
		updatedAt: "2026-01-01T11:00:00Z",
		closedAt: null,
		initialPromptPreview: "Review the navigation",
		...overrides,
	};
}

function makeFuture(overrides: Record<string, unknown> = {}) {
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
		initialPromptPreview: "review the archive navigation",
		...overrides,
	};
}

function setBrowseState(overrides: Record<string, unknown> = {}) {
	mocks.browseStateStore.set({
		loading: false,
		error: null,
		pagination: {
			limit: 100,
			offset: 0,
			total: 0,
			processTotal: 0,
			futureExecutionTotal: 0,
			hasMore: false,
		},
		facets: { statusCounts: EMPTY_COUNTS, processTypes: [] },
		...overrides,
	});
}

function resetMocks() {
	mocks.browseItemsStore.set([]);
	setBrowseState();
	vi.clearAllMocks();
	mocks.loadProcessBrowse.mockResolvedValue(undefined);
}

function mountSubject() {
	return mountTest(ProcessesPage, {}).target;
}

function itemIds(target: HTMLElement): string[] {
	return [...target.querySelectorAll<HTMLElement>("[data-process-browser-row]")].map(
		(row) => row.dataset.itemId ?? "",
	);
}

function setSearch(target: HTMLElement, value: string) {
	const input = target.querySelector<HTMLInputElement>('input[type="search"]');
	if (!input) throw new Error("Search input was not rendered");
	input.value = value;
	input.dispatchEvent(new Event("input", { bubbles: true }));
}

function click(element: Element | null) {
	element?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
}

beforeEach(() => {
	window.localStorage.clear();
});

afterEach(async () => {
	await unmountTests();
	resetMocks();
});

describe("ProcessesPage", () => {
	it("requests server-side search and renders the returned page without filtering it again", async () => {
		mocks.browseItemsStore.set([
			{ kind: "process", item: makeRow({ instanceId: "agt_title", title: "Archive navigation" }) },
			{ kind: "process", item: makeRow({ instanceId: "agt_prompt", title: "Unrelated" }) },
			{ kind: "future", item: makeFuture() },
		]);
		setBrowseState({
			pagination: {
				limit: 100,
				offset: 0,
				total: 3,
				processTotal: 2,
				futureExecutionTotal: 1,
				hasMore: false,
			},
		});
		const target = mountSubject();
		await flush();

		setSearch(target, "archive");
		await vi.waitFor(() =>
			expect(mocks.loadProcessBrowse).toHaveBeenLastCalledWith({
				limit: 100,
				query: "archive",
				status: "all",
				processType: "",
				sortKey: "timeline",
				sortDirection: "desc",
			}),
		);
		expect(itemIds(target)).toEqual(["agt_title", "agt_prompt", "fut_1"]);

		click(target.querySelector('[data-item-id="agt_title"] a'));
		expect(mocks.followLink).toHaveBeenCalledWith(expect.any(MouseEvent), "/processes/agt_title");
	});

	it("refreshes results on each filter or sort change after the initial load", async () => {
		setBrowseState({
			facets: {
				statusCounts: { ...EMPTY_COUNTS, all: 4, needs_attention: 1 },
				processTypes: [{ value: "ticket_issue_process", label: "Ticket issue", count: 1 }],
			},
		});
		const target = mountSubject();
		await vi.waitFor(() =>
			expect(mocks.loadProcessBrowse).toHaveBeenLastCalledWith(
				expect.objectContaining({ status: "all", processType: "", sortKey: "timeline" }),
			),
		);

		click(target.querySelector('[data-filter-status="needs_attention"]'));
		await vi.waitFor(() =>
			expect(mocks.loadProcessBrowse).toHaveBeenLastCalledWith(
				expect.objectContaining({ status: "needs_attention", processType: "" }),
			),
		);
		const select = target.querySelector<HTMLSelectElement>('[data-filter="process-type"]');
		if (!select) throw new Error("Process type filter missing");
		select.value = "ticket_issue_process";
		select.dispatchEvent(new Event("change", { bubbles: true }));
		await flush();
		await vi.waitFor(() =>
			expect(mocks.loadProcessBrowse).toHaveBeenLastCalledWith({
				limit: 100,
				query: "",
				status: "needs_attention",
				processType: "ticket_issue_process",
				sortKey: "timeline",
				sortDirection: "desc",
			}),
		);
		expect(readProcessBrowserView(window.localStorage)).toEqual({
			status: "needs_attention",
			processType: "ticket_issue_process",
			sort: { key: "timeline", direction: "desc" },
		});

		click(target.querySelector('[data-sort-key="title"]'));
		await vi.waitFor(() =>
			expect(mocks.loadProcessBrowse).toHaveBeenLastCalledWith(
				expect.objectContaining({
					sortKey: "title",
					sortDirection: "asc",
					processType: "ticket_issue_process",
					status: "needs_attention",
				}),
			),
		);
		click(target.querySelector(".reset-view-button"));
		await vi.waitFor(() =>
			expect(mocks.loadProcessBrowse).toHaveBeenLastCalledWith(
				expect.objectContaining({ status: "all", processType: "", sortKey: "title" }),
			),
		);
	});

	it("distinguishes blocked launches and errors from waiting decisions", async () => {
		mocks.browseItemsStore.set([
			{ kind: "future", item: makeFuture({ status: "blocked" }) },
			{ kind: "process", item: makeRow({ lifecycleStatus: "error", title: "Check failed" }) },
			{ kind: "process", item: makeRow({ instanceId: "agt_2", lifecycleStatus: "waiting" }) },
		]);
		const target = mountSubject();
		await flush();

		const [blocked, failed, waiting] = target.querySelectorAll("[data-process-browser-row]");
		expect(blocked.textContent).toContain("Blocked");
		expect(blocked.textContent).not.toContain("Runs ");
		expect(failed.textContent).toContain("Error");
		expect(waiting.textContent).toContain("Waiting");
		expect(failed.querySelector(".status-mark")?.textContent?.trim()).not.toBe(
			waiting.querySelector(".status-mark")?.textContent?.trim(),
		);
	});

	it("restores the operator's last archive view and exposes unavailable process types", async () => {
		writeProcessBrowserView(window.localStorage, {
			status: "completed",
			processType: "removed_process",
			sort: { key: "title", direction: "asc" },
		});
		setBrowseState({
			facets: {
				statusCounts: { ...EMPTY_COUNTS, all: 4, completed: 3 },
				processTypes: [],
			},
		});

		const target = mountSubject();
		await flush();
		await vi.waitFor(() =>
			expect(mocks.loadProcessBrowse).toHaveBeenLastCalledWith({
				limit: 100,
				query: "",
				status: "completed",
				processType: "removed_process",
				sortKey: "title",
				sortDirection: "asc",
			}),
		);
		expect(
			target.querySelector('[data-filter-status="completed"]')?.getAttribute("aria-pressed"),
		).toBe("true");
		const selectedType = target.querySelector<HTMLSelectElement>('[data-filter="process-type"]');
		expect(selectedType?.value).toBe("removed_process");
		expect(selectedType?.selectedOptions[0]?.textContent).toContain("unavailable");
	});

	it("renders server facets and the active-filter empty state", async () => {
		setBrowseState({
			facets: {
				statusCounts: { ...EMPTY_COUNTS, all: 3, running: 2, scheduled: 1 },
				processTypes: [],
			},
		});
		const target = mountSubject();
		await flush();
		expect(target.querySelector('[data-filter-status="running"] .chip-count')?.textContent).toBe(
			"2",
		);

		setSearch(target, "missing");
		await flush();
		expect(target.querySelector('[data-state="processes-no-results"]')).toBeTruthy();
	});

	it("shows a scheduled-action target only as the process row returned by the server", async () => {
		mocks.browseItemsStore.set([{ kind: "process", item: makeRow({ instanceId: "agt_1" }) }]);
		setBrowseState({
			pagination: {
				limit: 100,
				offset: 0,
				total: 1,
				processTotal: 1,
				futureExecutionTotal: 0,
				hasMore: false,
			},
		});
		const target = mountSubject();
		await flush();

		expect(itemIds(target)).toEqual(["agt_1"]);
		expect(target.querySelector('[data-item-kind="future"]')).toBeNull();
	});
});
