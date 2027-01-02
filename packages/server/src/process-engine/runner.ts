import type { ProcessInstance } from "@leitwerk-dev/domain";
import { createNotifications } from "../post-commit.js";
import { buildInputQueuedFrames, dispatchProcessInputs } from "../process-input-dispatch.js";
import {
	createProcessOperationCoordinator,
	type ProcessOperationCoordinator,
} from "../process-operation-coordinator.js";
import type { WorkerSupervisor } from "../supervisor/worker-supervisor.js";
import { type OperationSpec, type RejectedDecision, reject } from "./decision.js";
import { logProcessEngineError, publicEngineFailureMessage } from "./internal-failures.js";
import {
	commitMutation,
	type DeferredEffects,
	type DeferredProcessExtensionEvent,
	Mutation,
	type WorkerIntent,
} from "./mutation.js";
import { prepareMutation } from "./preparation.js";
import { selectedTurnRequiresWorker } from "./transitions.js";
import type { EngineFailure, EngineResult, EngineSuccess, ProcessEngineDeps } from "./types.js";

// A committed restart can overtake an earlier graceful shutdown. Serialize worker
// changes separately from the durable lock, preempting that shutdown on restart.
const workerOperations = new WeakMap<WorkerSupervisor, ProcessOperationCoordinator>();

// An extension listener may have committed a retry while notifications were in flight.
function stillCurrent(deps: ProcessEngineDeps, process: ProcessInstance) {
	const current = deps.processes.getById(process.id);
	return (
		current?.selectedTurnId === process.selectedTurnId &&
		current.lifecycleStatus === process.lifecycleStatus &&
		current.currentExecution?.id === process.currentExecution?.id
	);
}

async function reconcileWorker(
	deps: ProcessEngineDeps,
	process: ProcessInstance,
	intent?: WorkerIntent,
) {
	const supervisor = deps.getSupervisor();
	if (!supervisor) {
		if (intent?.kind === "abort_turn" || intent?.kind === "restart_worker")
			throw new Error("worker supervisor not available");
		return false;
	}
	let operations = workerOperations.get(supervisor);
	if (!operations) {
		operations = createProcessOperationCoordinator();
		workerOperations.set(supervisor, operations);
	}
	const { id } = process;
	const restart = intent?.kind === "restart_worker";
	return operations.runExclusive(
		id,
		async () => {
			if (!stillCurrent(deps, process)) return false;
			if (intent?.kind === "stop_with_reason") {
				await supervisor.stopWorker(id, intent.reason);
				return false;
			}
			const worker = supervisor.getWorker(id);
			if (intent?.kind === "abort_turn") {
				if (!worker) throw new Error("no active worker available");
				supervisor.abortTurn(id, intent.reason);
				return false;
			}
			if (worker) {
				const reason = restart
					? "restart_worker"
					: (process.selectedTurnId ?? process.lifecycleStatus);
				await supervisor.stopWorker(id, `turn_changed:${reason}`);
				if (!stillCurrent(deps, process)) return false;
			}
			if (!restart && !selectedTurnRequiresWorker(deps.processGraphs, process)) return false;
			await supervisor.spawnWorker(id);
			return true;
		},
		restart
			? () => {
					if (stillCurrent(deps, process)) supervisor.getWorker(id)?.kill("SIGKILL");
				}
			: undefined,
	);
}

async function dispatch<Input extends { instanceId: string }, Data>(
	deps: ProcessEngineDeps,
	{ process, turnSelectionChange }: EngineSuccess<Data>,
	{ frames, events, inputs, worker, afterInputs }: DeferredEffects,
	log: (code: string, err: unknown) => void,
	operation: OperationSpec<Input, Data>,
	input: Input,
) {
	const notifications = createNotifications(deps.broadcaster, log);
	const emit = (event: DeferredProcessExtensionEvent) =>
		notifications.attempt("extension_event_failed", () =>
			deps.extensionHost?.emit(event.type, event.payload),
		);
	for (const frame of frames) await notifications.broadcast(frame);
	let started = false;
	try {
		// Selection changes reconcile before notifying extensions. Explicit worker
		// requests run after input frames, so subscribers see the durable queue first.
		if (!worker && turnSelectionChange) started = await reconcileWorker(deps, process);
		for (const event of events) await emit(event);
		for (const frame of buildInputQueuedFrames(process.id, inputs))
			await notifications.broadcast(frame);
		if (worker) started = await reconcileWorker(deps, process, worker);
	} catch (error) {
		log("worker_reconcile_failed", error);
		return {
			code: "worker_reconcile_failed",
			message:
				operation.reconcileErrorMessage ?? "Failed to reconcile worker for selected-turn change",
		};
	}
	// A newly spawned worker reads the persisted queue during startup.
	if (inputs.length && !started && stillCurrent(deps, process)) {
		try {
			// A later commit can finish its hooks first. Replay pending rows in sequence;
			// the worker deduplicates by input ID and ignores consumed sequences.
			await dispatchProcessInputs(
				{ supervisor: deps.getSupervisor() },
				process.id,
				deps.inputs.listUnconsumed(process.id),
				{
					spawnIfMissing: selectedTurnRequiresWorker(deps.processGraphs, process),
				},
			);
		} catch (error) {
			log("input_dispatch_failed", error);
			return {
				code: "input_dispatch_failed",
				message:
					operation.dispatchErrorMessage?.(input) ??
					"Failed to deliver queued inputs to the worker",
			};
		}
	}
	for (const event of afterInputs) await emit(event);
	const reaction = notifications.result;
	if (!reaction.ok) {
		if (operation.reportBestEffortFailures?.(input))
			return { code: "post_commit_failed", message: reaction.message };
		return { warningCode: reaction.code };
	}
}

function preCommitFailure<Data>(
	failure: RejectedDecision<Data>,
	process?: ProcessInstance,
): EngineFailure<Data> {
	return {
		...failure,
		stage: "pre_commit",
		message: publicEngineFailureMessage({ ...failure, stage: "pre_commit" }),
		...(process ? { process } : {}),
	};
}

export function createEngineRunner(deps: ProcessEngineDeps) {
	return async function run<Input extends { instanceId: string }, Data>(
		operation: OperationSpec<Input, Data>,
		input: NoInfer<Input>,
	): Promise<EngineResult<Data>> {
		// Track the whole operation, including post-commit work outside the lifecycle lock.
		using _work = deps.reload?.pending.begin();
		const { instanceId } = input;
		const context = { instanceId, operationKind: operation.kind };
		const outcome = await deps.processOperations.runExclusive(
			instanceId,
			async (): Promise<
				EngineFailure<Data> | { ok: true; result: EngineSuccess<Data>; effects: DeferredEffects }
			> => {
				const before = deps.processes.getById(instanceId);
				if (!before) return preCommitFailure(reject("process_not_found", "Process not found"));
				if (operation.admission === "new_turn" && deps.reload?.paused)
					return preCommitFailure(reject("server_reloading", "Server is reloading"), before);
				if (operation.admission === "new_turn" && deps.isNewTurnBlocked?.(instanceId))
					return preCommitFailure(
						reject(
							"session_transfer_in_progress",
							"A local session transfer is waiting for a stable process snapshot",
						),
						before,
					);

				let code = "operation_failed";
				try {
					const decision = await operation.decide({ deps, instanceId, process: before }, input);
					if (!decision.ok) return preCommitFailure(decision, before);
					code = "record_failed";
					const mutation = decision.mutation ?? new Mutation(before);
					if (mutation.before.id !== instanceId)
						throw new Error("Cannot commit a mutation for a different process");
					const failure = await prepareMutation(deps, mutation, decision.metadata);
					if (failure) return preCommitFailure(failure, before);
					const { process, effects } = commitMutation(deps, mutation);
					const result: EngineSuccess<Data> = { ok: true, process, data: decision.data };
					if (
						before.selectedTurnId !== process.selectedTurnId ||
						before.lifecycleStatus !== process.lifecycleStatus
					) {
						result.turnSelectionChange = {
							fromTurnId: before.selectedTurnId,
							toTurnId: process.selectedTurnId,
							fromLifecycleStatus: before.lifecycleStatus,
							toLifecycleStatus: process.lifecycleStatus,
						};
					}
					return { ok: true, result, effects };
				} catch (err) {
					logProcessEngineError(deps.logger, { ...context, stage: "pre_commit", code, err });
					return preCommitFailure(reject(code, ""), before);
				}
			},
		);
		if (!outcome.ok) return outcome;
		// ADR-023: release the lock before acknowledging the worker or calling any handlers.
		const { result, effects } = outcome;
		const log = (code: string, err: unknown) =>
			logProcessEngineError(deps.logger, { ...context, stage: "post_commit", code, err });
		const failed = ({ code, message }: { code: string; message: string }): EngineFailure<Data> => ({
			...result,
			ok: false,
			stage: "post_commit",
			code,
			message: publicEngineFailureMessage({ code, message, stage: "post_commit" }),
		});
		try {
			operation.afterRecord?.(input, result.data);
		} catch (err) {
			log("after_record_callback_failed", err);
		}
		try {
			await deps.afterRecord?.(result.process);
			const reaction = await dispatch(deps, result, effects, log, operation, input);
			if (reaction?.code) return failed(reaction);
			for (const hook of deps.afterSuccessHooks ?? []) await hook(instanceId);
			return reaction ? { ...result, warningCode: reaction.warningCode } : result;
		} catch (err) {
			log("post_commit_failed", err);
			return failed({ code: "post_commit_failed", message: "" });
		}
	};
}
