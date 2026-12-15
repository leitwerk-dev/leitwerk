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
} from "@leitwerk-dev/process-sdk";
import {
	getExternalActionArmingId,
	getExternalActionTransitionTrigger,
	getExternalSourceTransitionId,
	isExternalTurnDefinition,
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
import type { EngineFailure, ProcessEngine } from "./process-engine/types.js";
import { mergeProductRefPatchIntoStateJson } from "./product-ref-state.js";

interface ExternalTransitionRuntime<TParams = unknown, TState = unknown> {
	to?: TurnId;
	complete?: boolean;
	lifecycleStatus?: "completed" | "aborted";
	effect?: ExternalSourceTransition<TParams, TState>["effect"];
	publishInput?: ProcessHumanTurnExternalActionSpec<TParams, TState>["publishInput"];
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

const TERMINAL_STATUSES = new Set(["completed", "aborted"]);

function normalizeRecord(value: unknown): Record<string, unknown> {
	return { ...asUnknownRecord(value) };
}

function isSelectedWaitingTurn(process: ProcessInstance): boolean {
	return process.selectedTurnId !== null && process.lifecycleStatus === "waiting";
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

export function createExternalSourceService(
	deps: ExternalSourceServiceDeps,
): ExternalSourceService {
	const armedIdsByInstance = new Map<string, ReadonlySet<string>>();
	// Providers may poll every 50ms. Startup and after-success reconciliation keep
	// this cache current so polling does not repeatedly decode every process row.
	const currentArmingsByInstance = new Map<string, readonly ResolvedExternalSourceArming[]>();
	const invalidatedArmingInstances = new Set<string>();
	let allArmingsReconciled = false;
	const reconcilingArmingInstances = new Set<string>();
	const reconcileArmingsAgain = new Set<string>();
	const drainingInstances = new Set<string>();
	const drainAgain = new Set<string>();

	function listArmingsForProcess(process: ProcessInstance): ResolvedExternalSourceArming[] {
		if (!isSelectedWaitingTurn(process)) {
			return [];
		}
		const armed: ResolvedExternalSourceArming[] = [];
		const turnId = process.selectedTurnId as TurnId;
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

		if (isExternalTurnDefinition(turnDef)) {
			turnDef.routes.forEach((transition, transitionIndex) => {
				const id = getExternalSourceTransitionId({
					turnId,
					source: transition.source,
					index: transitionIndex,
				});
				armed.push({
					id,
					instanceId: process.id,
					processId: process.processId,
					turnId,
					externalActionId: `${transition.source.kind}:${transitionIndex}`,
					source: transition.source,
					resolved: transition.source.resolve?.({ ...context }),
					transition,
					transitionTrigger: id,
					label: readNonBlankString(transition.source.label),
					description: readNonBlankString(transition.source.description),
					...context,
				});
			});
			return armed;
		}

		for (const [externalActionId, action] of Object.entries(turnDef.externalActions ?? {})) {
			if (action.when && !action.when({ ...context })) {
				continue;
			}
			const id = getExternalActionArmingId({ turnId, externalActionId });
			armed.push({
				id,
				instanceId: process.id,
				processId: process.processId,
				turnId,
				externalActionId,
				source: action.source,
				resolved: action.source.resolve?.({ ...context }),
				transition: action,
				transitionTrigger: getExternalActionTransitionTrigger({ externalActionId }),
				label: action.label ?? readNonBlankString(action.source.label),
				description: action.description ?? readNonBlankString(action.source.description),
				...context,
			});
		}
		return armed;
	}

	function cacheCurrentArmings(
		instanceId: string,
		currentArmings: readonly ResolvedExternalSourceArming[],
	): void {
		invalidatedArmingInstances.delete(instanceId);
		if (currentArmings.length === 0) {
			currentArmingsByInstance.delete(instanceId);
		} else {
			currentArmingsByInstance.set(instanceId, currentArmings);
		}
	}

	function refreshInvalidatedArmings(): void {
		for (const instanceId of [...invalidatedArmingInstances]) {
			const process = deps.processes.getById(instanceId);
			cacheCurrentArmings(instanceId, process ? listArmingsForProcess(process) : []);
		}
	}

	function listAllArmed(): ResolvedExternalSourceArming[] {
		if (!allArmingsReconciled) {
			return deps.processes.listAll().flatMap((process) => listArmingsForProcess(process));
		}
		refreshInvalidatedArmings();
		return [...currentArmingsByInstance.values()].flat();
	}

	function generationFor(arming: ResolvedExternalSourceArming): string {
		return createHash("sha256")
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
	}

	function resolveArming(
		instanceId: string,
		armingId: string,
	): ResolvedExternalSourceArming | null {
		const process = deps.processes.getById(instanceId);
		if (!process) {
			return null;
		}
		return listArmingsForProcess(process).find((entry) => entry.id === armingId) ?? null;
	}

	function findKnownArming(processId: string, armingId: string): KnownExternalArming | null {
		const processDef = deps.processActionRegistry.getProcessGraph(processId);
		if (!processDef) {
			return null;
		}
		for (const [turnId, binding] of processDef.turns) {
			const turnDef = binding.definition;
			if (turnDef.kind !== "external") {
				for (const [externalActionId, action] of Object.entries(turnDef.externalActions ?? {})) {
					if (getExternalActionArmingId({ turnId, externalActionId }) === armingId) {
						return { turnId, externalActionId, sourceKind: action.source.kind };
					}
				}
			} else {
				for (const [index, transition] of turnDef.routes.entries()) {
					const id = getExternalSourceTransitionId({
						turnId,
						source: transition.source,
						index,
					});
					if (id === armingId) {
						return {
							turnId,
							externalActionId: `${transition.source.kind}:${index}`,
							sourceKind: transition.source.kind,
						};
					}
				}
			}
		}
		return null;
	}

	function setRegisteredArmings(instanceId: string, armingIds: ReadonlySet<string>): void {
		if (armingIds.size === 0) {
			armedIdsByInstance.delete(instanceId);
			return;
		}
		armedIdsByInstance.set(instanceId, armingIds);
	}

	const RecordExternalSourceArmings: OperationSpec<
		{ instanceId: string; registeredArmingIds: ReadonlySet<string> },
		ReadonlySet<string>
	> = {
		kind: "record_external_source_armings",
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

	async function reconcileInstanceArmings(
		instanceId: string,
		currentArmings: readonly ResolvedExternalSourceArming[],
	): Promise<void> {
		cacheCurrentArmings(instanceId, currentArmings);

		const registeredArmingIds = armedIdsByInstance.get(instanceId) ?? new Set<string>();
		if (currentArmings.every((entry) => registeredArmingIds.has(entry.id))) {
			setRegisteredArmings(instanceId, new Set(currentArmings.map((entry) => entry.id)));
			return;
		}

		// Nested reconciliation defers to the next pass. Publish only ids committed under the lock.
		const result = await deps.commands.run(RecordExternalSourceArmings, {
			instanceId,
			registeredArmingIds,
		});
		if (result.data && (result.ok || result.stage === "post_commit")) {
			setRegisteredArmings(instanceId, result.data);
		}
		if (!result.ok) throw new Error(result.message);
	}

	async function reconcileArmings(instanceId: string): Promise<void> {
		if (reconcilingArmingInstances.has(instanceId)) {
			reconcileArmingsAgain.add(instanceId);
			return;
		}
		reconcilingArmingInstances.add(instanceId);
		try {
			let iterations = 0;
			do {
				reconcileArmingsAgain.delete(instanceId);
				iterations += 1;
				if (iterations > 20) {
					return;
				}
				const process = deps.processes.getById(instanceId);
				await reconcileInstanceArmings(instanceId, process ? listArmingsForProcess(process) : []);
			} while (reconcileArmingsAgain.has(instanceId));
		} finally {
			reconcilingArmingInstances.delete(instanceId);
			reconcileArmingsAgain.delete(instanceId);
		}
	}

	async function reconcileAllArmings(): Promise<void> {
		const currentProcesses = deps.processes.listAll();
		const currentInstanceIds = new Set(currentProcesses.map((process) => process.id));
		for (const process of currentProcesses) {
			await reconcileArmings(process.id);
		}
		for (const instanceId of [...armedIdsByInstance.keys()]) {
			if (!currentInstanceIds.has(instanceId)) {
				armedIdsByInstance.delete(instanceId);
			}
		}
		for (const instanceId of [...currentArmingsByInstance.keys()]) {
			if (!currentInstanceIds.has(instanceId)) {
				currentArmingsByInstance.delete(instanceId);
			}
		}
		for (const instanceId of [...invalidatedArmingInstances]) {
			if (!currentInstanceIds.has(instanceId)) {
				invalidatedArmingInstances.delete(instanceId);
			}
		}
		allArmingsReconciled = true;
	}

	const FireExternalSource: OperationSpec<
		{
			instanceId: string;
			armingId: string;
			generation?: string;
			input: Record<string, unknown>;
			event: Record<string, unknown>;
			queuedCount?: number;
			pendingFireIds?: readonly string[];
		},
		Record<string, unknown>
	> = {
		kind: "fire_external_source",
		async decide(ctx, input) {
			const arming = resolveArming(input.instanceId, input.armingId);
			if (input.generation && (!arming || generationFor(arming) !== input.generation)) {
				return reject("external_source_superseded", "External source subscription was superseded");
			}
			if (!arming) {
				return reject(
					"external_source_not_armed",
					`External source '${input.armingId}' is not armed for this process`,
				);
			}
			if (
				ctx.process.selectedTurnId !== arming.turnId ||
				ctx.process.lifecycleStatus !== "waiting"
			) {
				return reject(
					"external_source_stale",
					`External source '${input.armingId}' is stale for selected turn '${String(ctx.process.selectedTurnId)}'`,
				);
			}

			const sourceEvent = {
				...armingEventData(arming),
				provider: input.event,
				fireInput: input.input,
			};
			const failedDecision = ({ code, message }: { code: string; message: string }) => {
				// Failed validation must never persist partially queued inputs or effect state.
				const mutation = new Mutation(ctx.process);
				appendExternalSourceEvent(mutation, "failed", { ...sourceEvent, code, message });
				return accept({ mutation, data: { ok: false, code } });
			};
			const targetTurn = arming.transition.to
				? ctx.deps.processGraphs.get(ctx.process.processId)?.turns.get(arming.transition.to)
						?.definition
				: undefined;
			const wakesWorker = targetTurn?.kind === "llm" || targetTurn?.kind === "automatic";
			if (wakesWorker && !targetTurn.waitFor)
				return reject(
					"external_readiness_required",
					"External worker targets must declare waitFor",
				);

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
			if (invalid)
				return failedDecision({ code: "invalid_process_state", message: invalid.message });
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

			for (const id of input.pendingFireIds ?? []) {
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
		},
	};

	const ObserveExternalSource: OperationSpec<ExternalObservationInput> = {
		kind: "observe_external_source",
		decide(ctx, input) {
			const arming = resolveArming(input.instanceId, input.armingId);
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

	const QueueExternalSourceFire: OperationSpec<
		{
			instanceId: string;
			armingId: string;
			known: KnownExternalArming;
			fireInput: Record<string, unknown>;
			fireEvent: Record<string, unknown>;
			mergeKey?: string | null;
		},
		{ queued: true; armingId: string; queuedCount: number }
	> = {
		kind: "queue_external_source_fire",
		decide(ctx, input) {
			if (terminal(ctx.process)) {
				return reject(
					"external_source_terminal",
					"External source fired after the process reached a terminal state",
				);
			}
			const mutation = new Mutation(ctx.process);
			const { instanceId, armingId, known, fireInput, fireEvent } = input;
			const mergeKey = trimToNull(input.mergeKey);
			const existing = mergeKey
				? ctx.deps.pendingExternalSourceFires.getByMergeKey(instanceId, armingId, mergeKey)
				: null;
			const fire = { input: fireInput, event: fireEvent, queuedCount: 1 };
			const pending = existing ? mergePendingFires([existing, fire]) : fire;
			mutation.write(({ repos: { pendingExternalSourceFires } }) => {
				if (existing) pendingExternalSourceFires.update(existing.id, pending);
				else
					pendingExternalSourceFires.create({
						instanceId,
						armingId,
						...known,
						...pending,
						mergeKey,
					});
			});
			const { queuedCount } = pending;
			appendExternalSourceEvent(mutation, "queued", {
				instanceId,
				armingId,
				...known,
				label: null,
				description: null,
				provider: fireEvent,
				fireInput,
				queuedCount,
			});
			return accept({ mutation, data: { queued: true, armingId, queuedCount } });
		},
	};

	const DropExternalSourceFire: OperationSpec<{
		instanceId: string;
		armingId: string;
		known: KnownExternalArming;
		code: string;
		message: string;
		fireInput?: Record<string, unknown>;
		fireEvent?: Record<string, unknown>;
		pendingFireId?: string;
	}> = {
		kind: "drop_external_source_fire",
		decide(ctx, input) {
			const mutation = new Mutation(ctx.process);
			const {
				pendingFireId,
				known: { turnId, externalActionId, sourceKind },
			} = input;
			if (pendingFireId)
				mutation.write(({ repos }) => {
					repos.pendingExternalSourceFires.delete(pendingFireId);
				});
			appendExternalSourceEvent(mutation, "dropped", {
				armingId: input.armingId,
				instanceId: input.instanceId,
				turnId,
				externalActionId,
				sourceKind,
				label: null,
				description: null,
				provider: input.fireEvent,
				fireInput: input.fireInput,
				code: input.code,
				message: input.message,
			});
			return accept({ mutation });
		},
	};

	async function queueFire(input: {
		process: ProcessInstance;
		known: KnownExternalArming;
		armingId: string;
		fireInput: Record<string, unknown>;
		fireEvent: Record<string, unknown>;
		mergeKey?: string | null;
	}): Promise<ActionExecutionResultLike> {
		const result = await deps.commands.run(QueueExternalSourceFire, {
			instanceId: input.process.id,
			armingId: input.armingId,
			known: input.known,
			fireInput: input.fireInput,
			fireEvent: input.fireEvent,
			mergeKey: input.mergeKey ?? null,
		});
		if (!result.ok) return externalSourceFailure(result);
		return {
			ok: true,
			process: result.process,
			data: normalizeRecord(result.data),
		};
	}

	async function fireImmediate(input: {
		instanceId: string;
		armingId: string;
		generation?: string;
		fireInput: Record<string, unknown>;
		fireEvent: Record<string, unknown>;
		queuedCount?: number;
		pendingFireIds?: readonly string[];
	}): Promise<ActionExecutionResultLike> {
		const result = await deps.commands.run(FireExternalSource, {
			instanceId: input.instanceId,
			armingId: input.armingId,
			generation: input.generation,
			input: input.fireInput,
			event: input.fireEvent,
			queuedCount: input.queuedCount,
			pendingFireIds: input.pendingFireIds,
		});
		// A diagnostic can commit even though the fire itself was rejected.
		if (result.data?.ok === false) {
			return {
				ok: false,
				stage: "pre_commit",
				code: String(result.data.code ?? "external_source_failed"),
				error: "External source failed",
			};
		}
		if (!result.ok) return externalSourceFailure(result);
		return { ok: true, process: result.process, data: normalizeRecord(result.data) };
	}

	async function queueOrDrop(input: {
		instanceId: string;
		armingId: string;
		fireInput: Record<string, unknown>;
		fireEvent: Record<string, unknown>;
		mergeKey?: string | null;
	}): Promise<ActionExecutionResultLike> {
		const process = deps.processes.getById(input.instanceId);
		if (!process) {
			return {
				ok: false,
				stage: "pre_commit",
				code: "external_source_not_armed",
				error: `External source '${input.armingId}' is not armed`,
			};
		}
		const known = findKnownArming(process.processId, input.armingId);
		if (!known) {
			return {
				ok: false,
				stage: "pre_commit",
				code: "external_source_not_armed",
				error: `External source '${input.armingId}' is not armed for this process`,
			};
		}
		if (terminal(process)) {
			await deps.commands.run(DropExternalSourceFire, {
				instanceId: input.instanceId,
				armingId: input.armingId,
				known,
				fireInput: input.fireInput,
				fireEvent: input.fireEvent,
				code: "external_source_terminal",
				message: "External source fired after the process reached a terminal state",
			});
			return {
				ok: false,
				stage: "pre_commit",
				code: "external_source_not_armed",
				error: "External source fired after the process reached a terminal state",
			};
		}
		return queueFire({
			process,
			known,
			armingId: input.armingId,
			fireInput: input.fireInput,
			fireEvent: input.fireEvent,
			mergeKey: input.mergeKey,
		});
	}

	async function dropQueuedFires(
		instanceId: string,
		fires: readonly PendingExternalSourceFire[],
		code: string,
		message: string,
	): Promise<void> {
		for (const fire of fires) {
			await deps.commands.run(DropExternalSourceFire, {
				instanceId,
				armingId: fire.armingId,
				known: fire,
				fireInput: fire.input,
				fireEvent: fire.event,
				code,
				message,
				pendingFireId: fire.id,
			});
		}
	}

	async function drainQueued(instanceId: string): Promise<void> {
		if (drainingInstances.has(instanceId)) {
			drainAgain.add(instanceId);
			return;
		}
		drainingInstances.add(instanceId);
		try {
			let iterations = 0;
			do {
				drainAgain.delete(instanceId);
				iterations += 1;
				if (iterations > 20) {
					return;
				}
				const process = deps.processes.getById(instanceId);
				const pending = deps.pendingExternalSourceFires.listByInstance(instanceId);
				if (!process || pending.length === 0) {
					continue;
				}
				if (terminal(process)) {
					await dropQueuedFires(
						instanceId,
						pending,
						"external_source_terminal",
						"Queued external source was dropped because the process is terminal",
					);
					continue;
				}
				await reconcileArmings(instanceId);
				const active = listArmingsForProcess(process);
				const activeIds = new Set(active.map((entry) => entry.id));
				const drainable = pending.find((entry) => activeIds.has(entry.armingId));
				if (!drainable) {
					if (process.lifecycleStatus === "waiting") {
						await dropQueuedFires(
							instanceId,
							pending,
							"external_source_no_longer_exposed",
							"Queued external source was dropped because the selected turn no longer exposes that external action",
						);
					}
					continue;
				}
				const group = pending.filter(
					(entry) => entry.armingId === drainable.armingId && entry.mergeKey === drainable.mergeKey,
				);
				const merged = mergePendingFires(group);
				const result = await fireImmediate({
					instanceId,
					armingId: drainable.armingId,
					fireInput: merged.input,
					fireEvent: merged.event,
					queuedCount: merged.queuedCount,
					pendingFireIds: group.map((pendingFire) => pendingFire.id),
				});
				if (result.stage === "pre_commit") {
					await dropQueuedFires(
						instanceId,
						group,
						result.code ?? "external_source_failed",
						result.error,
					);
				} else {
					// The committed fire removed its rows even if a hook failed before requesting a drain.
					drainAgain.add(instanceId);
				}
			} while (drainAgain.has(instanceId));
		} finally {
			drainingInstances.delete(instanceId);
			drainAgain.delete(instanceId);
		}
	}

	return {
		currentGenerations(instanceId) {
			const process = deps.processes.getById(instanceId);
			return (process ? listArmingsForProcess(process) : []).map((arming) => ({
				id: arming.id,
				generation: generationFor(arming),
			}));
		},
		listArmed(kind: string) {
			const armed = listAllArmed();
			return armed
				.filter((entry) => entry.source.kind === kind)
				.map(
					({
						transition: _transition,
						transitionTrigger: _transitionTrigger,
						label: _label,
						description: _description,
						process: _process,
						projects: _projects,
						params: _params,
						state: _state,
						...entry
					}) => ({
						...entry,
						generation: generationFor({
							...entry,
							process: _process,
						} as ResolvedExternalSourceArming),
					}),
				);
		},
		async observe(input: ExternalObservationInput): Promise<ActionExecutionResultLike> {
			const result = await deps.commands.run(ObserveExternalSource, input);
			if (!result.ok) return externalSourceFailure(result);
			return { ok: true, process: result.process };
		},
		async fire(input: ExternalSourceFireInput): Promise<ActionExecutionResultLike> {
			const fire = {
				instanceId: input.instanceId,
				armingId: input.armingId,
				generation: input.generation,
				fireInput: normalizeRecord(input.input),
				fireEvent: normalizeRecord(input.event),
			};
			if (input.generation) return fireImmediate(fire);
			const active = resolveArming(input.instanceId, input.armingId);
			const result = active ? await fireImmediate(fire) : null;
			if (
				!result ||
				(!result.ok &&
					(result.code === "external_source_stale" || result.code === "external_source_not_armed"))
			) {
				return queueOrDrop({ ...fire, mergeKey: input.mergeKey });
			}
			if (result.ok) {
				await drainQueued(input.instanceId);
			}
			return result;
		},
		drainQueued,
		invalidateArmings(instanceId: string) {
			if (allArmingsReconciled) invalidatedArmingInstances.add(instanceId);
		},
		reconcileArmings,
		reconcileAllArmings,
	};
}
