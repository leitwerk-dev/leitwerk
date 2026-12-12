import { emptyPollResult, type PollResult } from "@leitwerk-dev/watcher-utils";
import type {
	CoreServerSetupDeps,
	RegisteredProcessWatcherLike,
	WatcherLaunchResultLike,
} from "./core-capabilities.js";

/** Observations scoped to one due watcher check. @public */
export interface WatcherCheck {
	/** Count a distinct eligible source item, before deduplication or admission. @public */
	matched(key: string): void;
	/** Launch through the coordinator and count only new commits. Inspect the result before acknowledging the source. @public */
	launch<TConfig, TEvent>(
		watcher: RegisteredProcessWatcherLike<TConfig, TEvent>,
		event: TEvent,
		idempotencyKey: string,
	): Promise<WatcherLaunchResultLike>;
	/** Launch an eligible item and record its poll diagnostics. For source acknowledgement, use `launch` instead. @public */
	launchAndRecord<TConfig, TEvent>(
		watcher: RegisteredProcessWatcherLike<TConfig, TEvent>,
		event: TEvent,
		idempotencyKey: string,
		formatError?: (error: string) => string,
	): Promise<void>;
	/** Report a source error caught inside the pass; the total matching count is then unknown. @public */
	sourceFailed(error: unknown): void;
	/** Report a failure to acknowledge a committed or reused launch. @public */
	acknowledgementFailed(): void;
}

function sourceError(error: unknown): string {
	// Never expose provider messages, response bodies, URLs or file contents here.
	const status = error instanceof Error && "status" in error ? error.status : null;
	const code = error instanceof Error && "code" in error ? error.code : null;
	if (status === 401 || status === 403)
		return `Source access denied (HTTP ${status}). Check credentials and permissions.`;
	if (status === 404) return "Source not found (HTTP 404). Check the configured scope and access.";
	if (status === 429)
		return "Source rate limit reached (HTTP 429). Check quota or polling frequency.";
	if (typeof status === "number" && Number.isInteger(status) && status >= 500 && status < 600)
		return `Source unavailable (HTTP ${status}). Check the provider's availability.`;
	if (code === "EACCES" || code === "EPERM")
		return "Cannot read the source file. Check its permissions.";
	return "Could not check the source. Verify its availability, profile and access.";
}

/** Run one enabled, due discovery pass, without mixing in external-action polling. @public */
export async function runProcessWatcherCheck(
	host: Pick<CoreServerSetupDeps, "watcherChecks" | "launchRuns">,
	watcher: Pick<RegisteredProcessWatcherLike, "processId" | "watcherId" | "enabled">,
	pollResult: PollResult,
	discover: (check: WatcherCheck, result: PollResult) => Promise<void>,
): Promise<void> {
	if (!watcher.enabled) return;
	const attempt = host.watcherChecks?.begin(watcher);
	if (attempt === null) return;
	const result = emptyPollResult();
	const matches = new Set<string>();
	const starts = new Set<string>();
	let matchedKnown = true;
	let startedKnown = true;
	let failure: string | null = null;
	const check: WatcherCheck = {
		matched: (key) => matches.add(key),
		async launch(binding, event, idempotencyKey) {
			let launch: WatcherLaunchResultLike;
			try {
				launch = await host.launchRuns.startWatcher(binding, event, { idempotencyKey });
			} catch (error) {
				startedKnown = false;
				failure ??= "Process admission failed. Review launch diagnostics.";
				throw error;
			}
			if (launch.committedNewProcess && launch.process && !starts.has(launch.process.id)) {
				starts.add(launch.process.id);
				attempt?.started(launch.process.createdAt);
			} else if (launch.committedNewProcess === undefined && launch.process) {
				startedKnown = false;
			}
			if (launch.error && failure === null) {
				if (!launch.process) {
					failure = "Process admission failed. Review launch diagnostics.";
				} else if (launch.committedNewProcess) {
					failure = "Process created, but startup failed. Review the process and retry startup.";
				} else {
					failure = "Process startup failed. Review the process and retry startup.";
				}
			}
			return launch;
		},
		async launchAndRecord(binding, event, idempotencyKey, formatError) {
			const launch = await check.launch(binding, event, idempotencyKey);
			if (launch.error) {
				result.errors.push(formatError?.(launch.error) ?? `${idempotencyKey}:${launch.error}`);
			} else if (launch.process && launch.committedNewProcess !== false) {
				result.created.push(idempotencyKey);
			} else {
				result.skipped.push(idempotencyKey);
			}
		},
		sourceFailed(error) {
			matchedKnown = false;
			failure ??= sourceError(error);
		},
		acknowledgementFailed() {
			failure ??= "Could not acknowledge the source. Check write access before the next poll.";
		},
	};
	try {
		await discover(check, result);
	} catch (error) {
		check.sourceFailed(error);
		result.errors.push(
			`${watcher.processId}:${watcher.watcherId}: ${error instanceof Error ? error.message : "Discovery failed"}`,
		);
	}
	attempt?.finish({
		matched: matchedKnown ? matches.size : null,
		started: startedKnown && (matchedKnown || starts.size > 0) ? starts.size : null,
		error:
			failure ??
			(result.errors.length ? "Check did not complete cleanly. Review integration logs." : null),
	});
	pollResult.created.push(...result.created);
	pollResult.skipped.push(...result.skipped);
	pollResult.errors.push(...result.errors);
	pollResult.aborted.push(...result.aborted);
	pollResult.labelExchanged.push(...result.labelExchanged);
}

/** Run the enabled, due discovery bindings on one shared provider tick. @public */
export async function runDueProcessWatcherChecks<
	TConfig extends {
		/** @public */
		pollInterval: string;
	},
	TEvent,
>(
	host: Pick<CoreServerSetupDeps, "watcherChecks" | "launchRuns">,
	watchers: readonly RegisteredProcessWatcherLike<TConfig, TEvent>[],
	due: (key: string, interval: string) => boolean,
	pollResult: PollResult,
	discover: (
		watcher: RegisteredProcessWatcherLike<TConfig, TEvent>,
		check: WatcherCheck,
		result: PollResult,
	) => Promise<void>,
): Promise<void> {
	for (const watcher of watchers) {
		if (!watcher.enabled) continue;
		const key = JSON.stringify([watcher.processId, watcher.watcherId]);
		if (due(key, watcher.config.pollInterval)) {
			await runProcessWatcherCheck(host, watcher, pollResult, (check, result) =>
				discover(watcher, check, result),
			);
		}
	}
}
