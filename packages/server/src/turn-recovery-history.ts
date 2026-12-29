import type { RepositoryBundle } from "./db/repositories.js";

/** Completion survives an operator resume. Stop and retry budgets apply only to the current episode. @internal */
export function readTurnRecovery(
	events: RepositoryBundle["events"],
	instanceId: string,
	turnRecordId: string,
) {
	const history = events.listByInstanceTurnRecordEventTypes(instanceId, turnRecordId, [
		"turn.recovery_enabled",
		"turn.completion_recorded",
		"turn.snapshot_committed",
		"turn_abort_requested",
		"recovery.resumed",
		"recovery.replacing_worker",
		"recovery.scheduled",
		"recovery.started",
		"recovery.blocked",
		"recovery.exhausted",
		"recovery.reconciled",
	]);
	const last = (type: string) => history.findLast((e) => e.eventType === type)?.data;
	const enabled = last("turn.recovery_enabled");
	const milestone = last("turn.completion_recorded");
	const snapshotCommitted =
		typeof milestone?.digest === "string" &&
		last("turn.snapshot_committed")?.digest === milestone.digest;
	const resumeIndex = history.findLastIndex((e) => e.eventType === "recovery.resumed");
	const episode = history.slice(resumeIndex + 1);
	const stopped = episode.some((e) => e.eventType === "turn_abort_requested");
	return {
		enabled,
		milestone,
		snapshotCommitted,
		resume: history[resumeIndex],
		recovering:
			resumeIndex >= 0 ||
			episode.some(
				(e) => e.eventType === "recovery.started" || e.eventType === "recovery.replacing_worker",
			),
		episode,
		totalReservations: history.filter((event) => event.eventType === "recovery.scheduled").length,
		stopped,
		blocked: episode.find(
			(e) => e.eventType === "recovery.blocked" || e.eventType === "recovery.exhausted",
		),
		acceptsOutcome(resultPiEntryId: string | null | undefined) {
			if (!milestone) return !enabled;
			return !stopped && snapshotCommitted && milestone.resultPiEntryId === resultPiEntryId;
		},
	};
}
