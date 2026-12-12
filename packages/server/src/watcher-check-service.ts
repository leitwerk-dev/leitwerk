import type {
	ProcessWatcherPresentation,
	RegisteredProcessWatcherLike,
	WatcherCheckReporter,
} from "@leitwerk-dev/process-sdk";
import type {
	WatcherCheckSummary,
	WatcherStatus,
	WatcherTelemetry,
} from "@leitwerk-dev/protocol/http-contracts";
import { parseDurationMs } from "@leitwerk-dev/watcher-utils";
import {
	completedWatcherCheckFields,
	type createWatcherCheckRepo,
	type WatcherCheckState,
} from "./db/watcher-check-repo.js";

function keyOf(watcher: Pick<RegisteredProcessWatcherLike, "processId" | "watcherId">): string {
	return JSON.stringify([watcher.processId, watcher.watcherId]);
}

function effectiveCadence(presentation: ProcessWatcherPresentation): number | null {
	if (!presentation.pollInterval) return null;
	const interval = parseDurationMs(presentation.pollInterval, 0);
	if (interval <= 0) return null;
	const tick = presentation.schedulerTickMs;
	return tick && Number.isFinite(tick) && tick > 0 ? Math.ceil(interval / tick) * tick : interval;
}

function statusOf(
	enabled: boolean,
	state: WatcherCheckState | undefined,
	cadence: number | null,
	pollingSince: number | null,
	now: number,
): WatcherStatus {
	if (!enabled) return "disabled";
	if (state?.activeAt) return "checking";
	const latest = state?.recent[0];
	if (latest?.error) return "failing";
	if (cadence !== null && pollingSince !== null) {
		// Allow one extra effective interval, including time for a first pass on startup.
		const anchor = Math.max(pollingSince, latest ? Date.parse(latest.startedAt) : pollingSince);
		if (now - anchor > cadence * 2) return "overdue";
	}
	return latest ? "healthy" : "pending";
}

/** @internal */
export function createWatcherCheckService(
	repo: ReturnType<typeof createWatcherCheckRepo>,
	now: () => number = Date.now,
	monotonicNow: () => number = () => performance.now(),
) {
	const timestamp = () => new Date(now()).toISOString();
	const presentations = new Map<string, ProcessWatcherPresentation>();
	const pendingCompletions = new Map<string, WatcherCheckSummary>();
	function persistCompletion(key: string) {
		const check = pendingCompletions.get(key);
		if (!check) return;
		const state = repo.get(key);
		if (state?.activeAt === check.startedAt) repo.finish(state, check);
		pendingCompletions.delete(key);
	}

	let pollingSince: number | null = null;
	const interruptedAt = timestamp();
	for (const state of repo.listActive()) {
		if (state.activeAt === null) continue;
		repo.finish(state, {
			startedAt: state.activeAt,
			finishedAt: interruptedAt,
			durationMs: null,
			matched: null,
			started: null,
			error: "Check interrupted by a server restart. Wait for the next poll.",
		});
	}
	const reporter: WatcherCheckReporter = {
		begin(watcher) {
			const key = keyOf(watcher);
			// A temporary write failure leaves the completed attempt queued for the next poll.
			persistCompletion(key);
			if (repo.get(key)?.activeAt) return null;
			const startedAt = timestamp();
			const start = monotonicNow();
			repo.begin(key, startedAt);
			function current() {
				const state = repo.get(key);
				return state?.activeAt === startedAt ? state : null;
			}
			let finished = false;
			return {
				started(createdAt) {
					if (finished) return;
					const state = current();
					if (state) repo.started(state, createdAt);
				},
				finish(result) {
					if (finished) return;
					pendingCompletions.set(key, {
						...result,
						startedAt,
						finishedAt: timestamp(),
						durationMs: Math.max(0, Math.round(monotonicNow() - start)),
						error:
							result.error === null
								? null
								: result.error.trim() || "Check failed. Review integration logs.",
					});
					finished = true;
					persistCompletion(key);
				},
			};
		},
		present(watcher, presentation) {
			presentations.set(keyOf(watcher), structuredClone(presentation));
		},
	};
	return {
		reporter,
		pollingStarted() {
			pollingSince = now();
		},
		view(
			watcher: RegisteredProcessWatcherLike,
		): WatcherTelemetry & { presentation: ProcessWatcherPresentation } {
			const key = keyOf(watcher);
			const presentation = presentations.get(key) ?? watcher.presentation;
			const persisted = repo.get(key);
			const check = pendingCompletions.get(key);
			const state =
				persisted && check?.startedAt === persisted.activeAt
					? { ...persisted, ...completedWatcherCheckFields(persisted, check) }
					: persisted;
			const recentChecks = state?.recent ?? [];
			return {
				presentation,
				status: statusOf(
					watcher.enabled,
					state,
					effectiveCadence(presentation),
					pollingSince,
					now(),
				),
				lastCheckAt: state?.activeAt ?? recentChecks[0]?.startedAt ?? null,
				lastSuccessfulCheckAt: state?.lastSuccessfulAt ?? null,
				lastProcessStartedAt: state?.lastStartedAt ?? null,
				recentChecks,
			};
		},
	};
}
