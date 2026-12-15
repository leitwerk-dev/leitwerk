import {
	type Actor,
	isWorkerOwnedTurnType,
	lifecycleStatusForSelectedTurnType,
	type MappedTurnItemRef,
	type ProcessInstance,
	type ProcessLifecycleStatus,
	type ProcessTurnRecord,
	type TransitionTrigger,
	type TurnId,
	type TurnStartRecord,
} from "@leitwerk-dev/domain";
import type { ServerProcessContext, ServerTransitionRequest } from "@leitwerk-dev/process-sdk";
import { generateId } from "../db/repo-helpers.js";
import { tryTransition } from "../domain-logic/process-state-machine.js";
import { getProcessTurnGraph, type ProcessGraphRegistry } from "../process-graph.js";

import {
	resolveProductTurnResultMarkdown,
	resolveSemanticTurnResultMarkdown,
	type TurnRecordMarkdownLookup,
} from "../turn-result-markdown.js";
import { type RejectedDecision, reject } from "./decision.js";
import { createDeferredExtensionEvent, type Mutation, type WorkerIntent } from "./mutation.js";
import { pendingTurnWait } from "./turn-wait-state.js";

type ProcessWorkerRequirementInput = Pick<ProcessInstance, "selectedTurnId" | "lifecycleStatus"> & {
	processId?: string | null;
	metadata?: ProcessInstance["metadata"];
	currentExecution?: ProcessInstance["currentExecution"];
};

export function selectedTurnRequiresWorker(
	processGraphs: ProcessGraphRegistry | undefined,
	process: ProcessWorkerRequirementInput,
): boolean {
	if (!process.selectedTurnId || process.lifecycleStatus !== "active") {
		return false;
	}
	if (pendingTurnWait({ metadata: process.metadata ?? null })) return false;
	const turn = process.processId
		? processGraphs?.get(process.processId)?.turns.get(process.selectedTurnId)?.definition
		: undefined;
	return turn ? isWorkerOwnedTurnType(turn.kind) : true;
}

/** Reserves a worker start without creating an attempt; acceptance creates the record. @internal */
export function reserveSelectedTurnStart(
	mutation: Mutation,
	turnId: string,
	turnType: "llm" | "automatic",
	iteration?: MappedTurnItemRef,
): void {
	const startId = generateId("tsr");
	const process = mutation.process;
	mutation.start = {
		id: startId,
		instanceId: process.id,
		turnId,
		turnType,
		proposedTurnRecordId: generateId("trn"),
		startKind: "selected_turn",
		recoveryTurnRecordId: null,
		continuation: null,
		state:
			turnType === "automatic"
				? { kind: "starting", start: { kind: "automatic" } }
				: {
						kind: "preparation_failed",
						requestedModelProfileId: process.selectedTurnModelProfileId ?? null,
						providerOptions: {},
						code: "model_required",
						safeSummary: "LLM start requires model preflight",
					},
		...(iteration ? { iteration } : {}),
	};
	mutation.patch.currentExecution = { kind: "worker_start", id: startId };
	if (
		turnType === "automatic" &&
		turnId === mutation.before.selectedTurnId &&
		mutation.before.lifecycleStatus === "active"
	)
		mutation.worker = { kind: "restart_worker" };
}

type TurnSelection = {
	fromTurnId?: TurnId | null;
	toTurnId: TurnId | null;
	trigger?: TransitionTrigger | string;
	lifecycleStatus?: ProcessLifecycleStatus;
	workerIntent?: WorkerIntent;
	actor?: Actor;
};

function invalidRestart() {
	return reject(
		"invalid_transition",
		"restart_worker requires a target selected turn that uses a worker",
	);
}

/** @internal */
export function selectTurn(
	mutation: Mutation,
	processGraphs: ProcessGraphRegistry,
	input: TurnSelection,
): RejectedDecision | undefined {
	const process = mutation.process;
	const { toTurnId, trigger, workerIntent } = input;
	if (input.fromTurnId !== undefined && input.fromTurnId !== process.selectedTurnId)
		return reject(
			"stale_turn",
			`Process selectedTurnId is '${process.selectedTurnId}', not '${input.fromTurnId}'`,
		);

	const target =
		toTurnId === null ? undefined : getProcessTurnGraph(processGraphs, process.processId, toTurnId);
	const lifecycleStatus =
		input.lifecycleStatus ??
		(target
			? lifecycleStatusForSelectedTurnType(target.turnType)
			: toTurnId === null
				? process.lifecycleStatus
				: "active");
	if (
		workerIntent?.kind === "restart_worker" &&
		!selectedTurnRequiresWorker(processGraphs, {
			processId: process.processId,
			selectedTurnId: toTurnId,
			lifecycleStatus,
		})
	)
		return invalidRestart();

	if (toTurnId === null) {
		if (!["discovered", "completed", "aborted"].includes(lifecycleStatus))
			return reject(
				"invalid_transition",
				"Clearing selectedTurnId requires lifecycleStatus discovered, completed, or aborted",
			);
	} else if (toTurnId !== process.selectedTurnId) {
		const transition = tryTransition(
			processGraphs,
			process.processId,
			process.selectedTurnId,
			trigger,
			toTurnId,
			process.lifecycleStatus,
		);
		if (!transition.ok) return reject(transition.code, transition.message);
	}

	mutation.worker = workerIntent;
	mutation.patch.selectedTurnId = toTurnId;
	mutation.patch.lifecycleStatus = lifecycleStatus;
	if (toTurnId && lifecycleStatus === "active") {
		if (target?.turnType === "llm" || target?.turnType === "automatic")
			reserveSelectedTurnStart(mutation, toTurnId, target.turnType);
	} else if (toTurnId === null || ["waiting", "completed", "aborted"].includes(lifecycleStatus)) {
		mutation.patch.currentExecution = null;
	}

	if (process.selectedTurnId !== toTurnId) {
		mutation.event(
			{
				eventType: "turn_selected",
				level: "info",
				message:
					toTurnId === null ? `Lifecycle moved to ${lifecycleStatus}` : `Selected turn ${toTurnId}`,
				data: {
					fromTurnId: process.selectedTurnId,
					toTurnId,
					fromLifecycleStatus: process.lifecycleStatus,
					toLifecycleStatus: lifecycleStatus,
					...(trigger !== undefined ? { trigger } : {}),
				},
			},
			input.actor,
		);
	}
}

export function applyTransition<TState = unknown>(
	mutation: Mutation,
	processGraphs: ProcessGraphRegistry,
	request: ServerTransitionRequest<TState>,
): RejectedDecision | undefined {
	const { turnId, lifecycleStatus, state, trigger } = request;
	const runtime = request.effect?.runtime;
	const workerIntent = runtime === "restart_worker" ? ({ kind: runtime } as const) : undefined;
	if (turnId !== undefined) {
		const failure = selectTurn(mutation, processGraphs, {
			toTurnId: turnId,
			trigger,
			lifecycleStatus,
			workerIntent,
		});
		if (failure) return failure;
	} else {
		const process = mutation.process;
		if (
			runtime === "restart_worker" &&
			!selectedTurnRequiresWorker(processGraphs, {
				processId: process.processId,
				selectedTurnId: process.selectedTurnId,
				lifecycleStatus: lifecycleStatus ?? process.lifecycleStatus,
			})
		)
			return invalidRestart();
		if (runtime) mutation.worker = workerIntent;
		if (lifecycleStatus !== undefined) mutation.patch.lifecycleStatus = lifecycleStatus;
	}
	if (state !== undefined) mutation.patch.stateJson = JSON.stringify(state);
}

/** Read the final target during commit. An empty mapped run can skip a provisional start. */
export function transitionStartReferences(mutation: Mutation): {
	targetStartId?: string;
	targetTurnRecordId?: string;
} {
	const start = mutation.start ?? pendingTurnWait(mutation.process)?.start;
	return start ? { targetStartId: start.id, targetTurnRecordId: start.proposedTurnRecordId } : {};
}

export function reserveRecoveryStart(
	mutation: Mutation,
	failedRun: ProcessTurnRecord,
	acceptedStart: TurnStartRecord,
	recovery:
		| { startKind: "retry"; turnType: "llm" | "automatic"; continuation: null }
		| {
				startKind: "continue";
				turnType: "llm";
				continuation: NonNullable<TurnStartRecord["continuation"]>;
		  },
): void {
	if (
		acceptedStart.state.kind !== "accepted" ||
		(recovery.startKind === "continue" && acceptedStart.state.start.kind !== "llm")
	) {
		throw new Error(
			recovery.startKind === "retry"
				? "Retry requires an accepted start"
				: "Continue requires an accepted LLM start",
		);
	}
	mutation.worker = { kind: "restart_worker" };
	const startId = generateId("tsr");
	const provenance = failedRun.modelSelectionProvenance ?? {
		kind: "inherited" as const,
		source: "legacy_persisted" as const,
	};
	mutation.start = {
		...recovery,
		id: startId,
		instanceId: mutation.before.id,
		turnId: failedRun.turnId,
		proposedTurnRecordId: generateId("trn"),
		recoveryTurnRecordId: failedRun.id,
		iteration: failedRun.iteration ?? null,
		state:
			recovery.turnType === "automatic"
				? { kind: "starting", start: { kind: "automatic" } }
				: {
						kind: "preparation_failed",
						requestedModelProfileId: failedRun.modelProfileId,
						providerOptions:
							acceptedStart.state.start.kind === "llm"
								? { ...acceptedStart.state.start.providerOptions }
								: {},
						code: "model_required",
						safeSummary: `Model selection is pending ${recovery.startKind} preparation`,
						modelSelectionProvenance: provenance,
					},
	};
	mutation.patch.selectedTurnId = failedRun.turnId;
	mutation.patch.lifecycleStatus = "active";
	mutation.patch.currentExecution = { kind: "worker_start", id: startId };
	if (failedRun.modelProfileId !== null) {
		mutation.patch.selectedTurnModelProfileId = failedRun.modelProfileId;
		mutation.patch.selectedTurnModelKind = provenance.kind;
		mutation.patch.selectedTurnModelSource = provenance.source;
	}
}

/** Both server actions and turn outcomes plan against one stable context. @internal */
export function createProcessPlan<TParams, TState>(
	mutation: Mutation,
	input: Pick<ServerProcessContext<TParams, TState>, "projects" | "params" | "state"> & {
		turnRecords: TurnRecordMarkdownLookup;
		processGraphs: ProcessGraphRegistry;
	},
	source: { kind: "action"; actor?: Actor } | { kind: "outcome" },
) {
	const { process } = mutation;
	let transition: ServerTransitionRequest<TState> | undefined;
	let lifecycleStatus: ProcessLifecycleStatus | undefined;
	let invalidInput: RejectedDecision | undefined;
	const context: ServerProcessContext<TParams, TState> = {
		process,
		projects: input.projects,
		params: input.params,
		state: input.state,
		async transition(next) {
			transition = next;
		},
		emitEvent(eventType, data) {
			const event = createDeferredExtensionEvent(process.id, eventType, data);
			mutation.extensionEvents.push(event);
			if (source.kind === "outcome") {
				mutation.write(({ repos }) => {
					repos.events.create({ instanceId: process.id, eventType, data: { ...event.payload } });
				});
			}
		},
		readSemanticTurnResultMarkdown(ref) {
			return resolveSemanticTurnResultMarkdown({
				process,
				semanticEntryRefKey: ref,
				turnRecords: input.turnRecords,
				required: false,
			});
		},
		readProductTurnResultMarkdown(productName) {
			return resolveProductTurnResultMarkdown({
				process,
				productName,
				turnRecords: input.turnRecords,
				required: false,
			});
		},
		queueInput({ source: origin, kind, target, bodyMarkdown }) {
			invalidInput ??= mutation.queue(
				[{ source: origin, kind, target: target ?? null, bodyMarkdown }],
				source.kind === "action" ? source.actor : undefined,
			);
		},
		applyLifecycleEffects({ processPatch, broadcasts }) {
			const { lifecycleStatus: status, ...patch } = processPatch ?? {};
			if (status !== undefined) lifecycleStatus = status;
			mutation.effects({ processPatch: patch, broadcasts });
		},
	};
	return {
		context,
		finish() {
			if (invalidInput) return reject("invalid_process_state", invalidInput.message);
			if (transition) {
				const failure = applyTransition(mutation, input.processGraphs, transition);
				if (failure) return failure;
			}
			// A route that leaves the lifecycle unchanged must preserve an authored wait.
			if (
				lifecycleStatus !== undefined &&
				mutation.process.lifecycleStatus === process.lifecycleStatus
			) {
				mutation.patch.lifecycleStatus = lifecycleStatus;
				if (lifecycleStatus !== "active" && mutation.start) {
					mutation.start = undefined;
					mutation.patch.currentExecution = null;
					mutation.worker = undefined;
				}
			}
		},
	};
}
