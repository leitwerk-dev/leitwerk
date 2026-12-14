/** Coordinates generation-guarded async UI requests so superseded responses are ignored. @internal */
export class LatestRequest {
	loading = $state(false);
	error = $state<string | null>(null);
	key = $state<string | null>(null);
	private generation = 0;
	private fallback: string;
	private safeError: boolean;

	constructor(fallback: string, loading = false, safeError = false) {
		this.fallback = fallback;
		this.loading = loading;
		this.safeError = safeError;
	}

	invalidate() {
		this.generation++;
	}

	async run(
		work: (isCurrent: () => boolean) => Promise<void>,
		loading = true,
		key: string | null = null,
	) {
		const generation = ++this.generation;
		this.loading = loading;
		this.error = null;
		try {
			await work(() => generation === this.generation);
		} catch (error) {
			if (generation === this.generation)
				this.error = !this.safeError && error instanceof Error ? error.message : this.fallback;
		} finally {
			if (generation === this.generation) {
				this.loading = false;
				this.key = key;
			}
		}
	}

	schedule(
		key: string,
		work: (isCurrent: () => boolean, signal: AbortSignal) => Promise<void>,
		delay = 0,
	) {
		const controller = new AbortController();
		this.loading = true;
		this.error = null;
		const run = () => void this.run((isCurrent) => work(isCurrent, controller.signal), true, key);
		const timer = delay > 0 ? setTimeout(run, delay) : null;
		if (timer === null) run();
		return () => {
			if (timer !== null) clearTimeout(timer);
			controller.abort();
			this.invalidate();
		};
	}
}
