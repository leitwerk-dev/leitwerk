import { broadcastProcessAttentionToast } from "../process-operator-attention.js";
import { automaticStartupRecovery, startupRetryState } from "../startup-retry-policy.js";
import { AbortProcess } from "./ops/abort-process.js";
import { AcceptWorkerTurnStart } from "./ops/accept-worker-turn-start.js";
import { ContinueFailedTurn } from "./ops/continue-failed-turn.js";
import {
	ActivateDeferredProcess,
	ParkDeferredProcessActivationFailure,
} from "./ops/deferred-process-activation.js";
import { ExecuteAction } from "./ops/execute-action.js";
import {
	AbortTurn,
	ParkProcess,
	QueueInputs,
	StartProcess,
	UpdateProductRefs,
	UpdateSemanticRefs,
} from "./ops/lifecycle-ops.js";
import { ApplyProcessObservation, observationSuperseded } from "./ops/process-observation.js";
import { RetryFailedTurn } from "./ops/retry-failed-turn.js";
import { AutomaticRetryStartup, RetryStartup } from "./ops/retry-startup.js";
import { TurnFailed } from "./ops/turn-failed.js";
import { TurnOutcome } from "./ops/turn-outcome.js";
import { RetryTurnWait } from "./ops/turn-wait.js";
import { WorkerFailure } from "./ops/worker-failure.js";
import { createEngineRunner } from "./runner.js";
import { pendingTurnWait, turnWaitPredicate } from "./turn-wait-state.js";
import type { EngineResult, ProcessEngine, ProcessEngineDeps } from "./types.js";

/** @internal */
export function createProcessEngine(deps: ProcessEngineDeps): ProcessEngine {
	const run = createEngineRunner(deps);
	const attentionDeps = () => ({
		...deps,
		processActionRegistry: deps.getProcessActionRegistry?.(),
	});
	const maybeBroadcastActionRequiredToast = <T>(result: EngineResult<T>): EngineResult<T> => {
		if (!result.turnSelectionChange || result.process?.lifecycleStatus !== "waiting") {
			return result;
		}
		broadcastProcessAttentionToast(attentionDeps(), {
			process: result.process,
			kind: "action_required",
		});
		return result;
	};
	const maybeBroadcastErrorAttentionToast = <T>(
		result: EngineResult<T>,
		input: { errorCode?: string | null } = {},
	): EngineResult<T> => {
		if (result.process?.lifecycleStatus !== "error") {
			return result;
		}
		broadcastProcessAttentionToast(attentionDeps(), {
			process: result.process,
			kind: "error",
			errorCode: input.errorCode,
		});
		return result;
	};

	const engine: ProcessEngine = {
		run,
		applyProcessObservation(instanceId, input) {
			return run(ApplyProcessObservation, { instanceId, ...input });
		},

		getDeferredProcessActivationSnapshots({ instanceId, processId, projectKey }) {
			const processes = instanceId
				? [deps.processes.getById(instanceId)].filter((process) => process !== null)
				: deps.processes.listAll().filter((process) => process.processId === processId);
			if (instanceId && processes.length === 0) return { outcome: "process_not_found" };
			const snapshots = processes.flatMap((process) => {
				const project = deps.projects.getByInstanceAndKey(process.id, projectKey);
				return project
					? [
							{
								instanceId: process.id,
								processId: process.processId,
								lifecycleStatus: process.lifecycleStatus,
								selectedTurnId: process.selectedTurnId,
								title: process.title,
								paramsJson: process.paramsJson,
								processMetadata: process.metadata,
								projectId: project.id,
								projectKey: project.key,
								repoLocator: project.repoLocator,
								baseBranch: project.baseBranch,
								workBranch: project.workBranch,
								projectMetadata: project.metadata,
							},
						]
					: [];
			});
			return instanceId && snapshots.length === 0
				? { outcome: "project_not_found" }
				: { outcome: "ready", snapshots };
		},

		activateDeferredProcess(instanceId, prepared) {
			return run(ActivateDeferredProcess, { instanceId, prepared });
		},

		parkDeferredProcessActivationFailure(instanceId, failure) {
			return run(ParkDeferredProcessActivationFailure, { instanceId, failure });
		},

		startProcess(instanceId, startTurnId, opts) {
			return run(StartProcess, { instanceId, startTurnId, ...opts });
		},

		abortProcess(instanceId, opts) {
			return run(AbortProcess, { instanceId, ...opts });
		},

		abortTurn(instanceId, opts) {
			return run(AbortTurn, {
				instanceId,
				reason: opts?.reason ?? "operator",
				...(opts?.actor ? { actor: opts.actor } : {}),
			});
		},

		async retryProcess(instanceId, opts) {
			const process = deps.processes.getById(instanceId);
			if (process && pendingTurnWait(process)?.status === "error")
				return run(RetryTurnWait, { instanceId, ...opts });
			const current = process?.currentExecution;
			const start = current?.kind === "worker_start" ? deps.turnStarts.getById(current.id) : null;
			if (start?.state.kind === "preparation_failed" || start?.state.kind === "bootstrap_failed") {
				// RetryStartup fences this ID and lifecycle state under the process lock.
				// A worker that never accepted its turn has no failed turn record to retry.
				const result = await run(RetryStartup, {
					instanceId,
					startRecordId: start.id,
					...opts,
				});
				return { ...result, data: undefined };
			}
			return run(RetryFailedTurn, { instanceId, ...opts });
		},

		retryFailedTurnAutomatically(instanceId, automatic) {
			return run(RetryFailedTurn, { instanceId, automatic });
		},

		retryStartup(instanceId, startRecordId, opts) {
			return run(RetryStartup, { instanceId, startRecordId, ...opts });
		},
		async retryStartupAutomatically(instanceId, startRecordId, opts) {
			let observation = opts?.observation;
			if (observation && turnWaitPredicate(deps.processGraphs, observation.expected)) {
				// Read outside the lock. The operation checks this snapshot and its
				// deadline again under the lock before reserving the retry.
				const process = deps.processes.getById(instanceId);
				if (!process || observationSuperseded({ deps, process }, observation))
					return { ok: false, code: "observation_superseded", message: "The observation is stale" };
				const projects = deps.projects.listByInstance(instanceId);
				observation = { ...observation, projectsJson: JSON.stringify(projects) };
				if (!(await deps.checkRetryReadiness?.(process, projects)))
					return {
						ok: false,
						code: "turn_not_ready",
						message: "Retry readiness was not confirmed",
					};
			}
			const result = await run(AutomaticRetryStartup, {
				instanceId,
				startRecordId,
				...opts,
				observation,
			});
			if (!result.ok || result.data.status !== "retried") return result;
			const current = deps.processes.getById(instanceId)?.currentExecution;
			const start = current?.kind === "worker_start" ? deps.turnStarts.getById(current.id) : null;
			if (
				start &&
				(start.state.kind === "preparation_failed" || start.state.kind === "bootstrap_failed")
			)
				return { ...result, data: automaticStartupRecovery(start, startupRetryState(start, [])) };
			return result;
		},

		continueFailedTurn(instanceId, turnRecordId, options) {
			return run(ContinueFailedTurn, { instanceId, turnRecordId, options });
		},

		async parkProcessLifecycle(instanceId, payload) {
			const result = await run(ParkProcess, { instanceId, payload });
			return maybeBroadcastErrorAttentionToast(result);
		},

		async recordWorkerFailure(instanceId, payload) {
			const result = await run(WorkerFailure, { instanceId, payload });
			return maybeBroadcastErrorAttentionToast(result, { errorCode: payload.errorCode });
		},

		acceptWorkerTurnStart(instanceId, input, options) {
			return run(AcceptWorkerTurnStart, { instanceId, ...input, onRecorded: options?.onRecorded });
		},

		async recordTurnOutcome(instanceId, payload, options) {
			return maybeBroadcastActionRequiredToast(
				await run(TurnOutcome, { instanceId, payload, onRecorded: options?.onRecorded }),
			);
		},

		recordTurnFailed(instanceId, payload, options) {
			return run(TurnFailed, { instanceId, payload, onRecorded: options?.onRecorded });
		},

		updateSemanticEntryRefs(instanceId, patch) {
			return run(UpdateSemanticRefs, { instanceId, patch });
		},

		updateProductRefs(instanceId, patch) {
			return run(UpdateProductRefs, { instanceId, patch });
		},

		queueInputs(instanceId, queued, opts) {
			return run(QueueInputs, { instanceId, queued, opts });
		},

		async dispatchExternalTurnTrigger(instanceId, actionId, input) {
			const result = await engine.executeProcessAction(instanceId, actionId, input, {
				source: "external",
			});
			if (
				!result.ok &&
				(result.code === "action_not_found" || result.code === "action_not_visible")
			) {
				return { ok: true, process: null, data: { ignored: true } };
			}
			return result;
		},

		async executeProcessAction(instanceId, actionId, input, opts) {
			const result = maybeBroadcastActionRequiredToast(
				await run(ExecuteAction, { instanceId, actionId, input, opts }),
			);
			if (result.ok)
				return {
					ok: true,
					process: result.process,
					data: result.data,
					...(result.warningCode ? { warningCode: result.warningCode } : {}),
				};
			const { process, code, message: error } = result;
			return result.stage === "post_commit" && process
				? { ok: false, stage: "post_commit", process, error, code }
				: { ok: false, stage: "pre_commit", error, code };
		},
	};

	return engine;
}
