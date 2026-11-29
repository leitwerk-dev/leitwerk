const PRELOAD_RELOAD_STORAGE_KEY = "leitwerk:vite-preload-reload-at";
const COOLDOWN_MS = 15_000;

type Browser = Pick<EventTarget, "addEventListener" | "removeEventListener"> & {
	readonly sessionStorage: Pick<Storage, "getItem" | "setItem">;
	readonly location: Pick<Location, "reload">;
};

/** Reload once after a deployment replaces the chunks used by the current page. */
export function installVitePreloadErrorRecovery(browser: Browser = window): () => void {
	const listener = (event: Event) => {
		const timestamp = Date.now();
		try {
			const storage = browser.sessionStorage;
			const lastReloadAt = Number(storage.getItem(PRELOAD_RELOAD_STORAGE_KEY) ?? NaN);
			if (Number.isFinite(lastReloadAt) && timestamp - lastReloadAt < COOLDOWN_MS) return;
			storage.setItem(PRELOAD_RELOAD_STORAGE_KEY, String(timestamp));
		} catch {
			// Storage may be unavailable; still attempt recovery.
		}
		event.preventDefault();
		browser.location.reload();
	};
	browser.addEventListener("vite:preloadError", listener);
	return () => browser.removeEventListener("vite:preloadError", listener);
}
