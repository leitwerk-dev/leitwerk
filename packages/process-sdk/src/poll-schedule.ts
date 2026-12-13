import { parseDurationMs } from "./duration-parse.js";

/** Reserve the next poll time for a caller-owned key, before starting its work. @public */
export function createPollSchedule(now: () => number = () => Date.now()) {
	const dueAt = new Map<string, number>();
	return (key: string, interval = "30s", timestamp = now()): boolean => {
		if ((dueAt.get(key) ?? 0) > timestamp) return false;
		dueAt.set(key, timestamp + parseDurationMs(interval, 30_000));
		return true;
	};
}

/** @public */
export interface PollResult {
	/** @public */
	created: string[];
	/** @internal */
	aborted: string[];
	/** @internal */
	labelExchanged: string[];
	/** @public */
	skipped: string[];
	/** @public */
	errors: string[];
}

/** @public */
export function emptyPollResult(): PollResult {
	return {
		created: [],
		aborted: [],
		labelExchanged: [],
		skipped: [],
		errors: [],
	};
}

/** @internal */
export interface PollResultWithErrors {
	/** @internal */
	readonly errors: readonly string[];
}
