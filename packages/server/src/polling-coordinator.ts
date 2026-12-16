import { type PollingServiceLike, parseDurationMs } from "@leitwerk-dev/process-sdk";

/** @internal */
export interface PollingLogger {
	warn(payload: Record<string, unknown>, message?: string): void;
	error(payload: Record<string, unknown>, message?: string): void;
}

/** @internal */
export interface PollingCoordinator extends PollingServiceLike {
	hasRunning(): boolean;
	start(): void;
	stop(): Promise<void>;
}

/** @internal */
export function createPollingCoordinator(logger: PollingLogger): PollingCoordinator {
	const loops = new Map<string, { start(): void; stop(): Promise<void> }>();
	let sealed = false;
	let pending = 0;

	return {
		hasRunning: () => pending > 0,
		create(registration) {
			const id = registration.id.trim();
			if (!id) throw new Error("Polling registration id must not be empty");
			if (sealed) throw new Error(`Cannot register poller '${id}' after polling has started`);
			if (loops.has(id)) throw new Error(`Duplicate poller '${id}'`);

			const defaultMs = registration.defaultIntervalMs ?? 60_000;
			const shutdown = new DOMException("Polling stopped", "AbortError");
			let timer: ReturnType<typeof setInterval> | undefined;
			let running: ReturnType<typeof registration.pollOnce> | undefined;
			let controller: AbortController | undefined;

			async function poll() {
				if (running) return running;
				pending++;
				try {
					controller = new AbortController();
					running = registration.pollOnce(controller.signal);
					return await running;
				} finally {
					running = undefined;
					controller = undefined;
					pending--;
				}
			}

			function pollScheduled() {
				if (running) return;
				const startedAt = Date.now();
				const context = () => ({ pollerId: id, durationMs: Date.now() - startedAt });
				void poll().then(
					(result) => {
						if (result.errors.length) {
							logger.warn({ ...context(), result }, "Poll completed with errors");
						}
					},
					(err: unknown) => {
						if (err !== shutdown) logger.error({ ...context(), err }, "Poll failed");
					},
				);
			}

			loops.set(id, {
				start() {
					if (timer || !registration.isEnabled()) return;
					const ms = parseDurationMs(registration.pollInterval(), defaultMs);
					timer = setInterval(pollScheduled, ms);
					pollScheduled();
				},
				async stop() {
					clearInterval(timer);
					timer = undefined;
					controller?.abort(shutdown);
					try {
						await running;
					} catch (error) {
						if (error !== shutdown) throw error;
					}
				},
			});
			return { poll };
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
