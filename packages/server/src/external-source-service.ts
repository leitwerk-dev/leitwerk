import { createHash } from "node:crypto";
import {
	asUnknownRecord,
	type ProcessInstance,
	type ProcessProject,
	readNonBlankString,
	type TurnId,
	trimToNull,
} from "@leitwerk-dev/domain";
import type {
	ActionExecutionResultLike,
	ExternalObservationInput,
	ExternalSourceArmingLike,
	ExternalSourceFireInput,
	ExternalSourceServiceLike,
	ExternalSourceTransition,
	ProcessEffectPlan,
	ProcessHumanTurnExternalActionSpec,
	ServerTransitionRequest,
	TurnDefinition,
} from "@leitwerk-dev/process-sdk";
import {
	getExternalActionArmingId,
	getExternalActionTransitionTrigger,
	getExternalSourceTransitionId,
} from "@leitwerk-dev/process-sdk";
import { generateId, now } from "./db/repo-helpers.js";
import type { PendingExternalSourceFire, RepositoryBundle } from "./db/repositories.js";
import {
	normalizeExternalEventDescription,
	normalizeExternalObservation,
} from "./external-source-reporting.js";
import type { ProcessActionRegistry } from "./process-action-registry.js";
import { accept, type OperationSpec, reject } from "./process-engine/decision.js";
import { createDeferredExtensionEvent, Mutation } from "./process-engine/mutation.js";
import { applyTransition, transitionStartReferences } from "./process-engine/transitions.js";
import type { DecideContext, EngineFailure, ProcessEngine } from "./process-engine/types.js";
import { mergeProductRefPatchIntoStateJson } from "./product-ref-state.js";

type ExternalTransitionRuntime = ExternalSourceTransition &
	Pick<ProcessHumanTurnExternalActionSpec, "publishInput">;

interface SourceFire extends ExternalSourceFireInput {
	input: Record<string, unknown>;
	event: Record<string, unknown>;
}

interface ResolvedExternalSourceArming extends ExternalSourceArmingLike {
	transition: ExternalTransitionRuntime;
	transitionTrigger: string;
	label: string | null;
	description: string | null;
	process: ProcessInstance;
	projects: readonly ProcessProject[];
	params: unknown;
	state: unknown;
}

interface KnownExternalArming {
	turnId: string;
	externalActionId: string;
	sourceKind: string;
}

type KnownFire = SourceFire & KnownExternalArming;

export interface ExternalSourceServiceDeps
	extends Pick<
		RepositoryBundle,
		"processes" | "projects" | "pendingExternalSourceFires" | "events"
	> {
	commands: ProcessEngine;
	processActionRegistry: ProcessActionRegistry;
}

/** @public */
export interface ExternalSourceService extends ExternalSourceServiceLike {
	/** @internal */
	currentGenerations(instanceId: string): Array<{
		/** @internal */
		id: string;
		/** @internal */
		generation: string;
	}>;
	/** @internal */
	drainQueued(instanceId: string): Promise<void>;
	/** @internal */
	invalidateArmings(instanceId: string): void;
	/** @internal */
	reconcileArmings(instanceId: string): Promise<void>;
	/** @internal */
	reconcileAllArmings(): Promise<void>;
}

const TERMINAL_FIRE_MESSAGE = "External source fired after the process reached a terminal state";
const TERMINAL_STATUSES = new Set(["completed", "aborted"]);

function normalizeRecord(value: unknown): Record<string, unknown> {
	return { ...asUnknownRecord(value) };
}

// A queued fire may target another turn. Only resolve callbacks on a selected, waiting turn.
function* declaredArmings(turnId: TurnId, turn: TurnDefinition) {
	if (turn.kind === "external") {
		for (const [index, transition] of turn.routes.entries()) {
			const id = getExternalSourceTransitionId({ turnId, source: transition.source, index });
			yield {
				id,
				externalActionId: `${transition.source.kind}:${index}`,
				transition,
				transitionTrigger: id,
				action: undefined,
			};
		}
		return;
	}
	for (const [externalActionId, action] of Object.entries(turn.externalActions ?? {})) {
		yield {
			id: getExternalActionArmingId({ turnId, externalActionId }),
			externalActionId,
			transition: action,
			transitionTrigger: getExternalActionTransitionTrigger({ externalActionId }),
			action,
		};
	}
}

function transitionTarget(input: {
	transition: ExternalTransitionRuntime;
	trigger: string;
}): Omit<ServerTransitionRequest, "state"> {
	if (input.transition.to !== undefined) {
		return { turnId: input.transition.to, trigger: input.trigger };
	}
	if (input.transition.complete === true) {
		return { turnId: null, lifecycleStatus: "completed", trigger: input.trigger };
	}
	return {
		turnId: null,
		lifecycleStatus: input.transition.lifecycleStatus,
		trigger: input.trigger,
	};
}

function appendExternalSourceEvent(
	mutation: Mutation,
	status: "consumed" | "failed" | "queued" | "dropped",
	input: Parameters<typeof buildExternalSourceEventPayload>[0],
): void {
	mutation.event({
		eventType: `external_source_${status}`,
		level: status === "failed" || status === "dropped" ? "warn" : "info",
		message: `External source ${status}`,
		data: buildExternalSourceEventPayload(input),
	});
}

function flattenProviderDiagnostics(provider: Record<string, unknown>): Record<string, unknown> {
	const diagnostics: Record<string, unknown> = {};
	for (const key of [
		"path",
		"pollInterval",
		"projectId",
		"iid",
		"mergedAt",
		"mergedBy",
		"webUrl",
	]) {
		if (provider[key] !== undefined) {
			diagnostics[key] = provider[key];
		}
	}
	return diagnostics;
}

function buildExternalSourceEventPayload(input: {
	armingId: string;
	instanceId: string;
	turnId: string;
	externalActionId: string;
	sourceKind: string;
	label: string | null;
	description: string | null;
	resolved?: unknown;
	provider?: Record<string, unknown>;
	fireInput?: Record<string, unknown>;
	code?: string;
	message?: string;
	queuedCount?: number;
	publishedProduct?: string | null;
}): Record<string, unknown> {
	const provider = input.provider ?? {};
	return {
		...flattenProviderDiagnostics(provider),
		armingId: input.armingId,
		instanceId: input.instanceId,
		turnId: input.turnId,
		externalActionId: input.externalActionId,
		sourceKind: input.sourceKind,
		label: input.label,
		description: input.description,
		...(input.resolved !== undefined ? { resolved: input.resolved } : {}),
		...(Object.keys(provider).length > 0 ? { provider } : {}),
		...(input.fireInput && Object.keys(input.fireInput).length > 0
			? { input: input.fireInput }
			: {}),
		...(input.code ? { code: input.code } : {}),
		...(input.message ? { message: input.message } : {}),
		...(input.queuedCount !== undefined ? { queuedCount: input.queuedCount } : {}),
		...(input.publishedProduct ? { publishedProduct: input.publishedProduct } : {}),
	};
}

function armingEventData(arming: ResolvedExternalSourceArming) {
	return {
		armingId: arming.id,
		instanceId: arming.instanceId,
		turnId: arming.turnId,
		externalActionId: arming.externalActionId,
		sourceKind: arming.source.kind,
		label: arming.label,
		description: arming.description,
	};
}

function unarmedEventData(fire: KnownFire) {
	return {
		instanceId: fire.instanceId,
		armingId: fire.armingId,
		turnId: fire.turnId,
		externalActionId: fire.externalActionId,
		sourceKind: fire.sourceKind,
		label: null,
		description: null,
		provider: fire.event,
		fireInput: fire.input,
	};
}

function readPublishedInput(input: {
	arming: ResolvedExternalSourceArming;
	fireInput: Record<string, unknown>;
}):
	| { productName: string; markdown: string }
	| null
	| { ok: false; code: string; message: string } {
	const publication = input.arming.transition.publishInput;
	if (!publication) {
		return null;
	}
	const value = input.fireInput[publication.inputField];
	const markdown = typeof value === "string" ? value.trim() : "";
	if (!markdown) {
		return {
			ok: false,
			code: "external_source_input_missing",
			message: `External action '${input.arming.externalActionId}' fired without non-empty '${publication.inputField}' input`,
		};
	}
	return { productName: publication.productName, markdown };
}

const INSTRUCTION_KEYS = ["instruction", "bodyMarkdown", "message", "text", "content"];

function mergeInstructionText(values: readonly Record<string, unknown>[]): string | null {
	const parts: string[] = [];
	for (const input of values) {
		for (const key of INSTRUCTION_KEYS) {
			const value = input[key];
			if (typeof value === "string" && value.trim() !== "") {
				parts.push(value.trim());
				break;
			}
		}
	}
	return parts.length > 0 ? parts.join("\n\n") : null;
}

function providerRecordsFrom(
	value: Record<string, unknown>,
	key: "providerEvents" | "providerInputs",
): Record<string, unknown>[] {
	const nested = value[key];
	if (Array.isArray(nested)) {
		return nested.map(normalizeRecord).filter((entry) => Object.keys(entry).length > 0);
	}
	return Object.keys(value).length > 0 ? [value] : [];
}

function mergePendingFires(
	fires: readonly Pick<PendingExternalSourceFire, "input" | "event" | "queuedCount">[],
): {
	input: Record<string, unknown>;
	event: Record<string, unknown>;
	queuedCount: number;
} {
	if (fires.length === 0) {
		return { input: {}, event: {}, queuedCount: 0 };
	}
	const [first] = fires;
	const mergedInput = { ...(first?.input ?? {}) };
	const instruction = mergeInstructionText(fires.map((fire) => fire.input));
	if (instruction !== null) {
		const keys = INSTRUCTION_KEYS.filter((key) => Object.hasOwn(mergedInput, key));
		for (const key of keys.length > 0 ? keys : ["instruction"]) {
			mergedInput[key] = instruction;
		}
	}
	const providerInputs = fires.flatMap((fire) => providerRecordsFrom(fire.input, "providerInputs"));
	if (providerInputs.length > 0) {
		mergedInput.providerInputs = providerInputs;
	}
	const providerEvents = fires.flatMap((fire) => providerRecordsFrom(fire.event, "providerEvents"));
	return {
		input: mergedInput,
		event: {
			...(providerEvents[0] ?? first?.event ?? {}),
			providerEvents,
		},
		queuedCount: fires.reduce((sum, fire) => sum + fire.queuedCount, 0),
	};
}

function externalSourceFailure(result: EngineFailure<unknown>): ActionExecutionResultLike {
	if (result.stage === "post_commit" && result.process) {
		return {
			ok: false,
			stage: "post_commit",
			process: result.process,
			code: result.code,
			error: result.message,
		};
	}
	return { ok: false, stage: "pre_commit", code: result.code, error: result.message };
}

function terminal(process: ProcessInstance): boolean {
	return TERMINAL_STATUSES.has(process.lifecycleStatus);
}

// After-success hooks can re-enter a pass. Request another pass without waiting on ourselves.
function coalesceByInstance(
	run: (instanceId: string) => Promise<"progress" | "again" | undefined>,
) {
	const rerun = new Map<string, boolean>();
	return async (instanceId: string) => {
		if (rerun.has(instanceId)) {
			rerun.set(instanceId, true);
			return;
		}
		try {
			// Bound retries of stale work. A new request gets its own pass even at the limit.
			for (let retries = 0; retries < 20; ) {
				rerun.set(instanceId, false);
				const result = await run(instanceId);
				if (result === "progress" || rerun.get(instanceId)) retries = 0;
				else if (result === "again") retries++;
				else return;
			}
		} finally {
			rerun.delete(instanceId);
		}
	};
}

export function createExternalSourceService(
	deps: ExternalSourceServiceDeps,
): ExternalSourceService {
	// Provider reads (potentially every 50ms) use the latest resolved snapshot. Registrations
	// advance only after commit. An invalidation expires the snapshot, never the registration.
	interface ArmingState {
		current?: ResolvedExternalSourceArming[];
		registered: ReadonlySet<string>;
	}
	const armingsByInstance = new Map<string, ArmingState>();
	let allArmingsReconciled = false;

	function listArmingsForProcess(process: ProcessInstance): ResolvedExternalSourceArming[] {
		const turnId = process.selectedTurnId;
		if (turnId === null || process.lifecycleStatus !== "waiting") return [];
		const turnDef = deps.processActionRegistry.getTurnDefinition(process.processId, turnId);
		if (!turnDef) {
			return [];
		}
		const { params, state } = deps.processActionRegistry.resolveContextData(
			process.processId,
			process,
		);
		const projects = deps.projects.listByInstance(process.id);
		const context = { process, projects, params, state };

		const armed: ResolvedExternalSourceArming[] = [];
		for (const { action, ...arming } of declaredArmings(turnId, turnDef)) {
			if (action?.when && !action.when({ ...context })) continue;
			const { source } = arming.transition;
			armed.push({
				...arming,
				instanceId: process.id,
				processId: process.processId,
				turnId,
				source,
				resolved: source.resolve?.({ ...context }),
				label: action?.label ?? readNonBlankString(source.label),
				description: action?.description ?? readNonBlankString(source.description),
				...context,
			});
		}
		return armed;
	}

	function armingsFor(instanceId: string): ArmingState {
		const state = armingsByInstance.get(instanceId);
		if (state) return state;
		const fresh = { registered: new Set<string>() };
		armingsByInstance.set(instanceId, fresh);
		return fresh;
	}
	function refresh(instanceId: string, state: ArmingState) {
		const process = deps.processes.getById(instanceId);
		state.current = process ? listArmingsForProcess(process) : [];
		if (!state.current.length && !state.registered.size) armingsByInstance.delete(instanceId);
		return state.current;
	}
	function listAllArmed(): ResolvedExternalSourceArming[] {
		if (!allArmingsReconciled) return deps.processes.listAll().flatMap(listArmingsForProcess);
		return [...armingsByInstance].flatMap(([id, state]) => state.current ?? refresh(id, state));
	}
	// Arming records live for one reconciliation. Locked commands always resolve fresh records.

	function generationFor(arming: ResolvedExternalSourceArming): string {
		if (arming.generation) return arming.generation;
		const generation = createHash("sha256")
			.update(
				JSON.stringify({
					instanceId: arming.instanceId,
					id: arming.id,
					revision: arming.process.planRevision,
					selectionId:
						deps.events.listByInstanceEventTypes(arming.instanceId, ["turn_selected"], 1)[0]?.id ??
						null,
					config: arming.source.config,
					resolved: arming.resolved,
				}),
			)
			.digest("hex");
		arming.generation = generation;
		return generation;
	}

	function findKnownArming(processId: string, armingId: string): KnownExternalArming | null {
		const processDef = deps.processActionRegistry.getProcessGraph(processId);
		if (!processDef) {
			return null;
		}
		for (const [turnId, { definition }] of processDef.turns) {
			for (const { id, externalActionId, transition } of declaredArmings(turnId, definition)) {
				if (id === armingId)
					return { turnId, externalActionId, sourceKind: transition.source.kind };
			}
		}
		return null;
	}

	const RecordExternalSourceArmings: OperationSpec<
		{ instanceId: string; registeredArmingIds: ReadonlySet<string> },
		ReadonlySet<string>
	> = {
		kind: "record_external_source_armings",
		afterRecord({ instanceId }, registered) {
			if (registered) armingsFor(instanceId).registered = registered;
		},

		decide(ctx, input) {
			const currentArmings = listArmingsForProcess(ctx.process);
			const mutation = new Mutation(ctx.process);
			for (const entry of currentArmings) {
				if (input.registeredArmingIds.has(entry.id)) continue;
				const data = buildExternalSourceEventPayload({
					...armingEventData(entry),
					resolved: entry.resolved,
					provider: normalizeRecord(entry.resolved),
				});
				mutation.write(({ repos }) => {
					repos.events.create({
						instanceId: entry.instanceId,
						eventType: "external_source_armed",
						data,
					});
				});
			}
			return accept({
				mutation,
				data: new Set(currentArmings.map((entry) => entry.id)),
			});
		},
	};

	const reconcileArmings = coalesceByInstance(async (instanceId) => {
		const state = armingsFor(instanceId);
		const current = refresh(instanceId, state);
		if (!current.length) {
			armingsByInstance.delete(instanceId);
			return;
		}
		if (current.every((arming) => state.registered.has(arming.id))) {
			state.registered = new Set(current.map((arming) => arming.id));
			return;
		}
		// Nested reconciliation defers to the next pass. Publish only ids committed under the lock.
		const result = await deps.commands.run(RecordExternalSourceArmings, {
			instanceId,
			registeredArmingIds: state.registered,
		});
		if (!result.ok) throw new Error(result.message);
	});

	async function reconcileAllArmings(): Promise<void> {
		const currentProcesses = deps.processes.listAll();
		const currentInstanceIds = new Set(currentProcesses.map((process) => process.id));
		for (const process of currentProcesses) {
			await reconcileArmings(process.id);
		}

		for (const id of armingsByInstance.keys())
			if (!currentInstanceIds.has(id)) armingsByInstance.delete(id);
		allArmingsReconciled = true;
	}

	function drop(
		mutation: Mutation,
		rows: readonly PendingExternalSourceFire[],
		code: string,
		message: string,
	) {
		for (const fire of rows) {
			mutation.write(({ repos }) => {
				repos.pendingExternalSourceFires.delete(fire.id);
			});
			appendExternalSourceEvent(mutation, "dropped", { ...unarmedEventData(fire), code, message });
		}
	}

	async function consume(
		ctx: DecideContext,
		arming: ResolvedExternalSourceArming,
		pending: readonly PendingExternalSourceFire[],
		incoming?: SourceFire,
	) {
		const input =
			incoming && !pending.length
				? { ...incoming, queuedCount: undefined }
				: mergePendingFires(incoming ? [...pending, { ...incoming, queuedCount: 1 }] : pending);

		const sourceEvent = {
			...armingEventData(arming),
			provider: input.event,
			fireInput: input.input,
		};
		const failedDecision = ({ code, message }: { code: string; message: string }) => {
			// Failed validation must never persist partially queued inputs or effect state.
			const mutation = new Mutation(ctx.process);
			appendExternalSourceEvent(mutation, "failed", { ...sourceEvent, code, message });
			drop(mutation, pending, code, "External source failed");
			return accept({ mutation, data: { ok: false, code } });
		};
		const targetTurn = arming.transition.to
			? ctx.deps.processGraphs.get(ctx.process.processId)?.turns.get(arming.transition.to)
					?.definition
			: undefined;
		const wakesWorker = targetTurn?.kind === "llm" || targetTurn?.kind === "automatic";
		if (wakesWorker && !targetTurn.waitFor)
			return reject("external_readiness_required", "External worker targets must declare waitFor");

		let effect: ProcessEffectPlan | undefined;
		try {
			effect = await arming.transition.effect?.({
				process: arming.process,
				projects: arming.projects,
				params: arming.params,
				state: arming.state,
				event: input.event,
				input: input.input,
			});
		} catch (error) {
			return failedDecision({
				code: "external_source_effect_failed",
				message: error instanceof Error ? error.message : String(error),
			});
		}

		const mutation = new Mutation(ctx.process);
		const invalid = mutation.queue(effect?.queueInput ?? []);
		if (invalid) return failedDecision({ code: "invalid_process_state", message: invalid.message });
		const publishedInput = readPublishedInput({ arming, fireInput: input.input });
		if (publishedInput && "ok" in publishedInput) return failedDecision(publishedInput);

		const { instanceId, turnId } = arming;
		if (effect) {
			if (effect.state !== undefined) mutation.patch.stateJson = JSON.stringify(effect.state);
			mutation.effects(effect);
			for (const emitted of effect.emit ?? []) {
				const data = normalizeRecord(emitted.data);
				mutation.write(({ repos }) => {
					repos.events.create({ instanceId, eventType: emitted.type, data });
				});
				mutation.extensionEvents.push(
					createDeferredExtensionEvent(instanceId, emitted.type, data as never),
				);
			}
		}

		const turnRecordId = generateId("trn");
		let resultPiEntryId: string | null = null;
		if (publishedInput) {
			resultPiEntryId = `external:${turnRecordId}:${publishedInput.productName}`;
			const state = mergeProductRefPatchIntoStateJson(
				mutation.process.stateJson,
				{ [publishedInput.productName]: { entryId: resultPiEntryId, turnRecordId } },
				{ fallbackStateJson: ctx.process.stateJson },
			);
			if (state !== null) mutation.patch.stateJson = state;
		}

		for (const { id } of pending) {
			mutation.write(({ repos }) => {
				repos.pendingExternalSourceFires.delete(id);
			});
		}
		appendExternalSourceEvent(mutation, "consumed", {
			...sourceEvent,
			resolved: arming.resolved,
			queuedCount: input.queuedCount,
			publishedProduct: publishedInput?.productName,
		});
		const failure = applyTransition(
			mutation,
			ctx.deps.processGraphs,
			transitionTarget({ transition: arming.transition, trigger: arming.transitionTrigger }),
		);
		if (failure) return failure;

		// Readiness alone wakes the worker. Published input also needs a durable product record.
		if (!wakesWorker || publishedInput) {
			const recordedAt = now();
			let eventDescription: ReturnType<typeof normalizeExternalEventDescription> = null;
			try {
				eventDescription = normalizeExternalEventDescription(
					arming.source.describeEvent?.(input.event ?? {}),
				);
			} catch {
				// Optional reporting must not change event consumption or process routing.
			}
			mutation.write((tx) => {
				const selected = mutation.process.selectedTurnId;
				tx.createTurn({
					id: turnRecordId,
					instanceId,
					turnId,
					turnType: "external",
					status: "succeeded",
					pathType: "primary",
					resultPiEntryId,
					turnResultMarkdown: publishedInput?.markdown,
					startedAt: recordedAt,
					endedAt: recordedAt,
				});
				tx.createAnnotation({
					instanceId,
					annotationType: "external_trigger",
					annotationKey: `external_source:${turnRecordId}`,
					references: [{ kind: "turn_record", turnRecordId, role: "subject" }],
					payload: {
						turnId,
						externalActionId: arming.externalActionId,
						armingId: arming.id,
						sourceKind: arming.source.kind,
						label: arming.label,
						description: arming.description,
						...(eventDescription ? { eventDescription } : {}),
						actionSource: "external",
						event: input.event,
						...(publishedInput ? { publishedProduct: publishedInput.productName } : {}),
						selectedTurnIdAfter: selected === turnId ? null : selected,
						...transitionStartReferences(mutation),
					},
					createdAt: recordedAt,
				});
			});
		}

		return accept({
			mutation,
			data: {
				armingId: arming.id,
				turnId: arming.turnId,
				externalActionId: arming.externalActionId,
				sourceKind: arming.source.kind,
			},
		});
	}

	const ObserveExternalSource: OperationSpec<ExternalObservationInput> = {
		kind: "observe_external_source",
		decide(ctx, input) {
			const arming = listArmingsForProcess(ctx.process).find(
				(entry) => entry.id === input.armingId,
			);
			if (!arming || generationFor(arming) !== input.generation)
				return reject("external_observation_stale", "Subscription generation is no longer current");
			if (!input.observation && !input.refreshError)
				return reject(
					"external_observation_invalid",
					"An observation or refresh error is required",
				);
			const observation =
				input.observation === undefined
					? undefined
					: normalizeExternalObservation(input.observation);
			if (observation === null)
				return reject("external_observation_invalid", "Invalid observation report");
			const key = `external_observation:${input.armingId}:${input.generation}`;
			const previous = ctx.deps.turnAnnotations.findByKey(input.instanceId, key);
			const recordedAt = now();
			const payload = {
				...previous?.payload,
				armingId: input.armingId,
				generation: input.generation,
				turnId: arming.turnId,
				...(observation ? { observation } : {}),
				refreshError: input.refreshError ?? null,
				refreshedAt: recordedAt,
			};
			const mutation = new Mutation(ctx.process);
			if (input.state !== undefined) {
				const definition = ctx.deps.processGraphs.get(ctx.process.processId);
				if (!definition) return reject("process_not_found", "Process definition is unavailable");
				try {
					const state = definition.stateCodec.parse(input.state);
					mutation.patch.stateJson = JSON.stringify(definition.stateCodec.serialize(state));
				} catch {
					return reject("invalid_process_state", "Invalid observation state");
				}
			}
			mutation.write((tx) => {
				if (previous) tx.updateAnnotation(previous.id, { payload, updatedAt: recordedAt });
				else
					tx.createAnnotation({
						instanceId: input.instanceId,
						annotationType: "external_observation",
						annotationKey: key,
						payload,
						createdAt: recordedAt,
					});
			});
			return accept({ mutation });
		},
	};

	const FireExternalSource: OperationSpec<SourceFire, Record<string, unknown>> = {
		kind: "fire_external_source",
		decide(ctx, incoming) {
			const arming = listArmingsForProcess(ctx.process).find(
				(entry) => entry.id === incoming.armingId,
			);
			if (incoming.generation && (!arming || generationFor(arming) !== incoming.generation))
				return reject("external_source_superseded", "External source subscription was superseded");
			if (arming) {
				// Include earlier matching fires if the turn rearmed while this delivery waited for the lock.
				const pending = incoming.generation
					? []
					: ctx.deps.pendingExternalSourceFires
							.listByInstance(ctx.instanceId)
							.filter(
								(row) =>
									row.armingId === incoming.armingId &&
									row.mergeKey === trimToNull(incoming.mergeKey),
							);
				return consume(ctx, arming, pending, incoming);
			}
			const known = findKnownArming(ctx.process.processId, incoming.armingId);
			if (!known)
				return reject(
					"external_source_not_armed",
					`External source '${incoming.armingId}' is not armed for this process`,
				);
			const fire = { ...incoming, ...known };
			const mutation = new Mutation(ctx.process);
			if (terminal(ctx.process)) {
				appendExternalSourceEvent(mutation, "dropped", {
					...unarmedEventData(fire),
					code: "external_source_terminal",
					message: TERMINAL_FIRE_MESSAGE,
				});
				return accept({
					mutation,
					data: { ok: false, code: "external_source_not_armed", error: TERMINAL_FIRE_MESSAGE },
				});
			}
			const { instanceId, armingId, input, event } = fire;
			const mergeKey = trimToNull(fire.mergeKey);
			const existing = mergeKey
				? ctx.deps.pendingExternalSourceFires.getByMergeKey(instanceId, armingId, mergeKey)
				: null;
			const next = { input, event, queuedCount: 1 };
			const pending = existing ? mergePendingFires([existing, next]) : next;
			mutation.write(({ repos: { pendingExternalSourceFires } }) => {
				if (existing) pendingExternalSourceFires.update(existing.id, pending);
				else pendingExternalSourceFires.create({ ...fire, ...pending, mergeKey });
			});
			const { queuedCount } = pending;
			appendExternalSourceEvent(mutation, "queued", { ...unarmedEventData(fire), queuedCount });
			return accept({ mutation, data: { queued: true, armingId, queuedCount } });
		},
	};

	const drainQueued = coalesceByInstance(async (instanceId) => {
		if (!deps.pendingExternalSourceFires.listByInstance(instanceId).length) return;
		await reconcileArmings(instanceId);
		// A failed commit leaves the queue intact. A second command may discard the
		// failed group only if it is still current and has not acquired new input.
		let failed: { key: string; code: string; message: string } | undefined;
		for (;;) {
			let attempted: string | undefined;
			const drain: OperationSpec<{ instanceId: string }, Record<string, unknown>> = {
				kind: "drain_external_source",
				decide(ctx) {
					const rows = ctx.deps.pendingExternalSourceFires.listByInstance(instanceId);
					if (!rows.length || (!terminal(ctx.process) && ctx.process.lifecycleStatus !== "waiting"))
						return reject("external_source_not_armed", "No pending delivery is ready");
					const mutation = new Mutation(ctx.process);
					const active = new Map(
						listArmingsForProcess(ctx.process).map((arming) => [arming.id, arming]),
					);
					const first = rows.find((row) => active.has(row.armingId));
					const arming = first && active.get(first.armingId);
					if (!first || !arming) {
						if (terminal(ctx.process))
							drop(
								mutation,
								rows,
								"external_source_terminal",
								"Queued external source was dropped because the process is terminal",
							);
						else
							drop(
								mutation,
								rows,
								"external_source_no_longer_exposed",
								"Queued external source was dropped because the selected turn no longer exposes that external action",
							);
						return accept({ mutation, data: {} });
					}
					// A concurrent observation exposed this action after the prior reconciliation.
					if (!armingsByInstance.get(instanceId)?.registered.has(arming.id))
						return reject(
							"external_source_superseded",
							"Reconcile the newly armed subscription first",
						);
					const pending = rows.filter(
						(row) => row.armingId === first.armingId && row.mergeKey === first.mergeKey,
					);
					const key = JSON.stringify([
						generationFor(arming),
						...pending.map((row) => [row.id, row.queuedCount]),
					]);
					if (failed) {
						if (failed.key !== key)
							return reject(
								"external_source_superseded",
								"Queued group changed after failed commit",
							);
						drop(mutation, pending, failed.code, failed.message);
						return accept({ mutation, data: {} });
					}
					attempted = key;
					return consume(ctx, arming, pending);
				},
			};
			const result = await deps.commands.run(drain, { instanceId });
			if (result.ok || result.stage === "post_commit") return "progress";
			if (result.code === "external_source_superseded") return "again";
			if (!attempted) return;
			failed = { key: attempted, code: result.code, message: result.message };
		}
	});

	return {
		currentGenerations(instanceId) {
			const process = deps.processes.getById(instanceId);
			return (process ? listArmingsForProcess(process) : []).map((arming) => ({
				id: arming.id,
				generation: generationFor(arming),
			}));
		},
		listArmed(kind: string) {
			return listAllArmed()
				.filter((entry) => entry.source.kind === kind)
				.map((entry) => ({
					id: entry.id,
					instanceId: entry.instanceId,
					processId: entry.processId,
					turnId: entry.turnId,
					externalActionId: entry.externalActionId,
					source: entry.source,
					resolved: entry.resolved,
					generation: generationFor(entry),
				}));
		},
		async observe(input: ExternalObservationInput): Promise<ActionExecutionResultLike> {
			const result = await deps.commands.run(ObserveExternalSource, input);
			if (!result.ok) return externalSourceFailure(result);
			return { ok: true, process: result.process };
		},
		async fire(input: ExternalSourceFireInput): Promise<ActionExecutionResultLike> {
			// Keep queue bookkeeping private to the drain, even for untyped providers.
			const fire: SourceFire = {
				instanceId: input.instanceId,
				armingId: input.armingId,
				generation: input.generation,
				input: normalizeRecord(input.input),
				event: normalizeRecord(input.event),
				mergeKey: input.mergeKey,
			};

			const result = await deps.commands.run(FireExternalSource, fire);
			if (result.data?.ok === false)
				return {
					ok: false,
					stage: "pre_commit",
					code: String(result.data.code),
					error: String(result.data.error ?? "External source failed"),
				};
			if (!result.ok) {
				if (result.code === "process_not_found" && !fire.generation)
					return {
						ok: false,
						stage: "pre_commit",
						code: "external_source_not_armed",
						error: `External source '${fire.armingId}' is not armed`,
					};
				return externalSourceFailure(result);
			}
			if (!fire.generation && !result.data?.queued) await drainQueued(fire.instanceId);
			return { ok: true, process: result.process, data: normalizeRecord(result.data) };
		},
		drainQueued,
		invalidateArmings(instanceId: string) {
			if (allArmingsReconciled) armingsFor(instanceId).current = undefined;
		},
		reconcileArmings,
		reconcileAllArmings,
	};
}
