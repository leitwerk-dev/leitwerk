import { describe, expect, it, vi } from "vitest";
import {
	installVitePreloadErrorRecovery,
	type PreloadRecoveryStorage,
} from "./preload-recovery.js";

function createMemoryStorage(): PreloadRecoveryStorage {
	const store = new Map<string, string>();
	return {
		getItem: (key) => store.get(key) ?? null,
		setItem: (key, value) => {
			store.set(key, value);
		},
	};
}

describe("installVitePreloadErrorRecovery", () => {
	it("reloads once on vite:preloadError and suppresses repeated reloads within the cooldown", () => {
		const target = new EventTarget();
		const storage = createMemoryStorage();
		const reload = vi.fn();
		let currentTime = 1_000;

		const uninstall = installVitePreloadErrorRecovery({
			target,
			storage,
			reload,
			now: () => currentTime,
			cooldownMs: 15_000,
		});

		const firstEvent = new Event("vite:preloadError", { cancelable: true });
		target.dispatchEvent(firstEvent);
		expect(firstEvent.defaultPrevented).toBe(true);
		expect(reload).toHaveBeenCalledTimes(1);

		currentTime = 5_000;
		const secondEvent = new Event("vite:preloadError", { cancelable: true });
		target.dispatchEvent(secondEvent);
		expect(secondEvent.defaultPrevented).toBe(false);
		expect(reload).toHaveBeenCalledTimes(1);

		currentTime = 20_000;
		const thirdEvent = new Event("vite:preloadError", { cancelable: true });
		target.dispatchEvent(thirdEvent);
		expect(thirdEvent.defaultPrevented).toBe(true);
		expect(reload).toHaveBeenCalledTimes(2);

		uninstall();
	});
});
