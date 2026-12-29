import { type Actor, type ProcessInput, SYSTEM_ACTOR, type TurnId } from "@leitwerk-dev/domain";
import type { WaitingProcessRestart } from "@leitwerk-dev/process-sdk";
import type {
	ProcessModelConfigPatch,
	ProcessModelConfigResponseBody,
} from "@leitwerk-dev/protocol/http-contracts";
import { isQueuedInputBlockedByScheduledAction } from "../../domain-logic/scheduled-action-lock.js";
import { resolveCurrentExecutionTurnRecordId } from "../../process-execution.js";
import type { QueuedProcessInput } from "../../process-input-dispatch.js";
import { prepareProcessModelConfig } from "../../process-model-config.js";
import {
	mergeProductRefPatchIntoStateJson,
	type ProcessProductRefPatch,
} from "../../product-ref-state.js";
import {
	mergeSemanticEntryRefPatchIntoStateJson as applySemanticEntryRefPatch,
	type ProcessSemanticEntryRefPatch,
} from "../../semantic-entry-ref-state.js";
import { accept, type OperationSpec, reject } from "../decision.js";
import { Mutation } from "../mutation.js";
import { selectTurn } from "../transitions.js";
import type { ParkProcessLifecyclePayload } from "../types.js";
import { failTurn } from "./turn-failed.js";

export interface StartProcessInput {
	instanceId: string;
	startTurnId: TurnId;
	actor?: Actor;
	onlyIfUnstarted?: boolean;
	restart?: WaitingProcessRestart;
}

export const StartProcess: OperationSpec<StartProcessInput> = {
	kind: "start_process",
	decide(ctx, input) {
		const restart = input.restart;
		if (
			restart &&
			(ctx.process.lifecycleStatus !== "waiting" ||
				ctx.process.currentExecution !== null ||
				ctx.process.selectedTurnId !== restart.expected.turnId ||
				ctx.process.paramsJson !== restart.expected.paramsJson ||
				ctx.process.stateJson !== restart.expected.stateJson)
		) {
			return reject("restart_superseded", "The captured waiting process has changed");
		}
		if (restart && ctx.deps.isNewTurnBlocked?.(input.instanceId)) {
			return reject("session_transfer_in_progress", "A local session transfer is in progress");
		}
		const project = restart?.project
			? ctx.deps.projects.getByInstanceAndKey(input.instanceId, restart.project.key)
			: null;
		if (
			restart?.project &&
			(!project || project.baseBranch !== restart.project.expectedBaseBranch)
		) {
			return reject("restart_superseded", "The captured process repository has changed");
		}
		if (restart) JSON.parse(restart.stateJson);
		if (
			input.onlyIfUnstarted &&
			(ctx.process.lifecycleStatus !== "discovered" ||
				ctx.process.selectedTurnId !== null ||
				ctx.process.currentExecution !== null)
		) {
			return accept();
		}
		const mutation = new Mutation(ctx.process);
		const failure = selectTurn(mutation, ctx.deps.processGraphs, {
			toTurnId: input.startTurnId,
			trigger: "start",
			actor: input.actor ?? SYSTEM_ACTOR,
		});
		if (failure) return failure;
		if (restart) {
			mutation.patch.stateJson = restart.stateJson;
			if (project && restart.project) {
				const { baseBranch } = restart.project;
				mutation.write((tx) => {
					tx.updateProject(project.id, { baseBranch });
				});
			}
		}
		return accept({ mutation });
	},
};

export interface AbortTurnInput {
	instanceId: string;
	reason: string;
	actor?: Actor;
}

export const AbortTurn: OperationSpec<AbortTurnInput> = {
	kind: "abort_turn",
	decide(ctx, input) {
		// Validate supervisor availability before lifecycle/turn state so the failure
		// precedence matches the pre-engine route contract (supervisor 503 outranks
		// invalid-state 400 when both conditions hold).
		const supervisor = ctx.deps.getSupervisor();
		if (!supervisor) {
			return reject("worker_supervisor_unavailable", "Worker supervisor is not available");
		}
		if (ctx.process.lifecycleStatus !== "active") {
			return reject(
				"invalid_transition",
				"Only an active process with a running turn can be stopped",
			);
		}
		const activeTurnRecordId = resolveCurrentExecutionTurnRecordId(
			ctx.process,
			ctx.deps.turnStarts,
		);
		const currentTurnRecord = activeTurnRecordId
			? ctx.deps.turnRecords.getById(activeTurnRecordId)
			: null;
		if (currentTurnRecord?.status !== "running" || currentTurnRecord.turnType !== "llm") {
			return reject("invalid_transition", "This process has no running LLM turn to stop");
		}
		const milestone = ctx.deps.events.latestByTurnRecordEventType(
			ctx.process.id,
			currentTurnRecord.id,
			"turn.completion_recorded",
		);
		if (!milestone && !supervisor.getWorker(ctx.process.id)) {
			return reject("worker_unavailable", "No active worker is available to stop this turn");
		}

		const actor = input.actor ?? SYSTEM_ACTOR;
		const mutation = new Mutation(ctx.process);
		if (milestone) {
			failTurn(mutation, currentTurnRecord, {
				instanceId: ctx.process.id,
				turnRecordId: currentTurnRecord.id,
				turnId: currentTurnRecord.turnId,
				turnType: "llm",
				pathType: currentTurnRecord.pathType,
				errorSummary: "Saving the completed result was stopped by an operator.",
				resultPiEntryId:
					typeof milestone.data.resultPiEntryId === "string"
						? milestone.data.resultPiEntryId
						: null,
			});
			mutation.worker = { kind: "stop_with_reason", reason: "operator_stopped_persistence" };
		} else mutation.worker = { kind: "abort_turn", reason: input.reason };
		if (
			milestone ||
			ctx.deps.events.latestByTurnRecordEventType(
				ctx.process.id,
				currentTurnRecord.id,
				"recovery.scheduled",
			)
		)
			mutation.event(
				{
					eventType: "recovery.cancelled",
					level: "info",
					message: "Automatic recovery stopped",
					data: { turnRecordId: currentTurnRecord.id, reason: input.reason },
				},
				actor,
			);
		mutation.event({
			eventType: "turn_abort_requested",
			level: "info",
			message: "Turn abort requested",
			data: {
				turnRecordId: currentTurnRecord.id,
				turnId: currentTurnRecord.turnId,
				reason: input.reason,
				actor,
			},
		});
		return accept({ mutation });
	},
};

/** @internal */
export function parkProcess(
	mutation: Mutation,
	{ reason, errorClass }: ParkProcessLifecyclePayload,
	workerFailure?: { errorCode: string; turnRecordId?: string },
) {
	const { selectedTurnId, lifecycleStatus } = mutation.before;
	mutation.worker = {
		kind: "stop_with_reason",
		reason: workerFailure
			? `worker_failed:${workerFailure.errorCode}`
			: `lifecycle_parked:${selectedTurnId ?? lifecycleStatus}`,
	};
	mutation.patch.lifecycleStatus = "error";
	mutation.event({
		eventType: "lifecycle_parked",
		level: "warn",
		message: reason ? `Lifecycle parked with error: ${reason}` : "Lifecycle parked with error",
		data: { selectedTurnId, reason, errorClass, ...workerFailure },
	});
}

export interface ParkProcessInput {
	instanceId: string;
	payload: ParkProcessLifecyclePayload;
}

export const ParkProcess: OperationSpec<ParkProcessInput> = {
	kind: "park_process",
	decide(ctx, input) {
		const selected = input.payload.selectedTurnId;
		if (selected != null && selected !== ctx.process.selectedTurnId)
			return reject(
				"stale_turn",
				`Process selectedTurnId is '${ctx.process.selectedTurnId}', not '${selected}'`,
			);
		const mutation = new Mutation(ctx.process);
		parkProcess(mutation, input.payload);
		return accept({ mutation });
	},
};

export interface QueueInputsInput {
	instanceId: string;
	queued: readonly QueuedProcessInput[];
	opts?: { dispatchErrorMessage?: string; actor?: Actor };
}

export const QueueInputs: OperationSpec<QueueInputsInput, ProcessInput[]> = {
	kind: "queue_inputs",
	dispatchErrorMessage: (input) => input.opts?.dispatchErrorMessage,
	decide(ctx, input) {
		const scheduledAction = ctx.deps.futureExecutions.getScheduledActionByInstance(
			input.instanceId,
		);
		if (isQueuedInputBlockedByScheduledAction({ scheduledAction, queuedInputs: input.queued })) {
			return reject(
				"scheduled_action_locked",
				"This process is locked until the scheduled action runs or is canceled",
			);
		}
		const mutation = new Mutation(ctx.process);
		const failure = mutation.queue(input.queued, input.opts?.actor);
		return failure ?? accept({ mutation, data: mutation.persistedInputs });
	},
};

/** @internal */
export const UpdateModelConfig: OperationSpec<
	{
		instanceId: string;
		patch: ProcessModelConfigPatch;
		actor: Actor;
	},
	ProcessModelConfigResponseBody
> = {
	kind: "update_model_config",
	decide(ctx, input) {
		let prepared: ReturnType<typeof prepareProcessModelConfig>;
		try {
			prepared = prepareProcessModelConfig({
				process: ctx.process,
				patch: input.patch,
				policy: ctx.deps.processModelPolicy,
				availability: ctx.deps.getModelAvailabilitySnapshot(),
			});
		} catch (error) {
			return reject(
				"invalid_model_config",
				error instanceof Error ? error.message : "Invalid model configuration",
			);
		}
		const mutation = new Mutation(ctx.process);
		mutation.patch = prepared.settings;
		mutation.event({
			eventType: "model_configuration_changed",
			level: "info",
			message: "Model defaults updated for future executions",
			data: {
				actor: input.actor,
				patch: input.patch,
				previous: {
					defaultModelProfileId: ctx.process.defaultModelProfileId,
					turnConfigsJson: ctx.process.turnConfigsJson,
				},
				settings: prepared.settings,
			},
		});
		return accept({ mutation, data: { modelConfiguration: prepared.modelConfiguration } });
	},
};

export interface UpdateProductRefsInput {
	instanceId: string;
	patch: ProcessProductRefPatch;
}

export const UpdateProductRefs: OperationSpec<UpdateProductRefsInput> = {
	kind: "update_product_refs",
	decide(ctx, input) {
		const nextStateJson = mergeProductRefPatchIntoStateJson(ctx.process.stateJson, input.patch);
		const mutation = new Mutation(ctx.process);
		if (nextStateJson !== null) mutation.patch.stateJson = nextStateJson;
		return accept({ mutation });
	},
};

export interface UpdateSemanticRefsInput {
	instanceId: string;
	patch: ProcessSemanticEntryRefPatch;
}

export const UpdateSemanticRefs: OperationSpec<UpdateSemanticRefsInput> = {
	kind: "update_semantic_refs",
	decide(ctx, input) {
		const nextStateJson = applySemanticEntryRefPatch(ctx.process.stateJson, input.patch);
		const mutation = new Mutation(ctx.process);
		if (nextStateJson !== null) mutation.patch.stateJson = nextStateJson;
		return accept({ mutation });
	},
};
