import {
	type Actor,
	type ProcessInput,
	type ProcessInstance,
	SYSTEM_ACTOR,
	type TurnId,
} from "@leitwerk-dev/domain";
import type { WaitingProcessRestart } from "@leitwerk-dev/process-sdk";
import type {
	ProcessModelConfigPatch,
	ProcessModelConfigResponseBody,
} from "@leitwerk-dev/protocol/http-contracts";
import { isQueuedInputBlockedByScheduledAction } from "../../domain-logic/scheduled-action-lock.js";
import { resolveCurrentExecutionTurnRecordId } from "../../process-execution.js";
import {
	type QueuedProcessInput,
	validateQueuedProcessInput,
} from "../../process-input-dispatch.js";
import { prepareProcessModelConfig } from "../../process-model-config.js";
import {
	mergeProductRefPatchIntoStateJson,
	type ProcessProductRefPatch,
} from "../../product-ref-state.js";
import {
	mergeSemanticEntryRefPatchIntoStateJson as applySemanticEntryRefPatch,
	type ProcessSemanticEntryRefPatch,
} from "../../semantic-entry-ref-state.js";
import { accept, noWrites, reject } from "../decision.js";
import { defineOperation } from "../operation.js";
import { buildTurnSelectionWrites } from "../transitions.js";
import type { ParkProcessLifecyclePayload } from "../types.js";
import {
	appendProcessEvent,
	applyProcessPatchField,
	createWrites,
	stampActorOnEvents,
	type WriteBuildResult,
} from "../writes.js";

export interface StartProcessInput {
	instanceId: string;
	startTurnId: TurnId;
	actor?: Actor;
	onlyIfUnstarted?: boolean;
	restart?: WaitingProcessRestart;
}

export const StartProcess = defineOperation<"start_process", StartProcessInput, void>({
	kind: "start_process",
	label: "Start process",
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
			return noWrites();
		}
		const writes = buildTurnSelectionWrites(ctx.deps.processGraphs, ctx.process, {
			fromTurnId: ctx.process.selectedTurnId,
			toTurnId: input.startTurnId,
			trigger: "start",
		});
		if ("ok" in writes) return writes;
		if (restart) {
			applyProcessPatchField(writes, ctx.process, "stateJson", restart.stateJson);
			if (project && restart.project) {
				writes.projectWrite = { id: project.id, input: { baseBranch: restart.project.baseBranch } };
			}
		}
		stampActorOnEvents(writes, input.actor, "turn_selected");
		return accept({ writes });
	},
});

export interface AbortTurnInput {
	instanceId: string;
	reason: string;
	actor?: Actor;
}

export const AbortTurn = defineOperation<"abort_turn", AbortTurnInput, void>({
	kind: "abort_turn",
	label: "Abort running turn",
	async decide(ctx, input) {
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
		if (!supervisor.getWorker(ctx.process.id)) {
			return reject("worker_unavailable", "No active worker is available to stop this turn");
		}

		const actor = input.actor ?? SYSTEM_ACTOR;
		const writes = createWrites({ workerIntent: { kind: "abort_turn", reason: input.reason } });
		appendProcessEvent(writes, ctx.process, {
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
		return accept({ writes });
	},
});

/** @internal */
interface ParkProcessWritesOptions {
	/** @internal */
	allowInactiveLifecycle?: boolean;
}

/** @internal */
export function buildParkProcessWrites(
	process: ProcessInstance,
	payload: ParkProcessLifecyclePayload,
	opts: ParkProcessWritesOptions = {},
): WriteBuildResult {
	if (
		payload.selectedTurnId !== undefined &&
		payload.selectedTurnId !== null &&
		payload.selectedTurnId !== process.selectedTurnId
	) {
		return {
			ok: false,
			code: "stale_turn",
			message: `Process selectedTurnId is '${process.selectedTurnId}', not '${payload.selectedTurnId}'`,
		};
	}

	if (!opts.allowInactiveLifecycle && process.lifecycleStatus !== "active") {
		return {
			ok: false,
			code: "invalid_transition",
			message: `No lifecycle park transition from lifecycleStatus '${process.lifecycleStatus}'`,
		};
	}

	const writes = createWrites({
		workerIntent: {
			kind: "stop_with_reason",
			reason: `lifecycle_parked:${process.selectedTurnId ?? process.lifecycleStatus}`,
		},
	});
	applyProcessPatchField(writes, process, "lifecycleStatus", "error");
	appendProcessEvent(writes, process, {
		eventType: "lifecycle_parked",
		level: "warn",
		message: payload.reason
			? `Lifecycle parked with error: ${payload.reason}`
			: "Lifecycle parked with error",
		data: {
			selectedTurnId: process.selectedTurnId,
			reason: payload.reason,
			errorClass: payload.errorClass,
		},
	});

	return writes;
}

export interface ParkProcessInput {
	instanceId: string;
	payload: ParkProcessLifecyclePayload;
}

export const ParkProcess = defineOperation<"park_process", ParkProcessInput, void>({
	kind: "park_process",
	label: "Park process",
	decide(ctx, input) {
		const writes = buildParkProcessWrites(ctx.process, input.payload, {
			allowInactiveLifecycle: true,
		});
		return "ok" in writes ? writes : accept({ writes });
	},
});

export interface QueueInputsInput {
	instanceId: string;
	queued: QueuedProcessInput[];
	opts?: { dispatchErrorMessage?: string; actor?: Actor };
}

export const QueueInputs = defineOperation<"queue_inputs", QueueInputsInput, ProcessInput[]>({
	kind: "queue_inputs",
	label: "Queue inputs",
	messages: (input) => ({
		dispatchErrorMessage:
			input.opts?.dispatchErrorMessage ?? "Failed to deliver queued inputs to the worker",
	}),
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
		for (const queuedInput of input.queued) {
			const validationError = validateQueuedProcessInput(queuedInput);
			if (validationError) {
				return reject("invalid_process_input", validationError);
			}
		}
		// Stamp the resolved actor onto inputs that did not already carry one so the
		// durable queue records who steered/commented.
		const actor = input.opts?.actor;
		const queuedWithActor = actor
			? input.queued.map((queuedInput) =>
					queuedInput.actor ? queuedInput : { ...queuedInput, actor },
				)
			: input.queued;
		return accept<ProcessInput[]>({
			writes: { queuedInputs: queuedWithActor },
			data: [],
			deriveData: (record) => record.persistedInputs,
		});
	},
});

/** @internal */
export const UpdateModelConfig = defineOperation<
	"update_model_config",
	{
		instanceId: string;
		patch: ProcessModelConfigPatch;
		actor: Actor;
	},
	ProcessModelConfigResponseBody
>({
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
		const writes = createWrites();
		applyProcessPatchField(
			writes,
			ctx.process,
			"defaultModelProfileId",
			prepared.settings.defaultModelProfileId,
		);
		applyProcessPatchField(
			writes,
			ctx.process,
			"turnConfigsJson",
			prepared.settings.turnConfigsJson,
		);
		appendProcessEvent(writes, ctx.process, {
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
		return accept({ writes, data: { modelConfiguration: prepared.modelConfiguration } });
	},
});

export interface UpdateProductRefsInput {
	instanceId: string;
	patch: ProcessProductRefPatch;
}

export const UpdateProductRefs = defineOperation<
	"update_product_refs",
	UpdateProductRefsInput,
	void
>({
	kind: "update_product_refs",
	label: "Update product refs",
	decide(ctx, input) {
		const nextStateJson = mergeProductRefPatchIntoStateJson(ctx.process.stateJson, input.patch);
		if (nextStateJson === null) {
			return noWrites();
		}
		const writes = createWrites();
		applyProcessPatchField(writes, ctx.process, "stateJson", nextStateJson);
		return accept({ writes });
	},
});

export interface UpdateSemanticRefsInput {
	instanceId: string;
	patch: ProcessSemanticEntryRefPatch;
}

export const UpdateSemanticRefs = defineOperation<
	"update_semantic_refs",
	UpdateSemanticRefsInput,
	void
>({
	kind: "update_semantic_refs",
	label: "Update semantic refs",
	decide(ctx, input) {
		const nextStateJson = applySemanticEntryRefPatch(ctx.process.stateJson, input.patch);
		if (nextStateJson === null) {
			return noWrites();
		}
		const writes = createWrites();
		applyProcessPatchField(writes, ctx.process, "stateJson", nextStateJson);
		return accept({ writes });
	},
});
