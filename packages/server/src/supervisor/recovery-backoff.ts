import type { RepositoryBundle } from "../db/repositories.js";
import { readTurnRecovery } from "../turn-recovery-history.js";
import type { WorkerSupervisor } from "./worker-supervisor.js";

// Only release at a publication barrier: Pi has finished, its tree is durable,
// and the server has the exact digest needed to reconcile the replacement.
/** @internal */
export function createRecoveryBackoff(
	repos: Pick<RepositoryBundle, "processes" | "turnRecords" | "events">,
	supervisor: () => Pick<WorkerSupervisor, "getWorker" | "stopWorker" | "spawnWorker">,
	report: (error: unknown) => void,
) {
	// All jittered 30s waits qualify; ordinary 5s retries stay in-process.
	const releaseAfterMs = 20_000;
	const waiting = new Map<string, { turnRecordId: string; deadline: number }>();
	function pending(id: string, turnRecordId: string) {
		const process = repos.processes.getById(id);
		const record = repos.turnRecords.getById(turnRecordId);
		if (
			process?.lifecycleStatus !== "active" ||
			process.currentExecution?.kind !== "worker_start" ||
			record?.status !== "running" ||
			record.turnStartRecordId !== process.currentExecution.id ||
			record.instanceId !== id
		)
			return;
		const { episode, stopped, blocked } = readTurnRecovery(repos.events, id, turnRecordId);
		if (stopped || blocked) return;
		const last = episode.findLast(
			(e) => e.eventType === "recovery.scheduled" || e.eventType === "recovery.started",
		);
		if (
			last?.eventType !== "recovery.scheduled" ||
			!["snapshot", "terminal"].includes(String(last.data.operation))
		)
			return;
		return Number(last.data.deadline);
	}
	function defer(id: string, turnRecordId: string, workerId?: string) {
		const deadline = pending(id, turnRecordId);
		if (!deadline || deadline <= Date.now() || (workerId && deadline - Date.now() < releaseAfterMs))
			return false;
		waiting.set(id, { turnRecordId, deadline });
		if (!workerId) return true;
		const workers = supervisor();
		const handle = workers.getWorker(id);
		if (handle && handle.workerId === workerId)
			void workers.stopWorker(id, "recovery_backoff").catch(report);
		return true;
	}
	function tick() {
		for (const [id, wait] of waiting) {
			if (wait.deadline > Date.now()) continue;
			waiting.delete(id);
			if (pending(id, wait.turnRecordId) !== wait.deadline) continue;
			const workers = supervisor();
			if (workers.getWorker(id)) {
				waiting.set(id, wait);
				continue;
			}
			void workers.spawnWorker(id).catch((error) => {
				report(error);
				if (!waiting.has(id)) waiting.set(id, wait);
			});
		}
	}
	return { defer, tick };
}
