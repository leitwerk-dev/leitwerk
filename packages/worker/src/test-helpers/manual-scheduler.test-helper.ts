import type { WorkerRuntimeScheduler } from "../index.js";

type Timer = ReturnType<typeof setTimeout>;

type Scheduled = {
	id: number;
	dueAt: number;
	handler(): void;
};

/** @internal */
export interface ManualWorkerRuntimeScheduler extends WorkerRuntimeScheduler {
	/** @internal */
	advanceBy(delayMs: number): Promise<void>;
	/** @internal */
	pendingDelays(): number[];
}

/** @internal */
export function createManualWorkerRuntimeScheduler(
	initialNow = new Date("2025-01-01T00:00:00.000Z"),
): ManualWorkerRuntimeScheduler {
	let nowMs = initialNow.getTime();
	let nextId = 1;
	const scheduled = new Map<number, Scheduled>();
	const asTimer = (id: number) => id as unknown as Timer;
	const fromTimer = (timer: Timer) => timer as unknown as number;

	const schedule = (handler: () => void, delayMs: number): number => {
		const id = nextId++;
		scheduled.set(id, { id, dueAt: nowMs + delayMs, handler });
		return id;
	};
	const clearTimer = (timer: Timer): void => {
		scheduled.delete(fromTimer(timer));
	};

	return {
		setTimeout: (handler, delayMs) => asTimer(schedule(handler, delayMs)),
		clearTimeout: clearTimer,
		sleep: (delayMs) => new Promise((resolve) => schedule(resolve, delayMs)),
		now() {
			return new Date(nowMs);
		},
		pendingDelays() {
			return [...scheduled.values()]
				.map((item) => item.dueAt - nowMs)
				.sort((left, right) => left - right);
		},
		async advanceBy(delayMs) {
			const target = nowMs + delayMs;
			while (true) {
				const next = [...scheduled.values()]
					.filter((item) => item.dueAt <= target)
					.sort((left, right) => left.dueAt - right.dueAt || left.id - right.id)[0];
				if (!next) break;
				nowMs = next.dueAt;
				scheduled.delete(next.id);
				next.handler();
				await Promise.resolve();
			}
			nowMs = target;
		},
	};
}
