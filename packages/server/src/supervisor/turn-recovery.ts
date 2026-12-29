import type { ServerToWorkerMessage, WorkerToServerMessage } from "@leitwerk-dev/worker-protocol";
import type { RepositoryBundle } from "../db/repositories.js";

type Request = Extract<WorkerToServerMessage, { type: "worker.recovery_request" }>["payload"];
type Decision = Extract<ServerToWorkerMessage, { type: "worker.recovery_decision" }>["payload"];
type Repos = Pick<RepositoryBundle, "events" | "processes" | "turnRecords">;
const delays = {
	snapshot: [5000, 30000, 120000],
	correction: [0, 0, 0],
	inference: [30000, 120000, 300000],
	terminal: [1000, 5000, 30000],
};
const maximum = 8;

// Called synchronously on the active lease. No await between observing Stop, checking
// the ledger and reserving a request. Re-delivery uses the same request identity.
export function decideRecovery(
	repos: Repos,
	instanceId: string,
	request: Request,
	now = Date.now(),
	random = Math.random,
	piRetries = true,
): Decision {
	const { turnRecordId, requestId } = request;
	let { operation } = request;
	const identity = { turnRecordId, requestId };
	const deny = (reason: string): Decision => ({ ...identity, decision: "park", reason });
	if (
		typeof requestId !== "string" ||
		!/^[-\w]{1,80}$/.test(requestId) ||
		typeof turnRecordId !== "string"
	)
		return deny("invalid_request");
	const record = repos.turnRecords.getById(turnRecordId);
	if (!record || record.instanceId !== instanceId || record.turnType !== "llm")
		return deny("stale_turn");
	const process = repos.processes.getById(instanceId);
	const last = (type: string) =>
		repos.events.latestByTurnRecordEventType(instanceId, turnRecordId, type)?.data;
	const milestone = last("turn.completion_recorded");
	const enabled = last("turn.recovery_enabled");
	if (
		enabled &&
		enabled.planRevision !== undefined &&
		enabled.planRevision !== process?.planRevision &&
		(operation === "inference" || operation === "correction")
	)
		return deny("superseded_input");
	if (operation === "inference" && !enabled) return deny("manual_recovery_required");
	if (
		record.status === "succeeded" &&
		operation === "terminal" &&
		milestone &&
		record.resultPiEntryId === request.resultPiEntryId
	)
		return { ...identity, decision: "committed" };
	if (
		record.status !== "running" ||
		!record.turnStartRecordId ||
		process?.currentExecution?.kind !== "worker_start" ||
		process.currentExecution.id !== record.turnStartRecordId ||
		process.lifecycleStatus !== "active"
	)
		return deny("stale_turn");
	const resume = repos.events.latestByTurnRecordEventType(
		instanceId,
		turnRecordId,
		"recovery.resumed",
	);
	const stopped = repos.events.latestByTurnRecordEventType(
		instanceId,
		turnRecordId,
		"turn_abort_requested",
	);
	if ((stopped?.eventSequence ?? 0) > (resume?.eventSequence ?? 0)) return deny("stopped");
	const emit = (eventType: string, fields: Record<string, unknown>) =>
		repos.events.create({
			instanceId,
			eventType,
			data: { ...identity, operation, episode: resume?.id ?? record.turnStartRecordId, ...fields },
		});
	if (operation === "completion") {
		if (!request.digest || !/^([a-f0-9]{64})$/.test(request.digest) || !request.resultPiEntryId)
			return deny("missing_completion_identity");
		if (
			milestone &&
			(milestone.digest !== request.digest || milestone.resultPiEntryId !== request.resultPiEntryId)
		)
			return deny("completion_conflict");
		if (milestone && last("turn.snapshot_committed")?.digest === request.digest) {
			// A replacement must consume any outstanding terminal reservation
			// before sending the recovered terminal frame.
			const scheduled = last("recovery.scheduled");
			if (
				scheduled?.operation === "terminal" &&
				scheduled.episode === (resume?.id ?? record.turnStartRecordId)
			) {
				const terminal = decideRecovery(
					repos,
					instanceId,
					{ ...request, operation: "terminal" },
					now,
					random,
					piRetries,
				);
				if (terminal.decision !== "allow") return terminal;
			}
			if (!last("recovery.reconciled"))
				emit("recovery.reconciled", { reason: "snapshot_already_committed" });
			return { ...identity, decision: "committed" };
		}
		if (!milestone) {
			emit("turn.completion_recorded", {
				digest: request.digest,
				resultPiEntryId: request.resultPiEntryId,
			});
			return { ...identity, decision: "allow" };
		}
		if (milestone.requestId === requestId) return { ...identity, decision: "allow" };
		// A replacement reporting the same completed session must honor outstanding
		// deadlines. A new worker is not a fresh initial upload.
		operation = "snapshot";
	}
	if (!Object.hasOwn(delays, operation)) return deny("unknown_operation");
	if (operation === "snapshot" || operation === "terminal") {
		if (
			!milestone ||
			milestone.resultPiEntryId !== request.resultPiEntryId ||
			(operation === "snapshot" && milestone.digest !== request.digest)
		)
			return deny("missing_completion_identity");
		if (operation === "snapshot" && last("turn.snapshot_committed")?.digest === request.digest) {
			if (!last("recovery.reconciled"))
				emit("recovery.reconciled", { reason: "snapshot_already_committed" });
			return { ...identity, decision: "committed" };
		}
	} else if (milestone) return deny("already_completed");
	const history = repos.events
		.listByInstanceTurnRecordEventTypes(instanceId, turnRecordId, [
			"recovery.scheduled",
			"recovery.started",
			"recovery.blocked",
			"recovery.exhausted",
		])
		.filter(
			(e) =>
				e.eventType.startsWith("recovery.") &&
				(!resume || (e.eventSequence ?? 0) > (resume.eventSequence ?? 0)),
		);
	const blocked = history.find(
		(e) => e.eventType === "recovery.blocked" || e.eventType === "recovery.exhausted",
	);
	if (blocked) return deny(String(blocked.data.reason));
	const reservations = history.filter((e) => e.eventType === "recovery.scheduled");
	const used = reservations.filter((e) => e.data.operation === operation);
	const limit = operation === "inference" && piRetries ? 1 : delays[operation].length;
	const previous = used.find((e) => e.data.requestId === requestId);
	const pending = used.at(-1);
	const started = (id: unknown) =>
		history.some((e) => e.eventType === "recovery.started" && e.data.requestId === id);
	if (
		(previous && started(requestId)) ||
		history.some(
			(e) =>
				e.eventType === "recovery.started" &&
				e.data.operation === operation &&
				e.data.deliveryId === requestId,
		)
	)
		return { ...identity, decision: "allow" };
	const status = request.status;
	const details = {
		limit,
		status,
		diagnosticCode: request.diagnosticCode?.match(/^snapshot_[a-z_]{1,40}$/)?.[0],
		correlationId: request.correlationId?.match(/^[\w.-]{1,128}$/)?.[0],
	};
	if (status !== undefined && status !== 429 && (status < 500 || status >= 600)) {
		emit("recovery.blocked", { ...details, reason: "permanent_failure" });
		return deny("permanent_failure");
	}
	// A new worker inherits an unexpired reservation rather than consuming a second slot.
	const reservation =
		previous ?? (pending && !started(pending.data.requestId) ? pending : undefined);
	let deadline: number;
	if (reservation) deadline = Number(reservation.data.deadline);
	else {
		const startupAttempts = resume ? 0 : Number(enabled?.startupRetries ?? 0);
		if (used.length >= limit || reservations.length + startupAttempts >= maximum) {
			emit("recovery.exhausted", { ...details, reason: "budget_exhausted", attempt: used.length });
			return deny("budget_exhausted");
		}
		const delay = delays[operation][used.length] ?? 0;
		deadline =
			now + Math.max(Math.round(delay * (0.8 + 0.4 * random())), request.retryAfterMs ?? 0);
		emit("recovery.scheduled", { ...details, attempt: used.length + 1, deadline });
	}
	if (deadline > now) return { ...identity, decision: "wait", delayMs: deadline - now };
	emit("recovery.started", {
		...details,
		requestId: reservation?.data.requestId ?? requestId,
		deliveryId: requestId,
		attempt: reservation ? reservation.data.attempt : used.length + 1,
	});
	return { ...identity, decision: "allow" };
}
