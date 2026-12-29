import type { ProcessInstance } from "@leitwerk-dev/domain";
import type { ProcessObservationGuard } from "@leitwerk-dev/process-sdk";
import type { RepositoryBundle } from "../db/repositories.js";
import type { ProcessEngine } from "../process-engine/types.js";
import { automaticStartupRecovery, startupRetryState } from "../startup-retry-policy.js";

// Integration observations are short-lived facts, never durable retry permissions.
// Only the supervisor tick can reserve a start, through the engine's process lock.
export function createStartupRecovery(
	repos: Pick<RepositoryBundle, "processes" | "turnStarts" | "events">,
	commands: Pick<ProcessEngine, "retryStartupAutomatically">,
) {
	const observations = new Map<string, ProcessObservationGuard>();
	const checks = new Map<string, (process: ProcessInstance) => Promise<boolean>>();
	const running = new Set<string>();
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
	async function check(process: ProcessInstance) {
		const id = process.id;
		if (
			running.has(id) ||
			process.lifecycleStatus !== "error" ||
			process.currentExecution?.kind !== "worker_start"
		)
			return;
		const start = repos.turnStarts.getById(process.currentExecution.id);
		if (!start || start.state.kind !== "bootstrap_failed") return;
		const retry = startupRetryState(
			start,
			repos.turnStarts.listByInstance(id),
			repos.events.listByInstanceEventTypes(id, ["startup_retry_scheduled"], -1),
		);
		const summary = automaticStartupRecovery(start, retry);
		if (summary.status !== "ready" && (summary.status !== "waiting" || retry.nextRetryAt)) return;
		const validator = checks.get(process.processId);
		let observation = observations.get(id);
		if (!validator && (!observation || observation.expected.currentExecution?.id !== start.id))
			return;
		running.add(id);
		try {
			if (validator) {
				if (!(await validator(process))) return;
				observation = { expected: process, expiresAt: Date.now() + 10_000 };
			}
			await commands.retryStartupAutomatically(id, start.id, { observation });
		} finally {
			running.delete(id);
		}
	}
	return {
		eligibility,
		async relevant(process: ProcessInstance) {
			return (await checks.get(process.processId)?.(process)) ?? true;
		},
		tick() {
			for (const [id, value] of observations)
				if ((value.expiresAt ?? 0) <= Date.now()) observations.delete(id);
			const ids = new Set(observations.keys());
			for (const processId of checks.keys()) {
				for (const candidate of repos.turnStarts.listCurrentBootstrapFailures(processId))
					ids.add(candidate.instanceId);
			}
			for (const id of ids) {
				const process = repos.processes.getById(id);
				if (process)
					void check(process).catch(() => {
						/* A failed read never authorizes a launch. */
					});
			}
		},
	};
}
