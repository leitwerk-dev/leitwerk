// @vitest-environment jsdom

import { createDurableWsFrame } from "@leitwerk-dev/protocol";
import type {
	ProcessSidebarInstance,
	ProcessSidebarInstancesResponseBody,
} from "@leitwerk-dev/protocol/http-contracts";
import { get } from "svelte/store";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleWsEvent, refreshProcessSidebar, sidebarInstances } from "../lib/processes.svelte.js";
import { navigate, type Route } from "../lib/router.svelte";
import { mountTest, unmountTests } from "../test-support/mount.js";
import { flushUi as flush } from "../test-support/wait.js";
import Sidebar from "./Sidebar.svelte";

const mocks = await vi.hoisted(async () => {
	const { writable } = await import("svelte/store");
	return {
		wsStore: writable({
			status: "connected",
			serverVersion: "test-server" as string | null,
			reconnectCount: 0,
		}),
		keyboardShortcutHelpOpenStore: writable(false),
		fetchProcessSidebar: vi.fn(),
		fetchProcessSidebarInstances: vi.fn(),
		logout: vi.fn().mockResolvedValue(undefined),
		onLoggedOut: vi.fn(),
		openKeyboardShortcutHelp: vi.fn(),
	};
});

vi.mock("../lib/api.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../lib/api.js")>()),
	fetchProcessSidebar: mocks.fetchProcessSidebar,
	fetchProcessSidebarInstances: mocks.fetchProcessSidebarInstances,
	logout: mocks.logout,
}));

vi.mock("../lib/keyboard-shortcuts-help.js", () => ({
	keyboardShortcutHelpOpen: mocks.keyboardShortcutHelpOpenStore,
	openKeyboardShortcutHelp: mocks.openKeyboardShortcutHelp,
}));

vi.mock("../lib/ws.svelte", () => ({
	wsStore: mocks.wsStore,
}));

const HOME_ROUTE: Route = { page: "home", params: {} };

const processType = {
	processId: "review",
	displayName: "Review patches",
	counts: { error: 1, waiting: 1, running: 230, future: 0 },
};
const secondType = { ...processType, processId: "build", displayName: "Build" };

function row(id: string, overrides: Partial<ProcessSidebarInstance> = {}): ProcessSidebarInstance {
	return {
		id,
		targetId: id,
		kind: "process",
		title: id,
		status: "active",
		bucket: "running",
		selectedTurnId: "run_turn",
		at: "2026-01-01T13:05:00Z",
		...overrides,
	};
}

beforeEach(() => {
	navigate("/", { replace: true });
	mocks.fetchProcessSidebar.mockReset().mockResolvedValue({ types: [processType] });
	mocks.fetchProcessSidebarInstances.mockReset().mockResolvedValue({ items: [], nextOffset: null });
	mocks.wsStore.set({ status: "connected", serverVersion: "test-server", reconnectCount: 0 });
	mocks.keyboardShortcutHelpOpenStore.set(false);
	mocks.logout.mockReset().mockResolvedValue(undefined);
});

function mountSubject(
	currentRoute: Route = HOME_ROUTE,
	auth: {
		authEnabled?: boolean;
		actor?: { id: string; kind: "user"; provider: string | null; displayName?: string };
	} = {},
) {
	return mountTest(Sidebar, {
		currentRoute,
		authEnabled: auth.authEnabled ?? false,
		actor: auth.actor ?? { id: "admin", kind: "user", provider: null },
		onLoggedOut: mocks.onLoggedOut,
	});
}

function click(element: Element | null) {
	element?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
}

afterEach(async () => {
	await unmountTests();
	vi.clearAllMocks();
});

describe("Sidebar", () => {
	it("marks the dashboard active in the expanded navigation and collapsed rail", async () => {
		navigate("/processes", { replace: true });
		const { target } = mountSubject({ page: "dashboard", params: {} });
		await flush();
		expect(
			target.querySelector('[data-action="view-dashboard"]')?.getAttribute("aria-current"),
		).toBe("page");
		expect(
			target.querySelector('[data-action="create-process"]')?.getAttribute("aria-current"),
		).toBeNull();
		click(target.querySelector('[data-action="view-dashboard"]'));
		expect(window.location.pathname).toBe("/");
		click(target.querySelector('[data-action="toggle-sidebar"]'));
		await flush();
		expect(
			target.querySelector('[data-action="view-dashboard"]')?.getAttribute("aria-current"),
		).toBe("page");
		expect(target.querySelector('[data-action="view-dashboard"]')?.getAttribute("aria-label")).toBe(
			"Dashboard",
		);
	});
	it("renders aligned counts by type, sorted by name, without prefetching instances", async () => {
		mocks.fetchProcessSidebar.mockResolvedValue({ types: [processType, secondType] });
		const { target } = mountSubject();
		await flush();

		expect(target.querySelector('[data-sidebar-state="expanded"]')).toBeTruthy();
		expect(target.textContent).toContain("Leitwerk");
		expect(target.querySelector('[data-action="view-all-processes"]')?.getAttribute("href")).toBe(
			"/processes",
		);
		const section = target.querySelector('[aria-label="Processes"]');
		expect(Array.from(section?.querySelectorAll("abbr") ?? [], (el) => el.textContent)).toEqual([
			"Err",
			"Wait",
			"Run",
			"Fut",
		]);
		const buttons = section?.querySelectorAll("button");
		expect(Array.from(buttons ?? [], (el) => el.dataset.processType)).toEqual(["build", "review"]);
		expect(buttons?.[1]?.getAttribute("aria-label")).toBe(
			"Review patches: 1 errors or blocked, 1 waiting, 230 running or queued, 0 future scheduled",
		);
		expect(
			Array.from(buttons?.[1]?.querySelectorAll("[data-bucket]") ?? [], (el) => el.textContent),
		).toEqual(["1", "1", "230", "—"]);
		expect(buttons?.[1]?.querySelector("svg")).toBeNull();
		expect(mocks.fetchProcessSidebarInstances).not.toHaveBeenCalled();
	});

	it("shows the shared anonymous account with token management and no logout", async () => {
		const { target } = mountSubject(HOME_ROUTE, {
			authEnabled: false,
			actor: { id: "admin", kind: "user", provider: null },
		});
		await flush();
		expect(target.textContent).toContain("Anonymous");
		expect(target.textContent).not.toContain("admin");
		click(target.querySelector('[data-action="user-menu"]'));
		await flush();
		expect(target.querySelector('a[href="/account/api-tokens"]')).toBeTruthy();
		expect(target.textContent).not.toContain("Log out");
	});

	it("shows the authenticated user and opens help from the user popover", async () => {
		const { target } = mountSubject(HOME_ROUTE, {
			authEnabled: true,
			actor: {
				id: "identity:alice",
				kind: "user",
				provider: "identity",
				displayName: "Alice",
			},
		});
		await flush();

		const trigger = target.querySelector('[data-action="user-menu"]');
		expect(trigger?.textContent).toContain("Alice");
		click(trigger);
		await flush();

		const popover = target.querySelector('[data-section="user-menu-popover"]');
		expect(popover?.textContent).toContain("Show help");
		expect(popover?.textContent).toContain("Log out");

		click(
			Array.from(popover?.querySelectorAll("button") ?? []).find(
				(button) => button.textContent === "Show help",
			) ?? null,
		);
		await flush();

		expect(mocks.openKeyboardShortcutHelp).toHaveBeenCalledOnce();
		expect(target.querySelector('[data-section="user-menu-popover"]')).toBeNull();
	});

	it("falls back to the actor id and logs out once", async () => {
		const { target } = mountSubject(HOME_ROUTE, {
			authEnabled: true,
			actor: { id: "identity:alice", kind: "user", provider: "identity" },
		});
		await flush();

		const trigger = target.querySelector('[data-action="user-menu"]');
		expect(trigger?.textContent).toContain("identity:alice");
		click(trigger);
		await flush();
		const logoutButton = Array.from(
			target.querySelectorAll<HTMLButtonElement>('[data-section="user-menu-popover"] button'),
		).find((button) => button.textContent === "Log out");
		click(logoutButton ?? null);
		await flush();

		expect(mocks.logout).toHaveBeenCalledOnce();
		expect(mocks.onLoggedOut).toHaveBeenCalledOnce();
	});

	it("keeps the user popover open and reports a logout failure", async () => {
		mocks.logout.mockRejectedValueOnce(new Error("offline"));
		const { target } = mountSubject(HOME_ROUTE, {
			authEnabled: true,
			actor: { id: "identity:alice", kind: "user", provider: "identity" },
		});
		await flush();

		click(target.querySelector('[data-action="user-menu"]'));
		await flush();
		const logoutButton = Array.from(
			target.querySelectorAll<HTMLButtonElement>('[data-section="user-menu-popover"] button'),
		).find((button) => button.textContent === "Log out");
		click(logoutButton ?? null);
		await flush();

		expect(target.querySelector('[data-section="user-menu-popover"]')).toBeTruthy();
		expect(target.querySelector('[role="alert"]')?.textContent).toContain("Couldn't log out");
		expect(mocks.onLoggedOut).not.toHaveBeenCalled();
	});

	it("keeps only one popover open in the collapsed sidebar", async () => {
		const { target } = mountSubject(HOME_ROUTE, {
			authEnabled: true,
			actor: { id: "identity:alice", kind: "user", provider: "identity" },
		});
		await flush();

		click(target.querySelector('[data-action="toggle-sidebar"]'));
		await flush();
		click(target.querySelector('[data-action="sidebar-processes"]'));
		await flush();
		expect(target.querySelector('[data-section="processes-popover"]')).toBeTruthy();

		click(target.querySelector('[data-action="user-menu"]'));
		await flush();
		expect(target.querySelector('[data-section="processes-popover"]')).toBeNull();
		expect(target.querySelector('[data-section="user-menu-popover"]')).toBeTruthy();
	});

	it("closes the user popover on Escape and restores focus", async () => {
		const { target } = mountSubject(HOME_ROUTE, {
			authEnabled: true,
			actor: { id: "identity:alice", kind: "user", provider: "identity" },
		});
		await flush();

		const trigger = target.querySelector<HTMLButtonElement>('[data-action="user-menu"]');
		click(trigger);
		await flush();
		document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		await flush();

		expect(target.querySelector('[data-section="user-menu-popover"]')).toBeNull();
		expect(document.activeElement).toBe(trigger);
	});

	it("emphasizes attention turns, preserves routes, and closes even when selecting the current schedule", async () => {
		mocks.fetchProcessSidebarInstances.mockResolvedValue({
			items: [
				row("Error report", { status: "error", bucket: "error" }),
				row("Waiting report", { status: "waiting", bucket: "waiting" }),
				row("Running report"),
				row("delay", {
					title: "Delayed review",
					kind: "action",
					targetId: "owner",
					status: "scheduled",
					bucket: "future",
				}),
				row("fut_cron", {
					title: "Recurring review",
					kind: "cron",
					status: "scheduled",
					bucket: "future",
					selectedTurnId: null,
				}),
			],
			nextOffset: null,
		});
		navigate("/future-launches/fut_cron", { replace: true });
		const { target } = mountSubject({
			page: "future-launch-detail",
			params: { futureExecutionId: "fut_cron" },
		});
		await flush();
		const type = target.querySelector('[data-process-type="review"]');
		click(type);
		await flush();
		const panel = target.querySelector("#processes-popover");
		expect(panel?.querySelector("h2")?.textContent).toBe("Review patches");
		expect(panel?.querySelector(".turn.failed")?.parentElement?.textContent).toContain(
			"Error · Run Turn",
		);
		expect(panel?.querySelector(".turn.waiting")?.parentElement?.textContent).toContain(
			"Waiting · Run Turn",
		);
		expect(
			panel?.querySelector(".turn:not(.failed):not(.waiting)")?.parentElement?.textContent,
		).toContain("Running · Run Turn");
		const action = panel?.querySelector('[href="/processes/owner"]');
		expect(action?.textContent).toContain("Scheduled action");
		let intercepted: boolean | undefined;
		window.addEventListener(
			"click",
			(event) => {
				intercepted = event.defaultPrevented;
				event.preventDefault(); // Avoid native navigation in jsdom.
			},
			{ once: true },
		);
		action?.dispatchEvent(
			new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true }),
		);
		await flush();
		expect(intercepted).toBe(false);
		expect(window.location.pathname).toBe("/future-launches/fut_cron");
		expect(target.querySelector("#processes-popover")).toBe(panel);
		const schedule = panel?.querySelector('[href="/future-launches/fut_cron"]') ?? null;
		expect(schedule?.textContent).toContain("Recurring cron");
		expect(schedule?.getAttribute("aria-current")).toBe("page");
		click(schedule);
		await flush();
		expect(target.querySelector("#processes-popover")).toBeNull();
		click(type);
		await flush();
		expect(
			target.querySelector('#processes-popover a[aria-current="page"]')?.textContent,
		).toContain("Recurring review");
		click(target.querySelector('#processes-popover [href="/processes/owner"]'));
		expect(window.location.pathname).toBe("/processes/owner");
	});

	it("refreshes on reconnect, not on connection status or hello updates", async () => {
		const { target } = mountSubject();
		await flush();
		click(target.querySelector('[data-process-type="review"]'));
		await flush();
		mocks.wsStore.set({ status: "connecting", serverVersion: null, reconnectCount: 0 });
		await flush();
		mocks.wsStore.set({ status: "connected", serverVersion: "test-server", reconnectCount: 0 });
		await flush();
		expect(mocks.fetchProcessSidebar).toHaveBeenCalledOnce();
		expect(mocks.fetchProcessSidebarInstances).toHaveBeenCalledOnce();
		mocks.wsStore.set({ status: "connected", serverVersion: "test-server", reconnectCount: 1 });
		await flush();
		expect(mocks.fetchProcessSidebar).toHaveBeenCalledTimes(2);
		expect(mocks.fetchProcessSidebarInstances).toHaveBeenCalledTimes(2);
	});

	it("keeps the active type and focus when pages from earlier queries arrive", async () => {
		const firstPage = Promise.withResolvers<ProcessSidebarInstancesResponseBody>();
		const firstFilter = Promise.withResolvers<ProcessSidebarInstancesResponseBody>();
		const nextPage = Promise.withResolvers<ProcessSidebarInstancesResponseBody>();
		mocks.fetchProcessSidebar.mockResolvedValue({ types: [processType, secondType] });
		mocks.fetchProcessSidebarInstances
			.mockReturnValueOnce(firstPage.promise)
			.mockReturnValueOnce(firstFilter.promise)
			.mockResolvedValueOnce({
				items: [row("Wanted build", { status: "waiting", bucket: "waiting" })],
				nextOffset: 40,
			})
			.mockReturnValueOnce(nextPage.promise)
			.mockResolvedValueOnce({
				items: [row("Build first"), row("Build second")],
				nextOffset: null,
			});
		const { target } = mountSubject();
		await flush();
		click(target.querySelector('[data-process-type="review"]'));
		await flush();
		expect(target.querySelector("#processes-popover")?.textContent).toContain(
			"Loading process instances",
		);
		const search = target.querySelector<HTMLInputElement>('[aria-label="Search instances"]');
		expect(document.activeElement).toBe(search);
		if (!search) throw new Error("No search input");
		for (const text of ["w", "wan", "wanted"]) {
			search.value = text;
			search.dispatchEvent(new Event("input", { bubbles: true }));
			await flush();
		}
		expect(mocks.fetchProcessSidebarInstances).toHaveBeenCalledOnce();
		expect(mocks.fetchProcessSidebarInstances.mock.calls[0]?.[2].signal.aborted).toBe(true);
		await vi.waitFor(() => expect(mocks.fetchProcessSidebarInstances).toHaveBeenCalledTimes(2));
		expect(mocks.fetchProcessSidebarInstances.mock.calls[1]?.[0].query).toBe("wanted");
		const status = target.querySelector<HTMLSelectElement>('[aria-label="Filter by status"]');
		if (!status) throw new Error("No status filter");
		status.value = "waiting";
		status.dispatchEvent(new Event("change", { bubbles: true }));
		await flush();
		expect(mocks.fetchProcessSidebarInstances).toHaveBeenLastCalledWith(
			{ processId: "review", query: "wanted", bucket: "waiting" },
			0,
			expect.objectContaining({ signal: expect.any(AbortSignal) }),
		);
		expect(mocks.fetchProcessSidebarInstances.mock.calls[1]?.[2].signal.aborted).toBe(true);
		firstPage.resolve({ items: [row("Stale unfiltered")], nextOffset: null });
		firstFilter.resolve({ items: [row("Stale search")], nextOffset: null });
		await flush();
		expect(target.querySelector("#processes-popover")?.textContent).toContain("Wanted build");
		expect(target.querySelector("#processes-popover")?.textContent).not.toContain("Stale");
		const loadMore = target.querySelector<HTMLButtonElement>(".load-more");
		loadMore?.focus();
		click(loadMore);
		expect(mocks.fetchProcessSidebarInstances).toHaveBeenLastCalledWith(
			{ processId: "review", query: "wanted", bucket: "waiting" },
			40,
			expect.objectContaining({ signal: expect.any(AbortSignal) }),
		);
		click(target.querySelector('[data-process-type="build"]'));
		await flush();
		const panel = target.querySelector("#processes-popover");
		expect(mocks.fetchProcessSidebarInstances).toHaveBeenLastCalledWith(
			{ processId: "build", query: "", bucket: undefined },
			0,
			expect.objectContaining({ signal: expect.any(AbortSignal) }),
		);
		expect(panel?.querySelector("h2")?.textContent).toBe("Build");
		expect(panel?.textContent).toContain("Build second");
		expect(document.activeElement).toBe(panel?.querySelector('[aria-label="Search instances"]'));
		(document.activeElement as HTMLElement).blur();
		nextPage.resolve({ items: [row("Stale next page")], nextOffset: null });
		await flush();
		expect(panel?.textContent).toContain("Build second");
		expect(panel?.textContent).not.toContain("Stale");
		expect(document.activeElement).toBe(document.body);
	});

	it("discards a pending response when the popover closes", async () => {
		const firstPage = Promise.withResolvers<ProcessSidebarInstancesResponseBody>();
		mocks.fetchProcessSidebarInstances.mockReturnValueOnce(firstPage.promise);
		const { target } = mountSubject();
		await flush();
		click(target.querySelector('[data-process-type="review"]'));
		await flush();
		expect(target.querySelector("#processes-popover")?.textContent).toContain(
			"Loading process instances",
		);
		click(document.body);
		firstPage.resolve({ items: [row("Stale closed page")], nextOffset: null });
		await flush();
		expect(target.querySelector("#processes-popover")).toBeNull();
		expect(get(sidebarInstances).items).toEqual([]);
	});

	it("refreshes more than 100 loaded rows together and keeps focus on a retained row", async () => {
		const refreshedTail = Promise.withResolvers<ProcessSidebarInstancesResponseBody>();
		const items = Array.from({ length: 160 }, (_, index) => row(`review-${index}`));
		let refreshing = false;
		mocks.fetchProcessSidebarInstances.mockImplementation(
			(_query, offset: number, { limit = 40 }) => {
				if (refreshing && offset === 100) return refreshedTail.promise;
				const rows = items.slice(offset, offset + limit);
				const first = rows[0];
				if (refreshing && offset === 0 && first)
					rows[0] = { ...first, title: "Refreshed first row" };
				return Promise.resolve({ items: rows, nextOffset: offset + limit });
			},
		);
		const { target } = mountSubject();
		await flush();
		click(target.querySelector('[data-process-type="review"]'));
		await flush();
		for (let page = 0; page < 2; page++) {
			click(target.querySelector(".load-more"));
			await flush();
		}
		const panel = target.querySelector("#processes-popover");
		const selected = panel?.querySelector<HTMLElement>('[href="/processes/review-118"]');
		if (!selected) throw new Error("Missing row from the third page");
		selected.focus();
		refreshing = true;
		const refreshed = refreshProcessSidebar();
		await flush();
		expect(
			mocks.fetchProcessSidebarInstances.mock.calls
				.slice(3)
				.map(([, offset, options]) => [offset, options.limit]),
		).toEqual([
			[0, 100],
			[100, 20],
		]);
		expect(panel?.querySelectorAll(".instance-row")).toHaveLength(120);
		expect(panel?.textContent).not.toContain("Refreshed first row");
		expect(document.activeElement).toBe(selected);

		refreshedTail.resolve({ items: items.slice(100, 120), nextOffset: 120 });
		await refreshed;
		await flush();
		expect(panel?.querySelectorAll(".instance-row")).toHaveLength(120);
		expect(panel?.textContent).toContain("Refreshed first row");
		expect(document.activeElement).toBe(selected);
		expect(get(sidebarInstances).nextOffset).toBe(120);
	});

	it("preserves focus on Retry after a pagination error and moves it to the appended row on success", async () => {
		const failedPage = Promise.withResolvers<ProcessSidebarInstancesResponseBody>();
		mocks.fetchProcessSidebarInstances
			.mockResolvedValueOnce({ items: [row("First review")], nextOffset: 40 })
			.mockReturnValueOnce(failedPage.promise)
			.mockResolvedValueOnce({ items: [row("Second review")], nextOffset: null });
		const { target } = mountSubject();
		await flush();
		click(target.querySelector('[data-process-type="review"]'));
		await flush();
		const loadMore = target.querySelector<HTMLButtonElement>(".load-more");
		if (!loadMore) throw new Error("Missing pagination button");
		loadMore.focus();
		click(loadMore);
		await flush();
		failedPage.reject(new Error("Service unavailable"));
		await flush();
		expect(document.activeElement).toBe(loadMore);
		expect(loadMore.textContent).toContain("Retry");
		click(loadMore);
		await flush();
		expect(mocks.fetchProcessSidebarInstances).toHaveBeenLastCalledWith(
			{ processId: "review", query: "", bucket: undefined },
			40,
			expect.objectContaining({ signal: expect.any(AbortSignal) }),
		);
		expect(document.activeElement?.textContent).toContain("Second review");
	});

	it("refreshes earlier rows after a pagination retry when a live update arrives", async () => {
		const failedPage = Promise.withResolvers<ProcessSidebarInstancesResponseBody>();
		const firstPage = Array.from({ length: 40 }, (_, index) => row(`review-${index}`));
		const secondPage = { items: [row("Second page review")], nextOffset: null };
		mocks.fetchProcessSidebarInstances
			.mockResolvedValueOnce({ items: firstPage, nextOffset: 40 })
			.mockReturnValueOnce(failedPage.promise)
			.mockResolvedValueOnce(secondPage)
			.mockResolvedValueOnce({
				items: [row("review-0", { title: "Refreshed first review" }), ...firstPage.slice(1)],
				nextOffset: 40,
			})
			.mockResolvedValueOnce(secondPage);
		const { target } = mountSubject();
		await flush();
		click(target.querySelector('[data-process-type="review"]'));
		await flush();
		click(target.querySelector(".load-more"));
		handleWsEvent(
			createDurableWsFrame({
				type: "process.updated",
				instanceId: "review-0",
				payload: { process: { title: "Refreshed first review" } },
			}),
		);
		await vi.waitFor(() => expect(mocks.fetchProcessSidebar).toHaveBeenCalledTimes(2));

		failedPage.reject(new Error("Service unavailable"));
		await flush();
		expect(target.querySelector(".load-more")?.textContent).toContain("Retry");
		expect(mocks.fetchProcessSidebarInstances).toHaveBeenCalledTimes(2);
		click(target.querySelector(".load-more"));
		await flush();

		const panel = target.querySelector("#processes-popover");
		expect(panel?.querySelector('[href="/processes/review-0"]')?.textContent).toContain(
			"Refreshed first review",
		);
		expect(panel?.textContent).toContain("Second page review");
		expect(panel?.querySelectorAll(".instance-row")).toHaveLength(41);
	});

	it("returns focus on Escape or Back, but leaves click-away focus alone", async () => {
		const { target } = mountSubject();
		await flush();
		click(target.querySelector('[data-action="toggle-sidebar"]'));
		await flush();
		const rail = target.querySelector('[data-action="sidebar-processes"]');
		click(rail);
		await flush();
		const type = target.querySelector('#processes-popover [data-process-type="review"]');
		click(type);
		await flush();
		click(target.querySelector('[aria-label="Back to process types"]'));
		await flush();
		expect(document.activeElement).toBe(
			target.querySelector('#processes-popover [data-process-type="review"]'),
		);
		document.dispatchEvent(
			new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
		);
		await flush();
		expect(target.querySelector("#processes-popover")).toBeNull();
		expect(document.activeElement).toBe(rail);
		click(rail);
		await flush();
		const outside = document.createElement("button");
		target.append(outside);
		outside.focus();
		click(outside);
		await flush();
		expect(target.querySelector("#processes-popover")).toBeNull();
		expect(document.activeElement).toBe(outside);
	});

	it("renders retry and empty states for the active instance query", async () => {
		mocks.fetchProcessSidebarInstances.mockRejectedValueOnce(new Error("Service unavailable"));
		const { target } = mountSubject();
		await flush();
		click(target.querySelector('[data-process-type="review"]'));
		await flush();
		expect(target.querySelector('#processes-popover [role="status"]')?.textContent).toContain(
			"Service unavailable",
		);
		click(target.querySelector("#processes-popover .load-more"));
		await flush();
		expect(target.querySelector('#processes-popover [role="status"]')?.textContent).toContain(
			"No current or scheduled processes of this type",
		);
	});
});
