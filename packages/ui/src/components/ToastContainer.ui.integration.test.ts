// @vitest-environment jsdom

import { get } from "svelte/store";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearPendingProcessToastFocus } from "../lib/process-toast-focus.svelte.js";
import { dismissToast, pushToast, showCommittedWarning, toastStore } from "../lib/toasts.svelte.js";
import { mountTest, unmountTests } from "../test-support/mount.js";
import ToastContainer from "./ToastContainer.svelte";

function mountSubject() {
	return mountTest(ToastContainer, {});
}

function resetToasts(): void {
	for (const toast of get(toastStore)) {
		dismissToast(toast.id);
	}
}

async function flush() {
	await Promise.resolve();
	await Promise.resolve();
}

describe("ToastContainer", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		resetToasts();
		clearPendingProcessToastFocus();
		window.history.replaceState(null, "", "/");
	});

	afterEach(async () => {
		await unmountTests();
		resetToasts();
		clearPendingProcessToastFocus();
		window.history.replaceState(null, "", "/");
		vi.useRealTimers();
	});

	it("presents a schedule warning without a broken process link", async () => {
		const { target } = mountSubject();
		showCommittedWarning("Schedule saved. Refresh the list.");
		await flush();
		expect(target.querySelector(".toast-message")?.textContent).toBe(
			"Schedule saved. Refresh the list.",
		);
		expect(target.querySelector(".toast-open")).toBeNull();
		target.querySelector<HTMLButtonElement>(".toast-dismiss")?.click();
		await flush();
		expect(get(toastStore)).toEqual([]);
	});

	it("renders an open affordance for actionable toasts", async () => {
		const { target } = mountSubject();
		pushToast({
			instanceId: "agt_1",
			level: "warn",
			message: "Review implementation needs a decision",
			eventType: "action_required",
			dedupeKey: "dup-1",
			ttlMs: 1000,
		});
		await flush();

		const openButton = target.querySelector<HTMLButtonElement>(".toast-open");
		expect(openButton).toBeTruthy();
		expect(openButton?.textContent).toContain("Action required");
		expect(openButton?.textContent).toContain("Review implementation needs a decision");
	});

	it("dismisses the newest toast when Escape is pressed", async () => {
		mountSubject();
		pushToast({
			instanceId: "agt_1",
			level: "warn",
			message: "First",
			eventType: "action_required",
			dedupeKey: "dup-1",
			ttlMs: 1000,
		});
		pushToast({
			instanceId: "agt_2",
			level: "error",
			message: "Second",
			eventType: "turn_failed",
			dedupeKey: "dup-2",
			ttlMs: 1000,
		});
		await flush();

		window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
		await flush();

		expect(get(toastStore)).toHaveLength(1);
		expect(get(toastStore)[0]?.message).toBe("First");
	});
});
