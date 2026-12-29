import type { ServerToWorkerMessage, WorkerToServerMessage } from "@leitwerk-dev/worker-protocol";
import type { RepositoryBundle } from "../db/repositories.js";
import { readTurnRecovery } from "../turn-recovery-history.js";

type Request = Extract<WorkerToServerMessage, { type: "worker.recovery_request" }>["payload"];
type Decision = Extract<ServerToWorkerMessage, { type: "worker.recovery_decision" }>["payload"];
type Repos = Pick<RepositoryBundle, "events" | "processes" | "turnRecords">;
const delays = {
	snapshot: [5000, 30000, 120000],
	correction: [0, 0, 0],
	inference: [30000, 120000, 300000],
	terminal: [1000, 5000, 30000],
};
const maxRetriesPerEpisode = 8;

// Called synchronously on the active lease. No await between observing Stop, checking
// the ledger and reserving a request. Re-delivery uses the same request identity.
/** @internal */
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
	const { milestone, enabled, snapshotCommitted, stopped, resume, episode, blocked } =
		readTurnRecovery(repos.events, instanceId, turnRecordId);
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
	if (stopped) return deny("stopped");
	const emit = (eventType: string, fields: Record<string, unknown>) =>
		repos.events.create({
			instanceId,
			eventType,
			data: { ...identity, operation, episode: resume?.id ?? record.turnStartRecordId, ...fields },
		});
	const committed = (): Decision => {
		if (!episode.some((e) => e.eventType === "recovery.reconciled"))
			emit("recovery.reconciled", { reason: "snapshot_already_committed" });
		return { ...identity, decision: "committed" };
	};
	if (operation === "completion") {
		if (!request.digest || !/^[a-f0-9]{64}$/.test(request.digest) || !request.resultPiEntryId)
			return deny("missing_completion_identity");
		if (!milestone) {
			emit("turn.completion_recorded", {
				digest: request.digest,
				resultPiEntryId: request.resultPiEntryId,
			});
			return { ...identity, decision: "allow" };
		}
		if (
			milestone.digest !== request.digest ||
			milestone.resultPiEntryId !== request.resultPiEntryId
		)
			return deny("completion_conflict");
		// A replacement inherits the pending upload or terminal deadline.
		if (snapshotCommitted) {
			const scheduled = episode.findLast((e) => e.eventType === "recovery.scheduled");
			if (scheduled?.data.operation !== "terminal") return committed();
			operation = "terminal";
		} else {
			if (milestone.requestId === requestId) return { ...identity, decision: "allow" };
			operation = "snapshot";
		}
	}
	if (!Object.hasOwn(delays, operation)) return deny("unknown_operation");
	if (operation === "snapshot" || operation === "terminal") {
		if (
			!milestone ||
			milestone.resultPiEntryId !== request.resultPiEntryId ||
			(operation === "snapshot" && milestone.digest !== request.digest)
		)
			return deny("missing_completion_identity");
		if (operation === "snapshot" && snapshotCommitted) return committed();
	} else if (milestone) return deny("already_completed");
	if (blocked) return deny(String(blocked.data.reason));
	const allow = (): Decision =>
		request.operation === "completion" && snapshotCommitted
			? committed()
			: { ...identity, decision: "allow" };
	const reservations = episode.filter((e) => e.eventType === "recovery.scheduled");
	const used = reservations.filter((e) => e.data.operation === operation);
	const limit = operation === "inference" && piRetries ? 1 : delays[operation].length;
	const started = episode.filter(
		(e) => e.eventType === "recovery.started" && e.data.operation === operation,
	);
	// A replacement can consume a reservation under a different delivery ID.
	if (started.some(({ data }) => data.requestId === requestId || data.deliveryId === requestId))
		return allow();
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
	const reservation = used.find(
		(e) => !started.some(({ data }) => data.requestId === e.data.requestId),
	);
	let deadline: number;
	if (reservation) deadline = Number(reservation.data.deadline);
	else {
		const startupAttempts = resume ? 0 : Number(enabled?.startupRetries ?? 0);
		if (used.length >= limit || reservations.length + startupAttempts >= maxRetriesPerEpisode) {
			emit("recovery.exhausted", { ...details, reason: "budget_exhausted", attempt: used.length });
			return deny("budget_exhausted");
		}
		const delay = delays[operation][used.length] ?? 0;
		deadline =
			now + Math.max(Math.round(delay * (0.8 + 0.4 * random())), request.retryAfterMs ?? 0);
		if (!Number.isFinite(new Date(deadline).getTime())) return deny("invalid_deadline");
		emit("recovery.scheduled", { ...details, attempt: used.length + 1, deadline });
	}
	if (deadline > now) return { ...identity, decision: "wait", delayMs: deadline - now };
	emit("recovery.started", {
		...details,
		requestId: reservation?.data.requestId ?? requestId,
		deliveryId: requestId,
		attempt: reservation ? reservation.data.attempt : used.length + 1,
	});
	return allow();
}
