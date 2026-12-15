// @vitest-environment jsdom

import type { WatcherSummary } from "@leitwerk-dev/protocol/http-contracts";
import { flushSync, tick } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchWatchers } from "../lib/api.js";
import { mountTest, unmountTests } from "../test-support/mount.js";
import { flushUi as flush } from "../test-support/wait.js";
import WatchersPage from "./WatchersPage.svelte";

vi.mock("../lib/api.js", () => ({ fetchWatchers: vi.fn() }));
const fetch = vi.mocked(fetchWatchers);
const checkedAt = "2026-10-05T12:00:00.000Z";
const success = {
	startedAt: checkedAt,
	finishedAt: checkedAt,
	durationMs: 320,
	matched: 0,
	started: 0,
	error: null,
};
const failed = {
	...success,
	matched: null,
	started: null,
	durationMs: null,
	error: "Source unavailable (HTTP 503). Check the provider's availability.",
};

const morning: WatcherSummary = {
	processId: "review",
	processDisplayName: "Review Changes",
	watcherId: "morning",
	label: "Team changes",
	description: "Not shown in the overview",
	sourceId: "test.queue",
	sourceLabel: "Work queue",
	enabled: true,
	configPath: "process_configs.review.watchers.morning",
	targetSummary: "Open requests labeled team-review",
	details: [{ label: "Repository", value: "team/app" }],
	launchModel: { defaultModelProfileId: null, turnConfigs: [] },
	status: "healthy",
	pollInterval: "30s",
	lastCheckAt: checkedAt,
	lastSuccessfulCheckAt: checkedAt,
	lastProcessStartedAt: null,
	recentChecks: [success],
};
const release: WatcherSummary = {
	...morning,
	watcherId: "release",
	label: "Release changes",
	targetSummary: "Open requests labeled release-review",
};
const triage: WatcherSummary = {
	...morning,
	processId: "triage",
	processDisplayName: "Triage Issues",
	label: "Bug queue",
	targetSummary: "Unassigned bugs in APP",
	status: "failing",
	lastSuccessfulCheckAt: null,
	recentChecks: [failed, { ...success, matched: 2, started: 1 }],
};

function button(target: HTMLElement, label: string): HTMLButtonElement {
	const result = [...target.querySelectorAll("button")].find((b) => b.textContent?.includes(label));
	if (!result) throw new Error(`No button: ${label}`);
	return result;
}
function click(target: HTMLElement, label: string) {
	flushSync(() => button(target, label).click());
}
function headings(target: HTMLElement) {
	return [...target.querySelectorAll("h2")].map((heading) => heading.textContent);
}

afterEach(async () => {
	await unmountTests();
	vi.useRealTimers();
	fetch.mockReset();
});

describe("WatchersPage", () => {
	it("keeps the recorded interval and last check visible before expanding an overdue watcher", async () => {
		fetch.mockResolvedValue([{ ...morning, status: "overdue" }]);
		const { target } = mountTest(WatchersPage, {});
		await flush();
		const row = button(target, morning.label);
		expect(row.getAttribute("aria-expanded")).toBe("false");
		expect(row.textContent).toContain("Overdue");
		expect(row.textContent).toContain("Every 30s");
		expect(row.querySelector("time")?.dateTime).toBe(checkedAt);
	});

	it("groups watchers and filters individual rows without changing global counts", async () => {
		fetch.mockResolvedValue([morning, release, triage]);
		const { target } = mountTest(WatchersPage, {});
		await flush();

		expect(headings(target)).toEqual(["Review Changes", "Triage Issues"]);
		expect(target.textContent).toContain("team-review");
		expect(target.textContent).toContain("release-review");
		expect(target.textContent).not.toContain("process_configs");
		expect(target.textContent).not.toContain("Not shown in the overview");
		click(target, "1 failing");
		expect(headings(target)).toEqual(["Triage Issues"]);
		expect(target.textContent).toContain("Unassigned bugs in APP");
		expect(button(target, "1 failing").getAttribute("aria-pressed")).toBe("true");
		expect(button(target, "2 healthy")).toBeTruthy();
		click(target, "1 failing");
		expect(headings(target)).toEqual(["Review Changes", "Triage Issues"]);
	});

	it("shows configuration, poll and completed checks immediately; last success is failure-only", async () => {
		fetch.mockResolvedValue([morning, triage]);
		const { target } = mountTest(WatchersPage, {});
		await flush();
		expect(target.querySelector("table")).toBeNull();
		expect(target.querySelector("time")?.title).toBe(checkedAt);
		click(target, "Team changes");
		expect([...target.querySelectorAll("h3")].map((heading) => heading.textContent)).toEqual([
			"Configuration",
			"Poll",
			"Recent checks",
		]);
		expect(target.textContent).toContain("No matches");
		expect(target.textContent).not.toContain("Last successful check");
		expect(
			[...target.querySelectorAll("tbody td")].slice(1).map((cell) => cell.textContent),
		).toEqual(["Success", "0", "0", "320 ms"]);

		click(target, "Bug queue");
		expect(target.textContent).toMatch(/Last successful check\s*Never/);
		expect(target.textContent).toContain(failed.error);
		const rows = [...target.querySelectorAll("tbody tr")];
		expect(rows.map((row) => [...row.cells].slice(1).map((cell) => cell.textContent))).toEqual([
			["Failed", "—", "—", "—"],
			["Success", "2", "1", "320 ms"],
		]);
	});

	it("shows Never and no completed checks for an unexecuted watcher", async () => {
		fetch.mockResolvedValue([
			{ ...morning, status: "pending", lastCheckAt: null, recentChecks: [] },
		]);
		const { target } = mountTest(WatchersPage, {});
		await flush();
		expect(button(target, "Team changes").textContent).toMatch(/Never\s*Pending/);
		click(target, "Team changes");
		expect(target.textContent).toContain("No checks have completed yet.");
	});

	it("keeps the snapshot, focused disclosure, expansion and active filter through refresh", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
		vi.setSystemTime(new Date(checkedAt));
		const response = Promise.withResolvers<WatcherSummary[]>();
		fetch.mockResolvedValueOnce([morning, triage]).mockReturnValueOnce(response.promise);
		const { target } = mountTest(WatchersPage, {});
		await flush();
		click(target, "1 failing");
		click(target, "Bug queue");
		const disclosure = button(target, "Bug queue");
		disclosure.focus();
		target.scrollTop = 125;
		await vi.advanceTimersByTimeAsync(10_000);
		expect(fetch).toHaveBeenCalledTimes(2);
		expect(disclosure.textContent).toContain("10s ago");
		expect(target.textContent).not.toContain("Loading watchers");

		response.resolve([morning, { ...triage, lastSuccessfulCheckAt: checkedAt }]);
		await response.promise;
		await tick();
		expect(button(target, "Bug queue")).toBe(disclosure);
		expect(document.activeElement).toBe(disclosure);
		expect(target.scrollTop).toBe(125);
		expect(target.textContent).toMatch(/Last successful check\s*10s ago/);

		fetch.mockResolvedValue([morning, { ...triage, status: "healthy", recentChecks: [success] }]);
		await vi.advanceTimersByTimeAsync(5_000);
		expect(headings(target)).toEqual([]);
		expect(target.textContent).toContain("No failing watchers match this filter.");
		expect(button(target, "2 healthy")).toBeTruthy();
		click(target, "Clear failing filter");
		expect(headings(target)).toEqual(["Review Changes", "Triage Issues"]);
		expect(button(target, "Bug queue").getAttribute("aria-expanded")).toBe("true");
	});

	it("renders an empty state when no watchers are configured", async () => {
		fetch.mockResolvedValue([]);
		const { target } = mountTest(WatchersPage, {});
		await flush();
		expect(target.textContent).toContain("No watchers are currently registered.");
	});
});
