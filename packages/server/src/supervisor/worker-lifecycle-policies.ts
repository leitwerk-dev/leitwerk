import {
	isWorkerOwnedTurnType,
	type ProcessInput,
	type ProcessInstance,
	type ProcessTurnType,
	type WorkerLease,
} from "@leitwerk-dev/domain";
import { WORKER_API_VERSION, type WorkerHelloPayload } from "@leitwerk-dev/worker-protocol";
import type { RepositoryBundle } from "../db/repositories.js";

interface WorkerApiCompatibilityResult {
	ok: boolean;
	error?: string;
}

/** @internal */
export function checkWorkerApiCompatibility(
	payload: WorkerHelloPayload,
	expectedApiVersion = WORKER_API_VERSION,
	options: { requireApiVersion?: boolean } = {},
): WorkerApiCompatibilityResult {
	if (payload.apiVersion === undefined) {
		if (options.requireApiVersion === true) {
			return {
				ok: false,
				error: `Worker API version is required, but none was reported; server API version is '${expectedApiVersion}'`,
			};
		}
		return { ok: true };
	}
	if (payload.apiVersion === expectedApiVersion) {
		return { ok: true };
	}
	return {
		ok: false,
		error: `Worker API version '${payload.apiVersion}' is incompatible with server API version '${expectedApiVersion}'`,
	};
}

interface AcceptedTurnStartReplay {
	startRecordId: string;
	turnRecordId: string;
}

/** Resolve the durable accepted start that an idle owning worker must activate. @internal */
export function resolveAcceptedTurnStartReplay(
	deps: Pick<RepositoryBundle, "leases" | "processes" | "turnRecords" | "turnStarts">,
	instanceId: string,
	workerId: string,
): AcceptedTurnStartReplay | null {
	const lease = deps.leases.getByInstance(instanceId);
	if (!lease || lease.workerId !== workerId || lease.state !== "idle") return null;

	const process = deps.processes.getById(instanceId);
	if (!process || process.currentExecution?.kind !== "worker_start") return null;

	const start = deps.turnStarts.getById(process.currentExecution.id);
	if (
		!start ||
		start.instanceId !== instanceId ||
		start.state.kind !== "accepted" ||
		start.state.acceptedWorkerLeaseId !== lease.id
	)
		return null;

	const turnRecord = deps.turnRecords.getById(start.state.turnRecordId);
	if (
		!turnRecord ||
		turnRecord.instanceId !== instanceId ||
		turnRecord.status !== "running" ||
		turnRecord.acceptedWorkerLeaseId !== lease.id
	)
		return null;

	return { startRecordId: start.id, turnRecordId: turnRecord.id };
}

type IdleWorkerStopDecision = { shouldStop: true } | { shouldStop: false; reason: string };

/** @internal */
export function decideIdleWorkerStop(input: {
	idleTtlMs: number;
	hasWorkerHandle: boolean;
	lease: Pick<WorkerLease, "workerId" | "state"> | null | undefined;
	workerId: string;
	process: Pick<ProcessInstance, "selectedTurnId" | "lifecycleStatus"> | null | undefined;
	selectedTurn: { turnType: ProcessTurnType } | null | undefined;
	unconsumedInputs: readonly Pick<ProcessInput, "consumedAt">[];
}): IdleWorkerStopDecision {
	if (input.idleTtlMs <= 0) {
		return { shouldStop: false, reason: "disabled" };
	}
	if (!input.hasWorkerHandle) {
		return { shouldStop: false, reason: "worker_not_running" };
	}
	if (!input.lease || input.lease.workerId !== input.workerId || input.lease.state !== "idle") {
		return { shouldStop: false, reason: "lease_not_idle" };
	}
	if (!input.process) {
		return { shouldStop: false, reason: "process_missing" };
	}
	if (input.unconsumedInputs.some((entry) => entry.consumedAt === null)) {
		return { shouldStop: false, reason: "unconsumed_inputs" };
	}
	if (
		input.process.lifecycleStatus === "active" &&
		input.process.selectedTurnId !== null &&
		input.selectedTurn &&
		isWorkerOwnedTurnType(input.selectedTurn.turnType)
	) {
		return { shouldStop: false, reason: "selected_turn_requires_worker" };
	}
	return { shouldStop: true };
}
