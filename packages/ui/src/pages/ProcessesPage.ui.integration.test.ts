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
		wsStore: writable({ reconnectCount: 0 }),
		browseItemsStore: writable([] as unknown[]),
		browseStateStore: writable({
			request: null as null | Record<string, unknown>,
			loading: false,
			error: null as string | null,
			pagination: null as null | Record<string, unknown>,
			facets: null as null | Record<string, unknown>,
		}),
		loadProcessBrowse: vi.fn().mockResolvedValue(undefined),
		cancelProcessBrowse: vi.fn(),
	};
});

vi.mock("../lib/ws.svelte", () => ({ wsStore: mocks.wsStore }));

vi.mock("../lib/processes.svelte", () => ({
	browseItems: mocks.browseItemsStore,
	browseState: mocks.browseStateStore,
	loadProcessBrowse: mocks.loadProcessBrowse,
	cancelProcessBrowse: mocks.cancelProcessBrowse,
}));

function makeRow(overrides: Record<string, unknown> = {}) {
	const item = {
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
	return { kind: "process", item, timelineAt: item.updatedAt };
}

function makeFuture(overrides: Record<string, unknown> = {}) {
	const item = {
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
	return { kind: "future", item, timelineAt: item.nextRunAt };
}

function setBrowseState(overrides: Record<string, unknown> = {}) {
	mocks.browseStateStore.set({
		request: null,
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

async function backToProcesses() {
	const back = new Promise((resolve) =>
		window.addEventListener("popstate", resolve, { once: true }),
	);
	history.back();
	await back;
	return mountSubject();
}

beforeEach(() => {
	window.localStorage.clear();
	history.replaceState(null, "", "/processes");
	mocks.wsStore.set({ reconnectCount: 0 });
});

afterEach(async () => {
	await unmountTests();
	resetMocks();
});

describe("ProcessesPage", () => {
	it("requests server-side search and renders the returned page without filtering it again", async () => {
		mocks.browseItemsStore.set([
			makeRow({ instanceId: "agt_title", title: "Archive navigation" }),
			makeRow({ instanceId: "agt_prompt", title: "Unrelated" }),
			makeFuture(),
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

		const link = target.querySelector('[data-item-id="agt_title"] a');
		expect(link?.getAttribute("href")).toBe("/processes/agt_title");
		// Capture the browser's default action without asking jsdom to open a tab.
		const openTab = vi.fn((event: Event) => event.preventDefault());
		window.addEventListener(
			"click",
			(event) => {
				if (!event.defaultPrevented) openTab(event);
			},
			{ once: true },
		);
		link?.dispatchEvent(
			new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true }),
		);
		expect(openTab).toHaveBeenCalledOnce();
		expect(history.state).toBeNull();
	});

	it("disables Show more while the displayed rows belong to a previous search", async () => {
		const target = mountSubject();
		await vi.waitFor(() => expect(mocks.loadProcessBrowse).toHaveBeenCalledOnce());
		const [request] = mocks.loadProcessBrowse.mock.lastCall ?? [];
		const pagination = {
			limit: 1,
			offset: 0,
			total: 2,
			processTotal: 2,
			futureExecutionTotal: 0,
			hasMore: true,
		};
		mocks.browseItemsStore.set([makeRow()]);
		setBrowseState({ request, pagination });
		await flush();
		const more = () => target.querySelector<HTMLButtonElement>(".show-more-button");
		expect(more()?.disabled).toBe(false);

		setSearch(target, "archive");
		await flush();
		expect(more()?.disabled).toBe(true);
		await vi.waitFor(() =>
			expect(mocks.loadProcessBrowse).toHaveBeenLastCalledWith(
				expect.objectContaining({ query: "archive" }),
			),
		);
		const [next] = mocks.loadProcessBrowse.mock.lastCall ?? [];
		setBrowseState({ request: next, pagination });
		await flush();
		expect(more()?.disabled).toBe(false);
	});

	it("restores a keyboard visit on Back and keeps the selected row after revalidation", async () => {
		const target = mountSubject();
		setSearch(target, "archive");
		await vi.waitFor(() =>
			expect(mocks.loadProcessBrowse).toHaveBeenLastCalledWith(
				expect.objectContaining({ query: "archive" }),
			),
		);
		const [request] = mocks.loadProcessBrowse.mock.lastCall ?? [];
		const rows = [makeRow(), makeRow({ instanceId: "agt_2" })];
		mocks.browseItemsStore.set(rows);
		setBrowseState({ request });
		await flush();
		const table = target.querySelector<HTMLElement>("[data-section=process-browser-results]");
		const link = target.querySelector<HTMLAnchorElement>('[data-item-id="agt_2"] a');
		if (!table || !link) throw new Error("Missing process link");
		// The displayed results still belong to "archive" while a new query is pending.
		setSearch(target, "new search");
		await flush();
		table.scrollTop = 320;
		link.focus();
		click(link);
		expect(location.pathname).toBe("/processes/agt_2");
		await unmountTests();
		const returned = await backToProcesses();
		await vi.waitFor(() =>
			expect(mocks.loadProcessBrowse).toHaveBeenLastCalledWith(request, { restoreCount: 2 }),
		);
		const retained = returned.querySelector('[data-item-id="agt_2"] a');
		const restored = returned.querySelector<HTMLElement>("[data-section=process-browser-results]");
		expect(returned.querySelector<HTMLInputElement>("input")?.value).toBe("archive");
		expect(document.activeElement).toBe(retained);
		expect(restored?.scrollTop).toBe(320);
		mocks.browseItemsStore.set([rows[1], rows[0]]);
		setBrowseState({ request: { ...request } });
		await flush();
		await flush();
		expect(itemIds(returned)).toEqual(["agt_2", "agt_1"]);
		expect(document.activeElement).toBe(retained);
		expect(restored?.scrollTop).toBe(320);
		setSearch(returned, "new search");
		await flush();
		expect(history.state?.processBrowser).toBeUndefined();
	});

	it.each([
		"shorter",
		"different",
	])("waits for the saved row on Back when another visit cached a %s list", async (cache) => {
		const target = mountSubject();
		await vi.waitFor(() => expect(mocks.loadProcessBrowse).toHaveBeenCalledOnce());
		const [request] = mocks.loadProcessBrowse.mock.lastCall ?? [];
		const rows = [makeRow(), makeRow({ instanceId: "agt_2" })];
		mocks.browseItemsStore.set(rows);
		setBrowseState({ request });
		await flush();
		click(target.querySelector('[data-item-id="agt_2"] a'));
		await unmountTests();
		mocks.browseItemsStore.set(
			cache === "shorter" ? rows.slice(0, 1) : [rows[0], makeRow({ instanceId: "agt_3" })],
		);
		setBrowseState({ request: { ...request } });
		const returned = await backToProcesses();
		await vi.waitFor(() =>
			expect(mocks.loadProcessBrowse).toHaveBeenLastCalledWith(request, { restoreCount: 2 }),
		);
		expect(document.activeElement).toBe(document.body);
		mocks.browseItemsStore.set(rows);
		setBrowseState({ request: { ...request } });
		await flush();
		await flush();
		expect(document.activeElement).toBe(returned.querySelector('[data-item-id="agt_2"] a'));
	});

	it("anchors a live reorder to visible content after scrolling away from keyboard focus", async () => {
		const rows = ["a", "b", "c", "d"].map((instanceId) => makeRow({ instanceId }));
		mocks.browseItemsStore.set(rows);
		const target = mountSubject();
		await flush();
		const table = target.querySelector<HTMLElement>("[data-section=process-browser-results]");
		const link = target.querySelector<HTMLAnchorElement>('[data-item-id="a"] a');
		const visible = target.querySelector('[data-item-id="b"]');
		if (!table || !link || !visible) throw new Error("Missing browser rows");
		Object.defineProperties(table, {
			clientHeight: { value: 100 },
			scrollHeight: { value: 400 },
		});
		table.getBoundingClientRect = () => new DOMRect(0, 0, 200, 100);
		for (const row of table.children) {
			row.getBoundingClientRect = () =>
				new DOMRect(0, Array.from(table.children).indexOf(row) * 100 - table.scrollTop, 200, 100);
		}
		link.focus();
		table.scrollTop = 150;
		const elementFromPoint = document.elementFromPoint;
		try {
			document.elementFromPoint = () => visible;
			mocks.browseItemsStore.set([...rows.slice(1), rows[0]]);
			await flush();
			await flush();
			expect(visible.getBoundingClientRect().top).toBe(-50);
			expect(document.activeElement).toBe(link);
		} finally {
			document.elementFromPoint = elementFromPoint;
		}
	});

	it("keeps the mobile reading position when the focused row is hidden by the sticky header", async () => {
		const rows = Array.from({ length: 12 }, (_, instanceId) =>
			makeRow({ instanceId: String(instanceId) }),
		);
		mocks.browseItemsStore.set(rows);
		const target = mountSubject();
		await flush();
		const table = target.querySelector<HTMLElement>("[data-section=process-browser-results]");
		const link = target.querySelector<HTMLAnchorElement>('[data-item-id="0"] a');
		const visible = target.querySelector('[data-item-id="4"]');
		if (!table || !link || !visible) throw new Error("Missing browser rows");
		const bar = document.createElement("header");
		bar.className = "mobile-shell-bar";
		bar.getBoundingClientRect = () => new DOMRect(0, 0, 400, 56);
		document.body.prepend(bar);
		const scroller = document.documentElement;
		const original = Object.getOwnPropertyDescriptor(document, "scrollingElement");
		const elementFromPoint = document.elementFromPoint;
		try {
			Object.defineProperty(document, "scrollingElement", { value: scroller, configurable: true });
			table.getBoundingClientRect = () => new DOMRect(0, 100 - scroller.scrollTop, 400, 1200);
			for (const row of table.children) {
				row.getBoundingClientRect = () =>
					new DOMRect(
						0,
						100 + Array.from(table.children).indexOf(row) * 100 - scroller.scrollTop,
						400,
						100,
					);
			}
			document.elementFromPoint = (_, y) =>
				y < bar.getBoundingClientRect().bottom
					? bar
					: (Array.from(table.children).find((row) => row.getBoundingClientRect().bottom > y) ??
						null);
			link.focus();
			scroller.scrollTop = 170;
			expect(link.parentElement?.getBoundingClientRect().bottom).toBe(30);
			expect(visible.getBoundingClientRect().top).toBe(330);
			mocks.browseItemsStore.set([...rows.slice(1), rows[0]]);
			await flush();
			await flush();
			expect(visible.getBoundingClientRect().top).toBe(330);
			expect(document.activeElement).toBe(link);
		} finally {
			bar.remove();
			scroller.scrollTop = 0;
			document.elementFromPoint = elementFromPoint;
			if (original) Object.defineProperty(document, "scrollingElement", original);
			else Reflect.deleteProperty(document, "scrollingElement");
		}
	});

	it("refreshes on reconnect and leaves focus in the search field if the results change", async () => {
		const target = mountSubject();
		await vi.waitFor(() => expect(mocks.loadProcessBrowse).toHaveBeenCalledOnce());
		const [request] = mocks.loadProcessBrowse.mock.lastCall ?? [];
		mocks.browseItemsStore.set([makeRow()]);
		setBrowseState({ request });
		await flush();
		target.querySelector<HTMLElement>(".row-main")?.focus();
		mocks.wsStore.set({ reconnectCount: 0 });
		await flush();
		expect(mocks.loadProcessBrowse).toHaveBeenCalledOnce();
		mocks.wsStore.set({ reconnectCount: 1 });
		await flush();
		expect(mocks.loadProcessBrowse).toHaveBeenCalledTimes(2);
		expect(mocks.loadProcessBrowse).toHaveBeenLastCalledWith(request);
		const search = target.querySelector("input");
		search?.focus();
		mocks.browseItemsStore.set([makeFuture()]);
		await flush();
		await flush();
		expect(document.activeElement).toBe(search);
	});

	it("refreshes results on each filter or sort change after the initial load", async () => {
		setBrowseState({
			facets: {
				statusCounts: { ...EMPTY_COUNTS, all: 4, needs_attention: 1 },
				processTypes: [{ value: "ticket_issue_process", label: "Ticket issue", count: 1 }],
			},
		});
		const target = mountSubject();
		const expectRequest = (fields: object) =>
			vi.waitFor(() =>
				expect(mocks.loadProcessBrowse).toHaveBeenLastCalledWith(expect.objectContaining(fields)),
			);
		await expectRequest({ status: "all", processType: "", sortKey: "timeline" });

		click(target.querySelector('[data-filter-status="needs_attention"]'));
		await expectRequest({ status: "needs_attention", processType: "" });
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
		await expectRequest({
			sortKey: "title",
			sortDirection: "asc",
			processType: "ticket_issue_process",
			status: "needs_attention",
		});
		click(target.querySelector(".reset-view-button"));
		await expectRequest({ status: "all", processType: "", sortKey: "title" });
	});

	it("distinguishes blocked launches and errors from waiting decisions", async () => {
		mocks.browseItemsStore.set([
			makeFuture({ status: "blocked" }),
			makeRow({ lifecycleStatus: "error", title: "Check failed" }),
			makeRow({ instanceId: "agt_2", lifecycleStatus: "waiting" }),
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
		mocks.browseItemsStore.set([makeRow({ instanceId: "agt_1" })]);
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
