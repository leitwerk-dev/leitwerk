import { afterEach, describe, expect, it, vi } from "vitest";
import { installVitePreloadErrorRecovery } from "./preload-recovery.js";

function createMemoryStorage() {
	const store = new Map<string, string>();
	return {
		getItem: (key: string) => store.get(key) ?? null,
		setItem: (key: string, value: string) => {
			store.set(key, value);
		},
	};
}

describe("installVitePreloadErrorRecovery", () => {
	afterEach(() => vi.restoreAllMocks());

	it("keeps the cooldown across a page reload and allows recovery after it expires", () => {
		const reload = vi.fn();
		const sessionStorage = createMemoryStorage();
		const newPage = () =>
			Object.assign(new EventTarget(), { sessionStorage, location: { reload } });
		const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
		const firstPage = newPage();
		const uninstall = installVitePreloadErrorRecovery(firstPage);

		const firstEvent = new Event("vite:preloadError", { cancelable: true });
		firstPage.dispatchEvent(firstEvent);
		expect(firstEvent.defaultPrevented).toBe(true);
		expect(reload).toHaveBeenCalledTimes(1);
		uninstall();

		const nextPage = newPage();
		installVitePreloadErrorRecovery(nextPage);
		clock.mockReturnValue(5_000);
		const secondEvent = new Event("vite:preloadError", { cancelable: true });
		nextPage.dispatchEvent(secondEvent);
		expect(secondEvent.defaultPrevented).toBe(false);
		expect(reload).toHaveBeenCalledTimes(1);

		clock.mockReturnValue(20_000);
		const thirdEvent = new Event("vite:preloadError", { cancelable: true });
		nextPage.dispatchEvent(thirdEvent);
		expect(thirdEvent.defaultPrevented).toBe(true);
		expect(reload).toHaveBeenCalledTimes(2);
	});

	it.each([
		"unavailable",
		"unreadable",
		"unwritable",
	] as const)("leaves the original error alone when storage is %s", (failure) => {
		const reload = vi.fn();
		const storage = createMemoryStorage();
		const target = Object.assign(new EventTarget(), {
			sessionStorage: storage,
			location: { reload },
		});
		if (failure === "unavailable") {
			Object.defineProperty(target, "sessionStorage", {
				get() {
					throw new DOMException("Storage is blocked", "SecurityError");
				},
			});
		}
		if (failure === "unreadable") {
			vi.spyOn(storage, "getItem").mockImplementation(() => {
				throw new DOMException("Storage is blocked", "SecurityError");
			});
		}
		if (failure === "unwritable") {
			vi.spyOn(storage, "setItem").mockImplementation(() => {
				throw new DOMException("Storage is full", "QuotaExceededError");
			});
		}
		installVitePreloadErrorRecovery(target);

		const event = new Event("vite:preloadError", { cancelable: true });
		target.dispatchEvent(event);

		expect(event.defaultPrevented).toBe(false);
		expect(reload).not.toHaveBeenCalled();
	});
});
