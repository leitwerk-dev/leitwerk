import {
	type PollResult,
	type PollResultWithErrors,
	parseDurationMs,
} from "@leitwerk-dev/process-sdk";

interface PollLoop<T extends PollResultWithErrors = PollResult> {
	poll(): Promise<T>;
	start(): void;
	stop(): Promise<void>;
}

/**
 * Create a non-overlapping polling loop. `pollOnce` is the actual work;
 * concurrent calls to `poll()` coalesce into the in-flight promise.
 */
function createPollLoop<T extends PollResultWithErrors>(opts: {
	pollOnce: () => Promise<T>;
	isEnabled: () => boolean;
	pollInterval: () => string;
	defaultIntervalMs?: number;
	onScheduledResult: (result: T, durationMs: number) => void;
	onScheduledError: (error: unknown, durationMs: number) => void;
}): PollLoop<T> {
	let timer: ReturnType<typeof setInterval> | null = null;
	let pollInFlight: Promise<T> | null = null;
	const defaultMs = opts.defaultIntervalMs ?? 60_000;

	async function poll(): Promise<T> {
		if (pollInFlight) {
			return pollInFlight;
		}
		const running = (async () => {
			try {
				return await opts.pollOnce();
			} finally {
				pollInFlight = null;
			}
		})();
		pollInFlight = running;
		return running;
	}

	function pollScheduled(): void {
		const startedAt = Date.now();
		void poll().then(
			(result) => opts.onScheduledResult(result, Date.now() - startedAt),
			(error: unknown) => opts.onScheduledError(error, Date.now() - startedAt),
		);
	}

	return {
		poll,
		start() {
			if (timer) {
				return;
			}
			if (!opts.isEnabled()) {
				return;
			}
			const ms = parseDurationMs(opts.pollInterval(), defaultMs);
			timer = setInterval(pollScheduled, ms);
			pollScheduled();
		},
		async stop() {
			if (timer) clearInterval(timer);
			timer = null;
			await pollInFlight;
		},
	};
}

/** @internal */
export interface PollingLogger {
	/** @internal */
	warn(payload: Record<string, unknown>, message?: string): void;
	/** @internal */
	error(payload: Record<string, unknown>, message?: string): void;
}

/** @internal */
export interface PollingRegistration<T extends PollResultWithErrors> {
	/** @internal */
	id: string;
	/** @internal */
	pollOnce(): Promise<T>;
	/** @internal */
	isEnabled(): boolean;
	/** @internal */
	pollInterval(): string;
	/** @internal */
	defaultIntervalMs?: number;
}

/** @internal */
export interface RegisteredPoller<T extends PollResultWithErrors = PollResult> {
	/** @internal */
	poll(): Promise<T>;
}

/** @internal */
export interface PollingCoordinator {
	/** @internal */
	create<T extends PollResultWithErrors>(registration: PollingRegistration<T>): RegisteredPoller<T>;
	/** @internal */
	start(): void;
	/** @internal */
	stop(): Promise<void>;
}

/** @internal */
export function createPollingCoordinator(logger: PollingLogger): PollingCoordinator {
	const loops = new Map<string, ReturnType<typeof createPollLoop>>();
	let sealed = false;

	return {
		create<T extends PollResultWithErrors>(
			registration: PollingRegistration<T>,
		): RegisteredPoller<T> {
			const id = registration.id.trim();
			if (!id) throw new Error("Polling registration id must not be empty");
			if (sealed) throw new Error(`Cannot register poller '${id}' after polling has started`);
			if (loops.has(id)) throw new Error(`Duplicate poller '${id}'`);

			const loop = createPollLoop({
				pollOnce: registration.pollOnce,
				isEnabled: registration.isEnabled,
				pollInterval: registration.pollInterval,
				defaultIntervalMs: registration.defaultIntervalMs,
				onScheduledResult(result, durationMs) {
					if (result.errors.length === 0) return;
					logger.warn({ pollerId: id, durationMs, result }, "Poll completed with errors");
				},
				onScheduledError(error, durationMs) {
					logger.error({ pollerId: id, durationMs, err: error }, "Poll failed");
				},
			});
			loops.set(id, loop);
			return { poll: loop.poll };
		},
		start() {
			sealed = true;
			for (const loop of loops.values()) loop.start();
		},
		async stop() {
			const results = await Promise.allSettled([...loops.values()].map((loop) => loop.stop()));
			const errors = results
				.filter((result) => result.status === "rejected")
				.map((result) => result.reason);
			if (errors.length) throw new AggregateError(errors, "Polling shutdown failed");
		},
	};
}
