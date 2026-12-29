import type { ProcessInstance } from "@leitwerk-dev/domain";
import type { ProcessObservationGuard } from "@leitwerk-dev/process-sdk";
import type { RepositoryBundle } from "../db/repositories.js";
import type { ProcessEngine } from "../process-engine/types.js";
import { automaticStartupRecovery, startupRetryState } from "../startup-retry-policy.js";

// Integration observations are short-lived facts, never durable retry permissions.
// Only the supervisor tick can reserve a start, through the engine's process lock.
/** @internal */
export function createStartupRecovery(
	repos: Pick<RepositoryBundle, "processes" | "turnStarts" | "events">,
	commands: Pick<ProcessEngine, "retryStartupAutomatically">,
	isClosing: () => boolean = () => false,
) {
	const observations = new Map<string, ProcessObservationGuard>();
	const checks = new Map<string, (process: ProcessInstance) => Promise<boolean>>();
	const running = new Map<string, Promise<void>>();
	let stopped = false;
	const eligibility = {
		register(processId: string, check: (process: ProcessInstance) => Promise<boolean>) {
			checks.set(processId, check);
		},
		observe(
			instanceId: string,
			startId: string,
			{ observation }: { observation: ProcessObservationGuard },
		) {
			const { expected } = observation;
			if (
				expected.id !== instanceId ||
				expected.currentExecution?.id !== startId ||
				expected.lifecycleStatus !== "error"
			)
				return;
			observations.set(instanceId, {
				...observation,
				expiresAt: Math.min(observation.expiresAt ?? Infinity, Date.now() + 60_000),
			});
		},
	};
	async function check(id: string) {
		// Waiting or failed preparation requires a fresh source observation.
		let observation = observations.get(id);
		observations.delete(id);
		const process = repos.processes.getById(id);
		if (process?.lifecycleStatus !== "error" || process.currentExecution?.kind !== "worker_start")
			return;
		const validator = checks.get(process.processId);
		if (
			!validator &&
			(!observation ||
				observation.expected.currentExecution?.id !== process.currentExecution.id ||
				(observation.expiresAt ?? 0) <= Date.now())
		)
			return;
		const start = repos.turnStarts.getById(process.currentExecution.id);
		if (!start || start.state.kind !== "bootstrap_failed") return;
		const retry =
			start.state.automaticRetry ??
			startupRetryState(
				start,
				repos.turnStarts.listByInstance(id),
				repos.events.listByInstanceEventTypes(id, ["startup_retry_scheduled"], -1),
			);
		const summary = automaticStartupRecovery(start, retry);
		if (summary.status !== "ready" && (summary.status !== "waiting" || retry.nextRetryAt)) return;
		if (validator) {
			if (!(await validator(process))) return;
			observation = { expected: process, expiresAt: Date.now() + 10_000 };
		}
		if (!stopped && !isClosing())
			await commands.retryStartupAutomatically(id, start.id, { observation });
	}
	return {
		eligibility,
		relevant(process: ProcessInstance): Promise<boolean> | undefined {
			const validator = checks.get(process.processId);
			if (validator) return Promise.resolve().then(() => validator(process));
		},
		tick() {
			if (stopped || isClosing()) return;
			const ids = new Set(observations.keys());
			for (const processId of checks.keys()) {
				for (const candidate of repos.turnStarts.listCurrentBootstrapFailures(processId))
					ids.add(candidate.instanceId);
			}
			for (const id of ids) {
				if (running.has(id)) continue;
				const work = check(id).catch(() => {
					/* A failed read never authorizes a launch. */
				});
				running.set(id, work);
				void work.finally(() => running.delete(id));
			}
		},
		async stop() {
			stopped = true;
			await Promise.all(running.values());
		},
	};
}
