import {
	type AutomaticStartupRecoverySummary,
	type DurableModelSelection,
	isProviderRetryAt,
	isTransientWorkerStartupCode,
	type ProcessEvent,
	type StartupRetryState,
	type TurnStartRecord,
	type TurnStartRecordState,
} from "@leitwerk-dev/domain";

const startupDelays = [5000, 30000, 120000];
/** @internal */
export const MAX_STARTUP_STARTS = startupDelays.length + 1;

const legacy = { kind: "inherited", source: "legacy_persisted" } as const;

/** Recover the same inputs from a prepared start or a failure before dispatch. @internal */
export function startupModelInput(state: TurnStartRecordState) {
	const failed = state.kind === "preparation_failed" ? state : undefined;
	const start = "start" in state && state.start?.kind === "llm" ? state.start : undefined;
	return {
		requestedModelProfileId: start?.model.profileId ?? failed?.requestedModelProfileId ?? null,
		providerId: start?.model.providerId ?? failed?.providerId,
		providerOptions: start?.providerOptions ?? failed?.providerOptions ?? {},
		modelSelectionProvenance: start
			? (start.modelSelectionProvenance ?? legacy)
			: failed?.modelSelectionProvenance,
	};
}

/** A profile ID may have been reassigned to another provider since this start. @internal */
export function savedProviderOptions(state: TurnStartRecordState, providerId: string | undefined) {
	const input = startupModelInput(state);
	if (providerId && input.providerId === providerId) return input.providerOptions;
}

/** @internal */
export function capturedModelSelection(
	state: TurnStartRecordState,
): DurableModelSelection | undefined {
	const { requestedModelProfileId: modelProfileId, modelSelectionProvenance: provenance } =
		startupModelInput(state);
	if (modelProfileId && provenance) return { modelProfileId, provenance };
}

/** Read retained history only for starts written before retry metadata existed. @internal */
export function startupRetryState(
	start: TurnStartRecord,
	starts: readonly TurnStartRecord[],
	events: readonly ProcessEvent[] = [],
): StartupRetryState {
	if (start.state.automaticRetry) return start.state.automaticRetry;
	const byId = new Map(starts.map((entry) => [entry.id, entry]));
	const predecessors = new Map(
		events
			.filter((event) => event.eventType === "startup_retry_scheduled")
			.map((event) => [String(event.data.startRecordId), event]),
	);
	let current = start;
	let count = 1;
	const seen = new Set([start.id]);
	while (current.startKind === "startup_retry") {
		const event = predecessors.get(current.id);
		const actor = event?.data.actor as { kind?: string } | undefined;
		if (event?.data.retrySource === "manual" || (actor && actor.kind !== "system")) break;
		const previous = byId.get(String(event?.data.previousStartRecordId));
		if (!previous || seen.has(previous.id) || previous.turnId !== start.turnId) {
			// Missing legacy history must not grant a new allowance after an upgrade.
			count = Math.max(count, MAX_STARTUP_STARTS);
			break;
		}
		seen.add(previous.id);
		count += 1;
		current = previous;
		if (current.state.automaticRetry) {
			return {
				...current.state.automaticRetry,
				starts: current.state.automaticRetry.starts + count - 1,
				nextRetryAt: null,
			};
		}
	}
	return { episodeStartRecordId: current.id, starts: count, nextRetryAt: null };
}

/** Configuration, unknown errors and OOMs require attention rather than blind retries. @internal */
export function automaticStartupRecovery(
	start: TurnStartRecord,
	retry: StartupRetryState,
	now = Date.now(),
	modelRestored = false,
): AutomaticStartupRecoverySummary {
	const summary = (
		status: AutomaticStartupRecoverySummary["status"],
		reason: string,
		nextRetryAt: string | null = null,
	): AutomaticStartupRecoverySummary => ({
		starts: retry.starts,
		maxStarts: MAX_STARTUP_STARTS,
		status,
		reason,
		nextRetryAt,
	});
	if (start.state.kind !== "preparation_failed" && start.state.kind !== "bootstrap_failed")
		return summary("blocked", "This start is no longer eligible for automatic recovery.");
	const code = start.state.code;
	const modelFailure = code === "model_unavailable" || code === "model_stale";
	const transient = start.state.kind === "bootstrap_failed" && isTransientWorkerStartupCode(code);
	if (!modelFailure && !transient)
		return summary("blocked", "Automatic retry stopped. Correct the failure and retry manually.");
	if (retry.starts >= MAX_STARTUP_STARTS)
		return summary(
			"exhausted",
			"Automatic startup retries exhausted. Retry manually after correcting the failure.",
		);
	if (modelFailure)
		return summary(
			modelRestored ? "ready" : "waiting_for_model",
			modelRestored
				? "Model availability restored."
				: "Waiting for model availability to be restored.",
		);
	const failureAt = Date.parse(start.updatedAt);
	if (!Number.isFinite(failureAt))
		return summary("blocked", "Startup failure timing is unavailable. Retry manually.");
	const retryAt =
		start.state.kind === "bootstrap_failed" &&
		code === "provider_startup_transient" &&
		start.state.retryAt !== undefined
			? start.state.retryAt
			: 0;
	if (!isProviderRetryAt(retryAt))
		return summary("blocked", "Invalid provider retry time. Retry manually.");
	// Stable jitter: computing the projection again must not move a due deadline.
	const seed = Array.from(start.id).reduce((n, c) => (Math.imul(n, 31) + c.charCodeAt(0)) >>> 0, 0);
	const delay = startupDelays[retry.starts - 1] ?? 120000;
	const jitter = Math.floor((delay * (seed % 201)) / 1000);
	const nextRetryAt =
		retry.nextRetryAt ?? new Date(Math.max(failureAt + delay + jitter, retryAt)).toISOString();
	return summary(
		Date.parse(nextRetryAt) > now ? "waiting" : "ready",
		"A transient worker startup failure is eligible for automatic recovery.",
		nextRetryAt,
	);
}
