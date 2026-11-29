import { describe, expect, it, vi } from "vitest";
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
	it("reloads once on vite:preloadError and suppresses repeated reloads within the cooldown", () => {
		const reload = vi.fn();
		const target = Object.assign(new EventTarget(), {
			sessionStorage: createMemoryStorage(),
			location: { reload },
		});
		const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
		const uninstall = installVitePreloadErrorRecovery(target);

		const firstEvent = new Event("vite:preloadError", { cancelable: true });
		target.dispatchEvent(firstEvent);
		expect(firstEvent.defaultPrevented).toBe(true);
		expect(reload).toHaveBeenCalledTimes(1);

		clock.mockReturnValue(5_000);
		const secondEvent = new Event("vite:preloadError", { cancelable: true });
		target.dispatchEvent(secondEvent);
		expect(secondEvent.defaultPrevented).toBe(false);
		expect(reload).toHaveBeenCalledTimes(1);

		clock.mockReturnValue(20_000);
		const thirdEvent = new Event("vite:preloadError", { cancelable: true });
		target.dispatchEvent(thirdEvent);
		expect(thirdEvent.defaultPrevented).toBe(true);
		expect(reload).toHaveBeenCalledTimes(2);

		uninstall();
		clock.mockRestore();
	});
});
