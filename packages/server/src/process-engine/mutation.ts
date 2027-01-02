import { isDeepStrictEqual } from "node:util";
import {
	type Actor,
	areSemanticEntryRefsEqual,
	FAILED_TURN_RECOVERY_METADATA_KEY,
	type FutureExecution,
	type ProcessInput,
	type ProcessInstance,
	type ProcessTurnRecord,
	parseSemanticEntryRefsFromStateJsonLenient,
	type TurnStartRecord,
} from "@leitwerk-dev/domain";
import type {
	MappedTurnIteration,
	ProcessLifecycleEffects,
	ProcessObservationGuard,
	ServerExtensionEventMap,
	ServerExtensionEventName,
	ServerExtensionEventPayloadInputMap,
} from "@leitwerk-dev/process-sdk";
import { type DurableWsFrameInput, WS_PRIMARY_PATH_TYPES } from "@leitwerk-dev/protocol";
import type { UpdateProcessInstanceInput } from "../db/process-instance-repo.js";
import type { CreateProcessLeafOutcomeSnapshotInput } from "../db/process-leaf-outcome-snapshot-repo.js";
import type {
	CreateProcessProjectInput,
	UpdateProcessProjectInput,
} from "../db/process-project-repo.js";
import type {
	CreateProcessTurnAnnotationInput,
	UpdateProcessTurnAnnotationInput,
} from "../db/process-turn-annotation-repo.js";
import type {
	CreateProcessTurnRecordInput,
	UpdateProcessTurnRecordInput,
} from "../db/process-turn-record-repo.js";
import type { RepositoryBundle } from "../db/repositories.js";
import { futureUpdatedFrame } from "../future-execution/support.js";
import {
	persistQueuedProcessInputs,
	type QueuedProcessInput,
	validateQueuedProcessInput,
} from "../process-input-dispatch.js";
import { projectUpdatedFrame } from "../project-mutation-service.js";
import { reject } from "./decision.js";

/** @internal */
export type ReservedStart = Omit<TurnStartRecord, "createdAt" | "updatedAt">;
/** @internal */
export type WorkerIntent =
	| { kind: "restart_worker" }
	| { kind: "abort_turn" | "stop_with_reason"; reason: string };

/** @internal */
export interface DecisionMetadata {
	nextTurnModelProfileId?: string | null;
	providerOptions?: Readonly<Record<string, string>>;
}

/** @internal */
export type DeferredProcessExtensionEvent = ReturnType<typeof createDeferredExtensionEvent>;

export function createDeferredExtensionEvent<K extends ServerExtensionEventName>(
	instanceId: string,
	type: K,
	payload: ServerExtensionEventPayloadInputMap[K],
) {
	return { type, payload: { instanceId, ...payload } as ServerExtensionEventMap[K] };
}

/** A single candidate under the process lock. Only the patch and reserved start need model preflight. @internal */
export class Mutation {
	patch: UpdateProcessInstanceInput = {};
	start?: ReservedStart;
	mappedItem?: MappedTurnIteration;
	mappedResultJson?: string;
	waitForAdmission?: string;
	/** Readiness checked before the lock. Valid only for this mutation. */
	observedRetry?: ProcessObservationGuard;
	preserveUpdatedAt?: boolean;
	refreshExecution?: boolean;
	worker?: WorkerIntent;
	readonly queuedInputs: QueuedProcessInput[] = [];
	readonly persistedInputs: ProcessInput[] = [];
	readonly extensionEvents: DeferredProcessExtensionEvent[] = [];
	readonly broadcasts: DurableWsFrameInput[] = [];
	private readonly changes: ((tx: MutationContext) => undefined)[] = [];

	constructor(readonly before: ProcessInstance) {}

	get process(): ProcessInstance {
		return { ...this.before, ...this.patch };
	}

	// An async callback cannot satisfy this return type. Never yield inside node:sqlite.
	write(change: (tx: MutationContext) => undefined): void {
		this.changes.push(change);
	}

	queue(inputs: readonly QueuedProcessInput[], actor?: Actor) {
		for (const input of inputs) {
			const error = validateQueuedProcessInput(input);
			if (error) return reject("invalid_process_input", error);
			this.queuedInputs.push(actor && !input.actor ? { ...input, actor } : input);
		}
	}

	event(
		input: { eventType: string; level: string; message: string; data?: Record<string, unknown> },
		actor?: Actor,
	) {
		const { eventType, level, message, data } = input;
		const instanceId = this.before.id;
		this.write(({ repos }) => {
			repos.events.create({ instanceId, eventType, data: actor ? { ...data, actor } : data });
		});
		this.broadcasts.push({
			type: "process.event",
			instanceId,
			payload: { eventType, level, message },
		});
	}

	effects({ processPatch, broadcasts }: ProcessLifecycleEffects) {
		for (const [field, value] of Object.entries(processPatch ?? {})) {
			if (value !== undefined) Object.assign(this.patch, { [field]: value });
		}
		for (const frame of broadcasts ?? [])
			this.broadcasts.push({ ...frame, instanceId: this.before.id } as DurableWsFrameInput);
	}

	updateMetadata(update: (metadata: Record<string, unknown>) => void) {
		const metadata = { ...this.process.metadata };
		update(metadata);
		this.patch.metadata = Object.keys(metadata).length ? metadata : null;
	}

	resetTurnRecovery(update?: (metadata: Record<string, unknown>) => void) {
		this.updateMetadata((metadata) => {
			delete metadata[FAILED_TURN_RECOVERY_METADATA_KEY];
			// Remove transport fields left by older servers. Worker execution never reads these.
			delete metadata.retryForkPiEntryId;
			delete metadata.retryFromTurnRecordId;
			delete metadata.continueFromPiEntryId;
			delete metadata.continueFromTurnRecordId;
			delete metadata.continueSavedPrimaryLeafEntryId;
			delete metadata.continuePrompt;
			update?.(metadata);
		});
	}

	apply(tx: MutationContext) {
		for (const change of this.changes) change(tx);
		if (this.start) tx.repos.turnStarts.create(this.start);
	}
}

/** Only information needed once the process lock has been released. @internal */
export interface DeferredEffects {
	frames: DurableWsFrameInput[];
	events: DeferredProcessExtensionEvent[];
	inputs: ProcessInput[];
	worker?: WorkerIntent;
	afterInputs: DeferredProcessExtensionEvent[];
}

function primaryPath(process: ProcessInstance) {
	const { rootEntry, currentPrimaryPathLeaf: currentLeaf } =
		parseSemanticEntryRefsFromStateJsonLenient(process.stateJson);
	return { rootEntry, currentLeaf };
}

/** Transaction-local repository operations with coupled lifecycle and notification rules. @internal */
export class MutationContext {
	private readonly turns: ProcessTurnRecord[] = [];
	private readonly annotations: DurableWsFrameInput[] = [];
	private readonly events: DeferredProcessExtensionEvent[] = [];
	private readonly frames: DurableWsFrameInput[];

	constructor(
		readonly repos: RepositoryBundle,
		private readonly instanceId: string,
		frames: DurableWsFrameInput[],
	) {
		this.frames = [...frames];
	}

	changeStart(change: Parameters<RepositoryBundle["turnStarts"]["compareAndSetState"]>[0]) {
		if (!this.repos.turnStarts.compareAndSetState(change))
			throw new Error(`Turn start '${change.id}' changed before acceptance`);
	}

	createTurn(input: CreateProcessTurnRecordInput) {
		this.recordTurn(this.repos.turnRecords.create(input));
	}

	updateTurn(id: string, input: UpdateProcessTurnRecordInput) {
		const turn = this.repos.turnRecords.update(id, input);
		if (!turn) throw new Error(`Turn '${id}' disappeared during commit`);
		this.recordTurn(turn);
	}

	private recordTurn(turn: ProcessTurnRecord) {
		if (turn.instanceId !== this.instanceId)
			throw new Error(`Turn '${turn.id}' does not belong to '${this.instanceId}'`);
		this.turns.push(turn);
		if (turn.status !== "running") {
			this.repos.questionRequests.cancelOpenByTurn(this.instanceId, turn.id);
			this.repos.toolApprovalRequests.cancelOpenByTurn(this.instanceId, turn.id);
		}
	}

	createAnnotation(input: CreateProcessTurnAnnotationInput) {
		const annotation = this.repos.turnAnnotations.create(input);
		this.annotations.push({
			type: WS_PRIMARY_PATH_TYPES.TURN_ANNOTATION_CHANGED,
			instanceId: this.instanceId,
			payload: { change: "created", annotation },
		});
	}

	updateAnnotation(id: string, input: UpdateProcessTurnAnnotationInput) {
		const annotation = this.repos.turnAnnotations.update(id, input);
		if (annotation)
			this.annotations.push({
				type: WS_PRIMARY_PATH_TYPES.TURN_ANNOTATION_CHANGED,
				instanceId: this.instanceId,
				payload: { change: "updated", annotation },
			});
	}

	captureLeaf(input: CreateProcessLeafOutcomeSnapshotInput) {
		const snapshot = this.repos.leafOutcomeSnapshots.create(input);
		this.events.push(
			createDeferredExtensionEvent(this.instanceId, "leaf_outcome_captured", { snapshot }),
		);
	}

	updateProject(id: string, input: UpdateProcessProjectInput) {
		const project = this.repos.projects.update(id, input);
		if (!project) throw new Error(`Process project '${id}' disappeared during commit`);
		if (project.instanceId !== this.instanceId)
			throw new Error(`Process project '${id}' does not belong to '${this.instanceId}'`);
		this.frames.push(projectUpdatedFrame(project));
	}

	createProject(input: CreateProcessProjectInput) {
		if (input.instanceId !== this.instanceId)
			throw new Error("Initial repository belongs to another process");
		this.frames.push(projectUpdatedFrame(this.repos.projects.create(input)));
	}

	consumeScheduledAction(expected: FutureExecution) {
		const deleted = this.repos.futureExecutions.commitOccurrence({ expected, patch: null });
		if (deleted.instanceId !== this.instanceId) throw new Error("Scheduled action changed owner");
		this.frames.push(futureUpdatedFrame(deleted, "deleted"));
	}

	cancelScheduledAction() {
		const deleted = this.repos.futureExecutions.cancelScheduledAction(this.instanceId);
		if (deleted) this.frames.push(futureUpdatedFrame(deleted, "deleted"));
	}

	private patchProcess(before: ProcessInstance, mutation: Mutation) {
		const changed = ([key, value]: [string, unknown]) =>
			value !== undefined && !isDeepStrictEqual(before[key as keyof ProcessInstance], value);
		if (!mutation.refreshExecution && !Object.entries(mutation.patch).some(changed)) return before;
		const process = this.repos.processes.update(this.instanceId, mutation.patch, {
			preserveUpdatedAt: mutation.preserveUpdatedAt,
		});
		if (!process) throw new Error(`Process '${this.instanceId}' disappeared during commit`);
		const patch = Object.fromEntries(Object.entries(process).filter(changed));
		if (mutation.refreshExecution) patch.currentExecution = process.currentExecution;
		const changedFields = Object.keys(patch);
		if (!changedFields.length) return process;
		patch.updatedAt = process.updatedAt;
		this.frames.push({
			type: "process.updated",
			instanceId: this.instanceId,
			payload: { process: patch, changedFields },
		});
		this.events.push(
			createDeferredExtensionEvent(this.instanceId, "process_updated", { process, changedFields }),
		);
		return process;
	}

	finish(mutation: Mutation) {
		const { instanceId, repos, frames } = this;
		const before = repos.processes.getById(instanceId);
		if (!before) throw new Error(`Process '${instanceId}' disappeared during commit`);
		mutation.apply(this);
		const process = this.patchProcess(before, mutation);
		const events: DeferredProcessExtensionEvent[] = [];
		let primaryCommitted = false;
		// Record lifecycle after authored events. Use the database sequence on the corresponding frame.
		for (const turnRecord of this.turns) {
			const { eventSequence } = repos.events.create({
				instanceId,
				eventType: "turn.lifecycle",
				data: { turnRecordId: turnRecord.id, status: turnRecord.status },
			});
			if (turnRecord.status === "running") {
				frames.push({
					type: WS_PRIMARY_PATH_TYPES.TURN_STARTED,
					instanceId,
					eventSequence,
					payload: { turnRecord },
				});
				events.push(createDeferredExtensionEvent(instanceId, "turn_started", { turnRecord }));
			} else if (turnRecord.status === "failed") {
				events.push(
					createDeferredExtensionEvent(instanceId, "turn_failed", {
						turnRecord,
						errorSummary: turnRecord.errorSummary ?? "Turn failed",
						errorClass: turnRecord.errorClass,
					}),
				);
			} else if (
				turnRecord.status === "succeeded" &&
				turnRecord.turnType === "llm" &&
				turnRecord.resultPiEntryId
			) {
				primaryCommitted ||= turnRecord.pathType === "primary";
				frames.push({
					type: WS_PRIMARY_PATH_TYPES.ASSISTANT_COMMITTED,
					instanceId,
					eventSequence,
					payload: { turnRecord, ...primaryPath(process) },
				});
			}
		}
		frames.push(...this.annotations);
		if (!primaryCommitted && before.stateJson !== process.stateJson) {
			const previous = primaryPath(before);
			const refs = primaryPath(process);
			if (
				!areSemanticEntryRefsEqual(previous.rootEntry, refs.rootEntry) ||
				!areSemanticEntryRefsEqual(previous.currentLeaf, refs.currentLeaf)
			)
				frames.push({ type: WS_PRIMARY_PATH_TYPES.CHANGED, instanceId, payload: refs });
		}
		events.push(...this.events);
		const inputs = persistQueuedProcessInputs(repos.inputs, instanceId, mutation.queuedInputs);
		const effects: DeferredEffects = {
			frames,
			events,
			inputs,
			worker: mutation.worker,
			afterInputs: mutation.extensionEvents,
		};
		return { process, effects };
	}
}

export function commitMutation(deps: Pick<RepositoryBundle, "transaction">, mutation: Mutation) {
	const result = deps.transaction((repos) =>
		new MutationContext(repos, mutation.before.id, mutation.broadcasts).finish(mutation),
	);
	for (const input of result.effects.inputs) mutation.persistedInputs.push(input);
	return result;
}
