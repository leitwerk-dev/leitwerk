import {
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
import type {
	ProcessLifecycleEffects,
	ServerProcessContext,
	ServerTransitionRequest,
} from "@leitwerk-dev/process-sdk";
import { generateId } from "../db/repo-helpers.js";
import { tryTransition } from "../domain-logic/process-state-machine.js";
import {
	createDeferredExtensionEvent,
	type DeferredProcessExtensionEvent,
} from "../effects/post-commit-effect.js";
import { getProcessTurnGraph, type ProcessGraphRegistry } from "../process-graph.js";
import type { QueuedProcessInput } from "../process-input-dispatch.js";
import {
	resolveProductTurnResultMarkdown,
	resolveSemanticTurnResultMarkdown,
	type TurnRecordMarkdownLookup,
} from "../turn-result-markdown.js";
import { pendingTurnWait } from "./turn-wait-state.js";
import {
	appendProcessEvent,
	applyProcessPatchField,
	createWrites,
	isWriteBuildFailure,
	type WorkerIntent,
	type WriteBuildResult,
	type Writes,
} from "./writes.js";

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
	writes: Writes,
	process: ProcessInstance,
	turnId: string,
	turnType: "llm" | "automatic",
	iteration?: MappedTurnItemRef,
): void {
	const startId = generateId("tsr");
	writes.turnStartWrites.push({
		kind: "create",
		input: {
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
		},
	});
	applyProcessPatchField(writes, process, "currentExecution", {
		kind: "worker_start",
		id: startId,
	});
	// Model preflight activates LLM starts before the worker can accept them.
	if (turnType === "llm") applyProcessPatchField(writes, process, "lifecycleStatus", "error");
}

/** @internal */
export interface TurnSelectionWritesInput {
	/** @internal */
	fromTurnId?: TurnId | null;
	/** @internal */
	toTurnId: TurnId | null;
	/** @internal */
	trigger?: TransitionTrigger | string;
	/** @internal */
	lifecycleStatus?: ProcessLifecycleStatus;
	/** @internal */
	workerIntent?: WorkerIntent;
	/** @internal */
	state?: unknown;
}

function deriveLifecycleStatusForSelectedTurn(
	processGraphs: ProcessGraphRegistry,
	processId: string,
	turnId: TurnId,
): ProcessLifecycleStatus {
	const turn = getProcessTurnGraph(processGraphs, processId, turnId);
	return turn ? lifecycleStatusForSelectedTurnType(turn.turnType) : "active";
}

/** @internal */
export function buildTurnSelectionWrites(
	processGraphs: ProcessGraphRegistry,
	process: ProcessInstance,
	input: TurnSelectionWritesInput,
): WriteBuildResult {
	if (input.fromTurnId !== undefined && input.fromTurnId !== process.selectedTurnId) {
		return {
			ok: false,
			code: "stale_turn",
			message: `Process selectedTurnId is '${process.selectedTurnId}', not '${input.fromTurnId}'`,
		};
	}

	const targetLifecycleStatus =
		input.lifecycleStatus ??
		(input.toTurnId === null
			? process.lifecycleStatus
			: deriveLifecycleStatusForSelectedTurn(processGraphs, process.processId, input.toTurnId));

	if (
		input.workerIntent?.kind === "restart_worker" &&
		!selectedTurnRequiresWorker(processGraphs, {
			processId: process.processId,
			selectedTurnId: input.toTurnId,
			lifecycleStatus: targetLifecycleStatus,
		})
	) {
		return {
			ok: false,
			code: "invalid_transition",
			message: "restart_worker requires a target selected turn that uses a worker",
		};
	}

	if (input.toTurnId === null) {
		if (
			targetLifecycleStatus !== "completed" &&
			targetLifecycleStatus !== "aborted" &&
			targetLifecycleStatus !== "discovered"
		) {
			return {
				ok: false,
				code: "invalid_transition",
				message:
					"Clearing selectedTurnId requires lifecycleStatus discovered, completed, or aborted",
			};
		}
	} else if (input.toTurnId !== process.selectedTurnId) {
		const transition = tryTransition(
			processGraphs,
			process.processId,
			process.selectedTurnId,
			input.trigger,
			input.toTurnId,
			process.lifecycleStatus,
		);
		if (!transition.ok) {
			return {
				ok: false,
				code: transition.code,
				message: transition.message,
			};
		}
	}

	const writes = createWrites({ workerIntent: input.workerIntent ?? { kind: "reconcile" } });
	applyProcessPatchField(writes, process, "selectedTurnId", input.toTurnId);
	applyProcessPatchField(writes, process, "lifecycleStatus", targetLifecycleStatus);
	// A worker-owned turn reserves its future record before a worker is allowed
	// to run. This deliberately creates no attempt/turn record.
	if (input.toTurnId && targetLifecycleStatus === "active") {
		const target = getProcessTurnGraph(processGraphs, process.processId, input.toTurnId);
		if (target?.turnType === "llm" || target?.turnType === "automatic") {
			reserveSelectedTurnStart(writes, process, input.toTurnId, target.turnType);
		}
	} else if (
		input.toTurnId === null ||
		targetLifecycleStatus === "waiting" ||
		targetLifecycleStatus === "completed" ||
		targetLifecycleStatus === "aborted"
	) {
		applyProcessPatchField(writes, process, "currentExecution", null);
	}

	if (process.selectedTurnId !== input.toTurnId) {
		appendProcessEvent(writes, process, {
			eventType: "turn_selected",
			level: "info",
			message:
				input.toTurnId === null
					? `Lifecycle moved to ${targetLifecycleStatus}`
					: `Selected turn ${input.toTurnId}`,
			data: {
				fromTurnId: process.selectedTurnId,
				toTurnId: input.toTurnId,
				fromLifecycleStatus: process.lifecycleStatus,
				toLifecycleStatus: targetLifecycleStatus,
				...(input.trigger !== undefined ? { trigger: input.trigger } : {}),
			},
		});
	}

	return writes;
}

export function buildServerTransitionWrites<TState = unknown>(
	processGraphs: ProcessGraphRegistry,
	process: ProcessInstance,
	request: ServerTransitionRequest<TState>,
): WriteBuildResult {
	const targetTurnId = request.turnId;
	const runtime = request.effect?.runtime;
	const workerIntent: WorkerIntent | undefined =
		runtime === "reconcile" || runtime === "restart_worker" ? { kind: runtime } : undefined;

	if (targetTurnId !== undefined) {
		const selectionWrites = buildTurnSelectionWrites(processGraphs, process, {
			fromTurnId: process.selectedTurnId,
			toTurnId: targetTurnId,
			trigger: request.trigger,
			lifecycleStatus: request.lifecycleStatus,
			workerIntent,
			state: request.state,
		});
		if (isWriteBuildFailure(selectionWrites)) {
			return selectionWrites;
		}
		if (request.state !== undefined) {
			applyProcessPatchField(selectionWrites, process, "stateJson", JSON.stringify(request.state));
		}
		return selectionWrites;
	}

	const stateWrites = createWrites();
	if (request.state !== undefined) {
		applyProcessPatchField(stateWrites, process, "stateJson", JSON.stringify(request.state));
	}

	if (
		runtime === "restart_worker" &&
		!selectedTurnRequiresWorker(processGraphs, {
			processId: process.processId,
			selectedTurnId: process.selectedTurnId,
			lifecycleStatus: request.lifecycleStatus ?? process.lifecycleStatus,
		})
	) {
		return {
			ok: false,
			code: "invalid_transition",
			message: "restart_worker requires a target selected turn that uses a worker",
		};
	}
	if (workerIntent) {
		stateWrites.workerIntent = workerIntent;
	}

	if (request.lifecycleStatus !== undefined) {
		applyProcessPatchField(stateWrites, process, "lifecycleStatus", request.lifecycleStatus);
	}

	return stateWrites;
}

/** Correlate a transition with the worker start it reserves, before worker acceptance. */
export function transitionStartReferences(writes: Writes): {
	targetStartId?: string;
	targetTurnRecordId?: string;
} {
	const start = writes.turnStartWrites.find((write) => write.kind === "create");
	return start
		? { targetStartId: start.input.id, targetTurnRecordId: start.input.proposedTurnRecordId }
		: {};
}

/** @internal */
export interface RecoveryStartWritesInput {
	/** @internal */
	process: ProcessInstance;
	/** @internal */
	failedRun: ProcessTurnRecord;
	/** @internal */
	acceptedStart: TurnStartRecord;
}

export function buildRecoveryStartWrites(
	{ process, failedRun, acceptedStart }: RecoveryStartWritesInput,
	recovery:
		| { startKind: "retry"; turnType: "llm" | "automatic"; continuation: null }
		| {
				startKind: "continue";
				turnType: "llm";
				continuation: NonNullable<TurnStartRecord["continuation"]>;
		  },
): Writes {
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
	const plan = createWrites({ workerIntent: { kind: "restart_worker" } });
	const startId = generateId("tsr");
	const provenance = failedRun.modelSelectionProvenance ?? {
		kind: "inherited" as const,
		source: "legacy_persisted" as const,
	};
	plan.turnStartWrites.push({
		kind: "create",
		input: {
			...recovery,
			id: startId,
			instanceId: process.id,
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
		},
	});
	applyProcessPatchField(plan, process, "selectedTurnId", failedRun.turnId);
	applyProcessPatchField(plan, process, "lifecycleStatus", "active");
	applyProcessPatchField(plan, process, "currentExecution", { kind: "worker_start", id: startId });
	if (failedRun.modelProfileId !== null) {
		applyProcessPatchField(plan, process, "selectedTurnModelProfileId", failedRun.modelProfileId);
		applyProcessPatchField(plan, process, "selectedTurnModelKind", provenance.kind);
		applyProcessPatchField(plan, process, "selectedTurnModelSource", provenance.source);
	}
	return plan;
}

export function createProcessPlanCollector<TParams, TState>(
	input: Pick<
		ServerProcessContext<TParams, TState>,
		"process" | "projects" | "params" | "state"
	> & {
		turnRecords: TurnRecordMarkdownLookup;
	},
) {
	const queuedInputs: QueuedProcessInput[] = [];
	const emittedEvents: DeferredProcessExtensionEvent[] = [];
	const lifecycleEffects: ProcessLifecycleEffects[] = [];
	let transitionRequest: ServerTransitionRequest<TState> | null = null;
	const context: ServerProcessContext<TParams, TState> = {
		process: input.process,
		projects: input.projects,
		params: input.params,
		state: input.state,
		async transition(next) {
			transitionRequest = next;
		},
		emitEvent(eventType, data) {
			emittedEvents.push(createDeferredExtensionEvent(input.process.id, eventType, data));
		},
		readSemanticTurnResultMarkdown(ref) {
			return resolveSemanticTurnResultMarkdown({
				process: input.process,
				semanticEntryRefKey: ref,
				turnRecords: input.turnRecords,
				required: false,
			});
		},
		readProductTurnResultMarkdown(productName) {
			return resolveProductTurnResultMarkdown({
				process: input.process,
				productName,
				turnRecords: input.turnRecords,
				required: false,
			});
		},
		queueInput(queued) {
			queuedInputs.push({
				source: queued.source,
				kind: queued.kind,
				target: queued.target ?? null,
				bodyMarkdown: queued.bodyMarkdown,
			});
		},
		applyLifecycleEffects(effects) {
			lifecycleEffects.push(effects);
		},
	};
	return {
		context,
		queuedInputs,
		emittedEvents,
		lifecycleEffects,
		get transitionRequest() {
			return transitionRequest;
		},
	};
}
