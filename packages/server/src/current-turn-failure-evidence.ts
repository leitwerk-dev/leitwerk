import { asUnknownRecord, isTurnFailureCode } from "@leitwerk-dev/domain";
import type {
	CurrentStartupFailureEvidence,
	CurrentTurnFailureEvidence,
} from "@leitwerk-dev/process-sdk";
import type { RepositoryBundle } from "./db/repositories.js";
import { automaticStartupRecovery, startupRetryState } from "./startup-retry-policy.js";

/** Report the same budget as the engine without reserving or accepting a turn. @internal */
export function inspectCurrentStartupFailure(
	deps: Pick<RepositoryBundle, "processes" | "turnStarts" | "events">,
	instanceId: string,
): CurrentStartupFailureEvidence | null {
	const process = deps.processes.getById(instanceId);
	if (process?.lifecycleStatus !== "error" || process.currentExecution?.kind !== "worker_start")
		return null;
	const start = deps.turnStarts.getById(process.currentExecution.id);
	if (
		start?.state.kind !== "bootstrap_failed" ||
		start.instanceId !== instanceId ||
		start.turnId !== process.selectedTurnId ||
		start.recoveryTurnRecordId ||
		start.continuation
	)
		return null;
	const retry =
		start.state.automaticRetry ??
		startupRetryState(
			start,
			deps.turnStarts.listByInstance(instanceId),
			deps.events.listByInstanceEventTypes(instanceId, ["startup_retry_scheduled"], -1),
		);
	const original =
		retry.episodeStartRecordId === start.id
			? start
			: deps.turnStarts.getById(retry.episodeStartRecordId);
	if (!original || original.instanceId !== instanceId || original.turnId !== start.turnId)
		return null;
	return {
		startRecordId: start.id,
		turnId: start.turnId,
		code: start.state.code,
		episodeStartedAt: original.createdAt,
		automaticRetry: automaticStartupRecovery(start, retry),
	};
}

/** Read server-verified evidence for the currently parked accepted failed turn attempt. @internal */
export function inspectCurrentTurnFailure(
	deps: Pick<RepositoryBundle, "processes" | "turnStarts" | "turnRecords" | "events">,
	instanceId: string,
): CurrentTurnFailureEvidence | null {
	const process = deps.processes.getById(instanceId);
	if (
		!process ||
		process.lifecycleStatus !== "error" ||
		process.currentExecution?.kind !== "worker_start"
	)
		return null;
	const start = deps.turnStarts.getById(process.currentExecution.id);
	if (
		start?.state.kind !== "accepted" ||
		start.instanceId !== instanceId ||
		start.turnId !== process.selectedTurnId
	)
		return null;
	const record = deps.turnRecords.getById(start.state.turnRecordId);
	if (
		record?.status !== "failed" ||
		record.turnType !== "llm" ||
		record.instanceId !== instanceId ||
		record.turnId !== start.turnId ||
		record.turnStartRecordId !== start.id
	)
		return null;

	const attempt = { startRecordId: start.id, turnId: record.turnId };
	const executed = {
		...attempt,
		phase: "execution" as const,
		failureCode: null,
		errorSummary: record.errorSummary,
	};
	if (record.resultPiEntryId !== null) return executed;

	const events = deps.events.listByInstanceTurnRecordEventTypes(instanceId, record.id, [
		"turn_failed",
		"turn.prepared",
		"worker.trace",
		"pi.stream.delta",
	]);
	let failedEventData: Record<string, unknown> | null = null;
	for (const event of events) {
		const data = asUnknownRecord(event.data);
		if (event.eventType === "turn_failed") failedEventData = data ?? null;
		else if (
			event.eventType === "turn.prepared" ||
			event.eventType === "pi.stream.delta" ||
			(event.eventType === "worker.trace" && data?.code === "turn.prompt_started")
		)
			return executed;
	}

	const { failureCode, errorSummary } = failedEventData ?? {};

	return {
		...attempt,
		phase: "preparation",
		errorSummary: record.errorSummary ?? (typeof errorSummary === "string" ? errorSummary : null),
		failureCode:
			typeof failureCode === "string" && isTurnFailureCode(failureCode) ? failureCode : null,
	};
}
