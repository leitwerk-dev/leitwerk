import { assertRepoLocator, type ProcessInstance, type ProcessProject } from "@leitwerk-dev/domain";
import {
	type InitialProcessBinding,
	RetryableWaitError,
	type TurnWaitContext,
	type TurnWaitPredicate,
} from "@leitwerk-dev/process-sdk";
import type { CommitMessageConfig } from "./config/config-types.js";
import type { RepositoryBundle } from "./db/repositories.js";
import type { ProcessActionRegistry } from "./process-action-registry.js";
import { ArmTurnWait, ResolveTurnWait } from "./process-engine/ops/turn-wait.js";
import { pendingTurnWait, turnWaitPredicate } from "./process-engine/turn-wait-state.js";
import type { ProcessEngine } from "./process-engine/types.js";
import type { ProcessGraphRegistry } from "./process-graph.js";
import { normalizeProjectInputs } from "./process-launch-plan.js";

interface TurnWaitServiceDeps {
	processes: RepositoryBundle["processes"];
	projects: RepositoryBundle["projects"];
	processGraphs: ProcessGraphRegistry;
	registry: Pick<ProcessActionRegistry, "resolveContextData">;
	commands: ProcessEngine;
	require: TurnWaitContext["require"];
	now?: () => number;
	pollIntervalMs?: number;
	timeoutMs?: number;
	commitMessages?: CommitMessageConfig;
}

/** Runs read-only predicates outside lifecycle locks. The engine fences every result. */
export function createTurnWaitService(deps: TurnWaitServiceDeps) {
	const running = new Map<string, Promise<void>>();
	const controllers = new Set<AbortController>();
	const now = deps.now ?? Date.now;
	const interval = deps.pollIntervalMs ?? 30_000;
	let stopped = false;
	let activeChecks = 0;
	const queued: Array<() => void> = [];
	function schedule(work: () => Promise<void>): Promise<void> {
		return new Promise((resolve, reject) => {
			const start = () => {
				if (stopped) {
					resolve();
					return;
				}
				activeChecks++;
				void work()
					.then(resolve, reject)
					.finally(() => {
						activeChecks--;
						queued.shift()?.();
					});
			};
			if (activeChecks < 4) start();
			else queued.push(start);
		});
	}
	if (!Number.isFinite(interval) || interval <= 0) throw new Error("Invalid wait polling interval");

	async function evaluate(instanceId: string): Promise<void> {
		let process = deps.processes.getById(instanceId);
		if (!process || !turnWaitPredicate(deps.processGraphs, process)) return;
		if (!pendingTurnWait(process)) {
			if (process.currentExecution || process.lifecycleStatus !== "active") return;
			await deps.commands.run(ArmTurnWait, { instanceId });
			process = deps.processes.getById(instanceId);
		}
		if (!process || stopped) return;
		const wait = pendingTurnWait(process);
		if (
			!wait ||
			wait.status !== "waiting" ||
			process.lifecycleStatus !== "waiting" ||
			wait.nextCheckAt > now()
		)
			return;
		const predicate = turnWaitPredicate(deps.processGraphs, process);
		if (!predicate) return;
		const projects = deps.projects.listByInstance(instanceId);
		const decision = await readCondition(process, projects, predicate, wait.initialSelection);
		if (stopped) return;
		await deps.commands.run(ResolveTurnWait, {
			instanceId,
			waitId: wait.id,
			revision: wait.revision,
			paramsJson: process.paramsJson,
			stateJson: process.stateJson,
			projectsJson: JSON.stringify(projects),
			...decision,
			now: now(),
			pollIntervalMs: interval,
		});
	}

	async function readCondition(
		process: ProcessInstance,
		projects: ProcessProject[],
		predicate: TurnWaitPredicate,
		initialSelection = false,
	) {
		const controller = new AbortController();
		controllers.add(controller);
		let state: unknown;
		let nextStateJson: string | undefined;
		let result: "ready" | "waiting" | "complete" | "abort" | "bind" | "retry" | "error";
		let initialBinding: InitialProcessBinding | undefined;
		let message: string | undefined;
		let timeout: ReturnType<typeof setTimeout> | undefined;
		let onAbort: (() => void) | undefined;
		try {
			const data = deps.registry.resolveContextData(process.processId, process);
			const context: TurnWaitContext = {
				process: structuredClone(process),
				projects: structuredClone(projects),
				params: data.params,
				state: data.state,
				signal: controller.signal,
				require: deps.require,
				setState(value) {
					if (!controller.signal.aborted) state = value;
				},
				complete: () => ({ kind: "complete" }),
				waiting: (message) => ({ kind: "waiting", message }),
				abort: (message) => ({ kind: "abort", message }),
				bindInitialProjects: (binding) => ({ kind: "bind", binding }),
			};
			const timedOut = new Promise<never>((_, reject) => {
				onAbort = () => reject(new RetryableWaitError("Waiting condition interrupted"));
				controller.signal.addEventListener("abort", onAbort, { once: true });
				timeout = setTimeout(() => {
					reject(new RetryableWaitError("Waiting condition timed out"));
					controller.abort();
				}, deps.timeoutMs ?? 30_000);
			});
			const value = await Promise.race([
				Promise.resolve().then(() => predicate(context)),
				timedOut,
			]);
			if (typeof value === "boolean") result = value ? "ready" : "waiting";
			else if (value && value.kind === "complete") result = "complete";
			else if (value && (value.kind === "waiting" || value.kind === "abort")) {
				if (typeof value.message !== "string" || !value.message.trim())
					throw new Error("Readiness guidance must be nonempty text");
				result = value.kind;
				message = value.message.slice(0, 2000);
			} else if (value?.kind === "bind") {
				if (!initialSelection || projects.length || !value.binding.projects.length)
					throw new Error(
						"Initial repository binding requires an unstarted process without projects",
					);
				const codec = deps.processGraphs.get(process.processId)?.paramsCodec;
				if (!codec) throw new Error("Process params codec is unavailable");
				const keys = new Set<string>();
				for (const project of value.binding.projects) {
					if (
						!/^[a-zA-Z0-9_-]+$/.test(project.key) ||
						keys.has(project.key) ||
						!project.baseBranch?.trim()
					)
						throw new Error("Invalid initial repository binding");
					assertRepoLocator(project.repoLocator);
					keys.add(project.key);
				}
				// Extension metadata cannot overwrite lifecycle or launch metadata.
				if (
					Object.keys(value.binding.metadata ?? {}).some(
						(key) => key === "turnWait" || Object.hasOwn(process.metadata ?? {}, key),
					)
				)
					throw new Error("Initial repository binding cannot replace retained metadata");
				initialBinding = structuredClone({
					params: codec.serialize(codec.parse(value.binding.params)),
					projects: normalizeProjectInputs(value.binding, deps.commitMessages),
					metadata: value.binding.metadata,
					settingsContext: value.binding.settingsContext,
				});
				result = "bind";
			} else throw new Error("Invalid turn readiness decision");
			if (state !== undefined) {
				const codec = deps.processGraphs.get(process.processId)?.stateCodec;
				if (!codec) throw new Error("Process state codec is unavailable");
				nextStateJson = JSON.stringify(codec.serialize(codec.parse(state)));
			}
		} catch (error) {
			result = error instanceof RetryableWaitError ? "retry" : "error";
			message = error instanceof Error ? error.message.slice(0, 500) : "Waiting condition failed";
		} finally {
			if (timeout) clearTimeout(timeout);
			if (onAbort) controller.signal.removeEventListener("abort", onAbort);
			controllers.delete(controller);
		}
		return { result, message, nextStateJson, initialBinding };
	}

	function check(instanceId: string): Promise<void> {
		if (stopped) return Promise.resolve();
		const current = running.get(instanceId);
		if (current) return current;
		// Defer evaluation until its single-flight identity is installed. Engine hooks can reenter.
		const promise = Promise.resolve()
			.then(() => schedule(() => evaluate(instanceId)))
			.finally(() => running.delete(instanceId));
		running.set(instanceId, promise);
		return promise;
	}

	return {
		check,
		// An observed retry needs a positive check against the unchanged snapshot.
		// Never queue a future wake-up or commit new state on its behalf.
		async readyForRetry(process: ProcessInstance, projects: ProcessProject[]) {
			const predicate = turnWaitPredicate(deps.processGraphs, process);
			if (!predicate) return true;
			let ready = false;
			await schedule(async () => {
				const decision = await readCondition(process, projects, predicate);
				ready =
					decision.result === "ready" &&
					(decision.nextStateJson === undefined || decision.nextStateJson === process.stateJson);
			});
			return !stopped && ready;
		},
		hasPending: () => running.size > 0,
		async poll() {
			const errors: string[] = [];
			const candidates = deps.processes
				.listAll()
				.filter(
					(process) =>
						["waiting", "active"].includes(process.lifecycleStatus) &&
						turnWaitPredicate(deps.processGraphs, process),
				);
			await Promise.all(
				candidates.map(async (process) => {
					try {
						await check(process.id);
					} catch {
						errors.push(`${process.id}:waiting_check_failed`);
					}
				}),
			);
			return { errors };
		},
		async stop() {
			stopped = true;
			for (const start of queued.splice(0)) start();
			for (const controller of controllers) controller.abort();
			await Promise.allSettled(running.values());
		},
	};
}
