const PRELOAD_RELOAD_STORAGE_KEY = "leitwerk:vite-preload-reload-at";
const DEFAULT_COOLDOWN_MS = 15_000;

export interface PreloadRecoveryStorage {
	getItem(key: string): string | null;
	setItem(key: string, value: string): void;
}

export interface PreloadRecoveryOptions {
	target?: Pick<EventTarget, "addEventListener" | "removeEventListener">;
	storage?: PreloadRecoveryStorage | null;
	reload?: () => void;
	now?: () => number;
	cooldownMs?: number;
}

function defaultStorage(): PreloadRecoveryStorage | null {
	try {
		return typeof window !== "undefined" ? window.sessionStorage : null;
	} catch {
		return null;
	}
}

/**
 * Reloads once when Vite fails to load a dynamic chunk after a deployment
 * replaces hashed assets, guarded by a short sessionStorage cooldown to
 * prevent reload loops.
 */
export function installVitePreloadErrorRecovery(options: PreloadRecoveryOptions = {}): () => void {
	const target = options.target ?? (typeof window !== "undefined" ? window : undefined);
	if (!target) return () => {};

	const storage = options.storage === undefined ? defaultStorage() : options.storage;
	const reload = options.reload ?? (() => window.location.reload());
	const now = options.now ?? (() => Date.now());
	const cooldownMs = options.cooldownMs ?? DEFAULT_COOLDOWN_MS;

	const listener = (event: Event) => {
		const timestamp = now();
		let lastReloadAt: number | null = null;
		if (storage) {
			try {
				const raw = storage.getItem(PRELOAD_RELOAD_STORAGE_KEY);
				const parsed = raw === null ? Number.NaN : Number(raw);
				if (Number.isFinite(parsed)) lastReloadAt = parsed;
			} catch {
				// Storage may be unavailable in restricted browser contexts.
			}
		}

		if (lastReloadAt !== null && timestamp - lastReloadAt < cooldownMs) {
			return;
		}

		event.preventDefault();
		if (storage) {
			try {
				storage.setItem(PRELOAD_RELOAD_STORAGE_KEY, String(timestamp));
			} catch {
				// Ignore storage write failures and still attempt a single reload.
			}
		}
		reload();
	};

	target.addEventListener("vite:preloadError", listener);
	return () => target.removeEventListener("vite:preloadError", listener);
}
