import { asUnknownRecord, isTurnFailureCode, isWorkerErrorClass } from "@leitwerk-dev/domain";
import type { CurrentTurnFailureEvidence } from "@leitwerk-dev/process-sdk";
import type { RepositoryBundle } from "./db/repositories.js";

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
	if (!start || start.state.kind !== "accepted") return null;
	const record = deps.turnRecords.getById(start.state.turnRecordId);
	if (!record || record.status !== "failed") return null;

	const events = deps.events.listByInstanceTurnRecordEventTypes(instanceId, record.id, [
		"turn_failed",
		"turn.prepared",
		"worker.trace",
		"pi.stream.delta",
	]);
	let failedEventData: Record<string, unknown> | null = null;
	let prepared = false;
	let modelStarted = false;
	for (const event of events) {
		const data = asUnknownRecord(event.data);
		if (event.eventType === "turn_failed") failedEventData = data ?? null;
		else if (event.eventType === "turn.prepared") prepared = true;
		else if (event.eventType === "pi.stream.delta") modelStarted = true;
		else if (event.eventType === "worker.trace" && data?.code === "turn.prompt_started")
			modelStarted = true;
	}

	const rawFailureCode =
		typeof failedEventData?.failureCode === "string" ? failedEventData.failureCode : null;
	const failureCode = rawFailureCode && isTurnFailureCode(rawFailureCode) ? rawFailureCode : null;
	const failureDetails = asUnknownRecord(failedEventData?.failureDetails) ?? null;
	const rawErrorClass =
		typeof failedEventData?.errorClass === "string" ? failedEventData.errorClass : null;
	const errorClass =
		record.errorClass ??
		(rawErrorClass && isWorkerErrorClass(rawErrorClass) ? rawErrorClass : null);
	const errorSummary =
		record.errorSummary ??
		(typeof failedEventData?.errorSummary === "string" ? failedEventData.errorSummary : null);

	return {
		startRecordId: start.id,
		turnRecordId: record.id,
		turnId: record.turnId,
		turnType: record.turnType,
		attempt: record.attemptNumber,
		errorSummary,
		errorClass,
		failureCode,
		failureDetails,
		resultPiEntryId: record.resultPiEntryId,
		prepared,
		modelStarted,
	};
}
