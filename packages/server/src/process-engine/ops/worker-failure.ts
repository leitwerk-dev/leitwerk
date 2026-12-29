import { readTurnRecovery } from "../../turn-recovery-history.js";
import { accept, type OperationSpec } from "../decision.js";
import { Mutation } from "../mutation.js";
import { selectedTurnRequiresWorker } from "../transitions.js";
import type { ProcessEngine } from "../types.js";
import { parkProcess } from "./lifecycle-ops.js";
import { failTurn } from "./turn-failed.js";

export interface WorkerFailureInput {
	instanceId: string;
	payload: Parameters<ProcessEngine["recordWorkerFailure"]>[1];
}

export const WorkerFailure: OperationSpec<WorkerFailureInput> = {
	kind: "worker_failure",
	decide({ process, deps }, { payload }) {
		const activeLease = deps.leases.getByInstance(process.id);
		const reportedLease = payload.workerLeaseId
			? deps.leases.getById(payload.workerLeaseId)
			: activeLease;
		const currentStart =
			process.currentExecution?.kind === "worker_start"
				? deps.turnStarts.getById(process.currentExecution.id)
				: null;
		if (
			payload.workerLeaseId &&
			(!reportedLease ||
				reportedLease.instanceId !== process.id ||
				(activeLease !== null &&
					activeLease !== undefined &&
					activeLease.id !== reportedLease.id &&
					!activeLease.exitedAt) ||
				(reportedLease.turnStartRecordId !== null &&
					reportedLease.turnStartRecordId !== currentStart?.id) ||
				(reportedLease.turnStartRecordId === null && activeLease?.id !== reportedLease.id))
		) {
			// A late failure from a replaced physical worker must never park the
			// start or turn now owned by another lease.
			return accept();
		}
		const mutation = new Mutation(process);
		const { errorCode, message, errorClass } = payload;
		mutation.worker = { kind: "stop_with_reason", reason: `worker_failed:${errorCode}` };
		if (currentStart?.state.kind === "starting") {
			if (process.lifecycleStatus !== "active") return accept();
			const { start } = currentStart.state;
			const retryAt = errorCode === "provider_startup_transient" ? payload.retryAt : undefined;
			mutation.write((tx) => {
				tx.changeStart({
					id: currentStart.id,
					expectedKind: "starting",
					state: {
						kind: "bootstrap_failed",
						start,
						failedWorkerLeaseId: reportedLease?.id ?? null,
						code: errorCode,
						...(retryAt !== undefined ? { retryAt } : {}),
						safeSummary: message,
					},
				});
			});
			mutation.patch.lifecycleStatus = "error";
			return accept({ mutation });
		}
		const record =
			currentStart?.state.kind === "accepted"
				? deps.turnRecords.getById(currentStart.state.turnRecordId)
				: null;
		if (record?.status === "running") {
			if (
				record.turnType === "llm" &&
				["process_exited", "stale_heartbeat_timeout", "worker_adoption_failed"].includes(
					errorCode,
				) &&
				process.lifecycleStatus === "active" &&
				(!reportedLease || !activeLease || activeLease.id === reportedLease.id)
			) {
				const recovery = readTurnRecovery(deps.events, process.id, record.id);
				const replacements = recovery.episode.filter(
					(e) => e.eventType === "recovery.replacing_worker",
				);
				if (
					recovery.enabled &&
					!recovery.stopped &&
					!recovery.blocked &&
					replacements.length < 3 &&
					!replacements.some((e) => e.data.leaseId === reportedLease?.id)
				) {
					mutation.event({
						eventType: "recovery.replacing_worker",
						level: "warn",
						message: "Replacing interrupted worker",
						data: {
							turnRecordId: record.id,
							leaseId: reportedLease?.id,
							attempt: replacements.length + 1,
							limit: 3,
							errorCode,
						},
					});
					mutation.worker = { kind: "restart_worker" };
					return accept({ mutation });
				}
			}
			failTurn(mutation, record, {
				instanceId: process.id,
				turnRecordId: record.id,
				turnId: record.turnId,
				turnType: record.turnType,
				pathType: record.pathType,
				resultPiEntryId: payload.resultPiEntryId ?? record.resultPiEntryId,
				errorSummary: message,
				errorClass,
				recoveryContext: payload.recoveryContext,
			});
		} else {
			if (process.lifecycleStatus === "error") return accept();
			if (!selectedTurnRequiresWorker(deps.processGraphs, process)) return accept({ mutation });
		}
		parkProcess(
			mutation,
			{ reason: message, errorClass },
			{ errorCode, ...(record?.status === "running" ? { turnRecordId: record.id } : {}) },
		);
		return accept({ mutation });
	},
};
