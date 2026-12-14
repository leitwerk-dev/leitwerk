import {
	type MappedTurnItemRef,
	type ProcessInstance,
	type ProcessProject,
	type ProcessTurnRecord,
	parseProcessStateJsonLenient,
	areSemanticEntryRefsEqual as sameEntryRef,
	type TurnOutcomePayload,
} from "@leitwerk-dev/domain";
import {
	applyOutcomeContract,
	isAutomaticTurnDefinition,
	isLlmTurnDefinition,
	parseStructuralProcessState,
	type ResolvedOutcomeContract,
	resolveOutcomeContract,
	SafeOutcomePlanningError,
} from "@leitwerk-dev/process-sdk";
import type { RepositoryBundle } from "../../db/repositories.js";
import {
	checkTurnOutcomeAvailability,
	validateTurnOutcome,
} from "../../domain-logic/outcome-tools.js";
import { findOutcomeTransition } from "../../domain-logic/process-state-machine.js";
import { captureLeafOutcomeSnapshot } from "../../leaf-outcome-snapshot-capture.js";
import type { ProcessActionRegistry } from "../../process-action-registry.js";
import {
	appendProcessEffects,
	appendProcessEvent,
	applyProcessPatchField,
	createWrites,
	isWriteBuildFailure,
	mergeWrites,
	type WriteBuildFailure,
	type WriteBuildResult,
	type Writes,
} from "../../process-engine/writes/writes.js";
import { getProcessTurnGraph, type ProcessGraphRegistry } from "../../process-graph.js";
import { validateQueuedProcessInput } from "../../process-input-dispatch.js";
import {
	mergeProductRefPatchIntoStateJson as applyProductRefPatch,
	deriveTurnOutcomeProductRefPatch,
} from "../../product-ref-state.js";
import {
	mergeSemanticEntryRefPatchIntoStateJson as applySemanticEntryRefPatch,
	deriveTurnOutcomeSemanticEntryRefPatch,
} from "../../semantic-entry-ref-state.js";
import type { TurnRecordMarkdownLookup } from "../../turn-result-markdown.js";
import { accept, reject, validateTurnCorrelation } from "../decision.js";
import { buildMappedItemOutcomeWrites } from "../mapped-turns.js";
import { defineOperation } from "../operation.js";
import {
	buildServerTransitionWrites,
	transitionStartReferences,
} from "../writes/build-server-transition-writes.js";
import { buildTurnSelectionWrites } from "../writes/build-turn-selection-writes.js";
import { createDeferredExtensionEvent } from "../writes/deferred-extension-events.js";
import { createProcessPlanCollector } from "../writes/process-plan-collector.js";

function hasExplicitTurnSelectionChange(process: ProcessInstance, writes: Writes): boolean {
	return (
		writes.processPatch.selectedTurnId !== undefined &&
		writes.processPatch.selectedTurnId !== process.selectedTurnId
	);
}

function loadPreparedData(
	process: ProcessInstance,
	payload: TurnOutcomePayload,
	events?: Pick<RepositoryBundle, "events">["events"],
): unknown {
	const preparationEvent = events
		?.listByInstanceTurnRecordEventTypes(process.id, payload.turnRecordId, ["turn.prepared"])
		.at(-1);
	return preparationEvent?.data &&
		typeof preparationEvent.data === "object" &&
		"data" in preparationEvent.data
		? preparationEvent.data.data
		: undefined;
}

async function buildProcessTurnOutcomeEffectWrites(
	processGraphs: ProcessGraphRegistry,
	process: ProcessInstance,
	projects: readonly ProcessProject[],
	payload: TurnOutcomePayload,
	processActionRegistry: ProcessActionRegistry,
	turnRecords: TurnRecordMarkdownLookup,
	events?: Pick<RepositoryBundle, "events">["events"],
): Promise<WriteBuildResult> {
	const serverDef = processActionRegistry.getServerDefinition(process.processId);
	const handlers = serverDef?.turnOutcomeHandlers.get(payload.turnId) ?? [];

	const { params, state } = processActionRegistry.resolveContextData(process.processId, process);
	const plan = createProcessPlanCollector({ process, projects, params, state, turnRecords });
	const prepared = loadPreparedData(process, payload, events);

	for (const handler of handlers) {
		try {
			await handler(
				{
					turnRecordId: payload.turnRecordId,
					turnId: payload.turnId,
					outcome: payload.outcome,
					params: payload.params ?? {},
					turnResultMarkdown: payload.turnResultMarkdown ?? null,
					...(prepared !== undefined ? { prepared } : {}),
				},
				plan.context,
			);
		} catch (error) {
			if (error instanceof SafeOutcomePlanningError) {
				return { ok: false, code: error.code, message: error.message };
			}
			throw error;
		}
	}

	for (const queuedInput of plan.queuedInputs) {
		const validationError = validateQueuedProcessInput(queuedInput);
		if (validationError) {
			return { ok: false, code: "invalid_process_state", message: validationError };
		}
	}

	const effectWrites = createWrites({ queuedInputs: plan.queuedInputs });
	const transitionRequest = plan.transitionRequest;
	const transitionWrites = transitionRequest
		? buildServerTransitionWrites(processGraphs, process, transitionRequest)
		: createWrites();
	if (isWriteBuildFailure(transitionWrites)) {
		return transitionWrites;
	}

	for (const effects of plan.lifecycleEffects) {
		appendProcessEffects(effectWrites, { ...process, ...effectWrites.processPatch }, effects);
	}
	for (const emitted of plan.emittedEvents) {
		effectWrites.events.push({
			instanceId: process.id,
			eventType: emitted.type,
			data: { ...emitted.payload },
		});
		effectWrites.extensionEvents.push(emitted);
	}

	return mergeWrites(effectWrites, transitionWrites);
}

/** @internal */
export interface TurnOutcomePlanningInput {
	/** Frozen declarations from the accepted start. @internal */
	outcomeContract?: Record<string, unknown>;
	/** @internal */
	process: ProcessInstance;
	/** @internal */
	projects: readonly ProcessProject[];
	/** @internal */
	payload: TurnOutcomePayload;
	/** @internal */
	turnRecords: TurnRecordMarkdownLookup;
	/** @internal */
	processGraphs: ProcessGraphRegistry;
	/** @internal */
	processActionRegistry: ProcessActionRegistry;
	/** @internal */
	events?: Pick<RepositoryBundle, "events">["events"];
	/** @internal */
	mappedRuns?: RepositoryBundle["mappedRuns"];
	/** Mapped item executed by the accepted start, when any. @internal */
	iteration?: MappedTurnItemRef | null;
}

/** @internal */
export async function buildTurnOutcomeWrites(
	input: TurnOutcomePlanningInput,
): Promise<WriteBuildResult> {
	const knownProjectKeys = new Set(input.projects.map((project) => project.key));
	let turnDefinition = input.processActionRegistry.getTurnDefinition(
		input.process.processId,
		input.payload.turnId,
	);
	if (turnDefinition?.kind === "llm") {
		try {
			let snapshot = input.outcomeContract;
			if (!snapshot) {
				const ref = input.iteration;
				const item = ref ? input.mappedRuns?.getItem(ref.runId, ref.itemIndex) : undefined;
				const run = ref ? input.mappedRuns?.getById(ref.runId) : undefined;
				snapshot = {
					...resolveOutcomeContract(
						turnDefinition,
						input.processActionRegistry.resolveContextData(input.process.processId, input.process),
						ref && item && run
							? {
									...ref,
									item: JSON.parse(item.itemJson),
									itemLabel: item.label,
									itemCount: run.itemCount,
								}
							: undefined,
					),
				};
			}
			turnDefinition = applyOutcomeContract(turnDefinition, snapshot);
		} catch (error) {
			return {
				ok: false,
				code: "invalid_outcome_contract",
				message: error instanceof Error ? error.message : "Invalid outcome contract",
			};
		}
	}
	const availabilityError = checkTurnOutcomeAvailability(
		input.processGraphs,
		turnDefinition,
		input.payload.turnId,
		input.payload.outcome,
		input.process.processId,
		input.process.selectedTurnId,
	);
	if (availabilityError) {
		return availabilityError;
	}
	const validationError = validateTurnOutcome(input.payload, turnDefinition, knownProjectKeys);
	if (validationError) {
		return validationError;
	}

	const baseWrites = createWrites();
	appendProcessEvent(baseWrites, input.process, {
		eventType: "turn_outcome_recorded",
		level: "info",
		message: `Recorded turn outcome ${input.payload.turnId}.${input.payload.outcome}`,
		data: {
			turnRecordId: input.payload.turnRecordId,
			turnId: input.payload.turnId,
			outcome: input.payload.outcome,
			params: input.payload.params,
		},
	});

	if (input.payload.state !== undefined) {
		applyProcessPatchField(
			baseWrites,
			{ stateJson: input.process.stateJson },
			"stateJson",
			JSON.stringify(input.payload.state),
		);
	}
	const processForEffects: ProcessInstance = { ...input.process, ...baseWrites.processPatch };
	const outcomeEvent = createDeferredExtensionEvent(input.process.id, "turn_outcome", {
		turnRecordId: input.payload.turnRecordId,
		turnId: input.payload.turnId,
		outcome: input.payload.outcome,
		params: input.payload.params ?? {},
		turnResultMarkdown: input.payload.turnResultMarkdown ?? null,
	});

	const mappedSpec = turnDefinition?.kind === "llm" ? turnDefinition.forEach : undefined;
	if (mappedSpec) {
		const mappedWrites = await buildMappedItemOutcomeWrites({
			processGraphs: input.processGraphs,
			registry: input.processActionRegistry,
			mappedRuns: input.mappedRuns,
			process: processForEffects,
			projects: input.projects,
			payload: input.payload,
			spec: mappedSpec,
			iteration: input.iteration,
			prepared: loadPreparedData(processForEffects, input.payload, input.events),
		});
		if (isWriteBuildFailure(mappedWrites)) {
			return mappedWrites;
		}
		const writes = mergeWrites(baseWrites, mappedWrites);
		writes.extensionEvents.push(outcomeEvent);
		return writes;
	}

	const effectWrites = await buildProcessTurnOutcomeEffectWrites(
		input.processGraphs,
		processForEffects,
		input.projects,
		input.payload,
		input.processActionRegistry,
		input.turnRecords,
		input.events,
	);
	if (isWriteBuildFailure(effectWrites)) {
		return effectWrites;
	}

	let writes = mergeWrites(baseWrites, effectWrites);
	let candidateProcess: ProcessInstance = { ...input.process, ...writes.processPatch };

	if (
		candidateProcess.selectedTurnId === input.payload.turnId &&
		candidateProcess.lifecycleStatus === "active" &&
		!hasExplicitTurnSelectionChange(input.process, effectWrites)
	) {
		const outcomeTransition = findOutcomeTransition(
			input.processGraphs,
			candidateProcess.processId,
			input.payload.turnId,
			input.payload.outcome,
		);
		if (outcomeTransition) {
			const transitionWrites = buildTurnSelectionWrites(input.processGraphs, candidateProcess, {
				fromTurnId: candidateProcess.selectedTurnId,
				toTurnId: outcomeTransition.toTurnId,
				...(outcomeTransition.lifecycleStatus !== undefined
					? { lifecycleStatus: outcomeTransition.lifecycleStatus }
					: {}),
				state: undefined,
			});
			if (isWriteBuildFailure(transitionWrites)) {
				return transitionWrites;
			}
			writes = mergeWrites(writes, transitionWrites);
			candidateProcess = { ...candidateProcess, ...transitionWrites.processPatch };
		}
	}

	writes.extensionEvents.push(outcomeEvent);

	return writes;
}

export interface TurnOutcomeInput {
	instanceId: string;
	payload: TurnOutcomePayload;
	onRecorded?: () => void;
}

function writeBuildFailure(code: string, message: string): WriteBuildFailure {
	return { ok: false, code, message };
}

function validateRequiredTurnResultMarkdown(input: {
	payload: TurnOutcomePayload;
	required: boolean;
}): WriteBuildFailure | null {
	if (!input.required) {
		return null;
	}
	if (
		typeof input.payload.turnResultMarkdown !== "string" ||
		input.payload.turnResultMarkdown.trim() === ""
	) {
		return writeBuildFailure(
			"turn_result_markdown_missing",
			`Turn '${input.payload.turnId}' requires non-empty turn-result markdown`,
		);
	}
	return null;
}

function validatePublishedProductOutcome(input: {
	process: Pick<ProcessInstance, "id" | "processId">;
	payload: TurnOutcomePayload;
	publishedProduct: string | null;
}): WriteBuildFailure | null {
	if (!input.publishedProduct) {
		return null;
	}
	const resultPiEntryId = input.payload.resultPiEntryId?.trim();
	if (!resultPiEntryId) {
		return writeBuildFailure(
			"published_product_result_entry_missing",
			`Turn '${input.payload.turnId}' publishes product '${input.publishedProduct}' but did not report a result entry`,
		);
	}
	if (
		typeof input.payload.turnResultMarkdown !== "string" ||
		input.payload.turnResultMarkdown.trim() === ""
	) {
		return writeBuildFailure(
			"published_product_markdown_missing",
			`Turn '${input.payload.turnId}' publishes product '${input.publishedProduct}' but did not report non-empty turn-result markdown`,
		);
	}
	return null;
}

function resolveOutcomePublication(input: {
	processGraphs: TurnOutcomeContextProcessGraphs;
	processId: string;
	turnId: string;
	outcome: string;
	turnPublishedProduct: string | null;
	outcomeContract?: ResolvedOutcomeContract;
}): {
	productName: string | null;
	markdownParameterName: string | null;
	resultSummaryParameter?: string;
} {
	if (input.outcomeContract) {
		const outcome = input.outcomeContract.outcomes[input.outcome];
		return {
			productName: outcome?.publishedProduct ?? input.outcomeContract.publishedProduct,
			markdownParameterName: outcome?.turnResultMarkdownParameter ?? null,
			resultSummaryParameter: outcome?.resultSummaryParameter,
		};
	}
	const definition = input.processGraphs.get(input.processId)?.turns.get(input.turnId)?.definition;
	if (!definition || (!isLlmTurnDefinition(definition) && !isAutomaticTurnDefinition(definition))) {
		return { productName: input.turnPublishedProduct, markdownParameterName: null };
	}
	const outcome = definition.outcomes?.[input.outcome];
	return {
		productName: outcome?.publishedProduct ?? input.turnPublishedProduct,
		markdownParameterName: outcome?.turnResultMarkdownParameter ?? null,
		resultSummaryParameter: outcome?.resultSummaryParameter,
	};
}

function resolveEffectiveOutcomePayload(input: {
	payload: TurnOutcomePayload;
	publication: {
		productName: string | null;
		markdownParameterName: string | null;
		resultSummaryParameter?: string;
	};
}): TurnOutcomePayload {
	let turnResultMarkdown = input.payload.turnResultMarkdown;
	if (
		(typeof turnResultMarkdown !== "string" || turnResultMarkdown.trim() === "") &&
		input.publication.markdownParameterName
	) {
		const value = input.payload.params[input.publication.markdownParameterName];
		if (typeof value === "string" && value.trim() !== "") {
			turnResultMarkdown = value;
		}
	}
	let resultPiEntryId = input.payload.resultPiEntryId;
	if (
		input.publication.productName &&
		(typeof resultPiEntryId !== "string" || resultPiEntryId.trim() === "") &&
		input.payload.turnType === "automatic"
	) {
		resultPiEntryId = `${input.payload.turnType}:${input.payload.turnRecordId}:${input.publication.productName}`;
	}
	return {
		...input.payload,
		...(input.publication.resultSummaryParameter &&
		typeof input.payload.params[input.publication.resultSummaryParameter] === "string"
			? { resultSummary: String(input.payload.params[input.publication.resultSummaryParameter]) }
			: {}),
		...(turnResultMarkdown !== input.payload.turnResultMarkdown ? { turnResultMarkdown } : {}),
		...(resultPiEntryId !== input.payload.resultPiEntryId ? { resultPiEntryId } : {}),
	};
}

type TurnOutcomeContextProcessGraphs = Parameters<typeof getProcessTurnGraph>[0];

export const TurnOutcome = defineOperation<"turn_outcome", TurnOutcomeInput, void>({
	kind: "turn_outcome",
	label: "Turn outcome",
	afterRecord(input) {
		input.onRecorded?.();
	},
	async decide(ctx, input) {
		const currentStart =
			ctx.process.currentExecution?.kind === "worker_start"
				? ctx.deps.turnStarts.getById(ctx.process.currentExecution.id)
				: null;
		const outcomeContract =
			currentStart?.state.kind === "accepted" && currentStart.state.start?.kind === "llm"
				? (currentStart.state.start.outcomeContract as unknown as
						| ResolvedOutcomeContract
						| undefined)
				: undefined;
		const initialPayload = input.payload;
		const turnGraph = getProcessTurnGraph(
			ctx.deps.processGraphs,
			ctx.process.processId,
			initialPayload.turnId,
		);
		const resultSemanticRef = turnGraph?.resultSemanticRef ?? null;
		const publication = resolveOutcomePublication({
			processGraphs: ctx.deps.processGraphs,
			processId: ctx.process.processId,
			turnId: initialPayload.turnId,
			outcome: initialPayload.outcome,
			turnPublishedProduct: turnGraph?.publishedProduct ?? null,
			outcomeContract,
		});
		const payload = resolveEffectiveOutcomePayload({ payload: initialPayload, publication });
		const publishedProduct = publication.productName;
		const expected =
			currentStart?.state.kind === "accepted" ? currentStart.state.turnRecordId : null;
		const correlationError = validateTurnCorrelation("outcome", payload.turnRecordId, expected);
		if (correlationError) return correlationError;
		const leitwerkMetadata = ctx.process.metadata?._leitwerk as Record<string, unknown> | undefined;
		if (
			leitwerkMetadata?.requiresExternalReceipt === true &&
			(!ctx.process.externalId || !ctx.process.externalUrl)
		) {
			return reject(
				"ticket_receipt_missing",
				"Ticket creation cannot complete until a valid ticket receipt has been recorded",
			);
		}
		const requiredMarkdownError = validateRequiredTurnResultMarkdown({
			payload,
			required: outcomeContract
				? outcomeContract.turnResultMarkdown?.mode !== "none" &&
					outcomeContract.turnResultMarkdown?.required === true
				: turnGraph?.turnResultMarkdownRequired === true,
		});
		if (requiredMarkdownError) {
			return reject(requiredMarkdownError.code, requiredMarkdownError.message);
		}
		const publishedProductError = validatePublishedProductOutcome({
			process: ctx.process,
			payload,
			publishedProduct,
		});
		if (publishedProductError) {
			return reject(publishedProductError.code, publishedProductError.message);
		}

		const processActionRegistry = ctx.deps.getProcessActionRegistry?.();
		if (!processActionRegistry) {
			return reject(
				"registry_not_ready",
				`Turn outcome handlers are not available for process '${ctx.process.processId}'`,
			);
		}
		const processUiRegistry = ctx.deps.getProcessUiRegistry?.();
		const projects = ctx.deps.projects.listByInstance(input.instanceId);
		const recordedAt = new Date().toISOString();
		const baseWrites = createWrites();
		const milestoneAnnotationKey = `turn_milestone:${payload.turnRecordId}`;
		const milestoneReferences = [
			{ kind: "turn_record" as const, turnRecordId: payload.turnRecordId, role: "subject" },
			...(payload.resultPiEntryId
				? [
						{
							kind: "entry" as const,
							entryId: payload.resultPiEntryId,
							role: "subject",
						},
					]
				: []),
		];
		const existingMilestone = ctx.deps.turnAnnotations.findByKey(
			input.instanceId,
			milestoneAnnotationKey,
		);
		const milestonePayload = {
			...existingMilestone?.payload,
			turnId: payload.turnId,
			turnType: payload.turnType ?? "llm",
			pathType: payload.pathType ?? "primary",
			outcome: payload.outcome,
			...(typeof payload.resultSummary === "string" && payload.resultSummary.trim()
				? { resultSummary: payload.resultSummary.trim() }
				: {}),
			...(resultSemanticRef ? { resultSemanticRef } : {}),
		};

		if (existingMilestone) {
			baseWrites.turnAnnotationWrites.push({
				kind: "update",
				id: existingMilestone.id,
				input: {
					annotationType: "turn_milestone",
					annotationKey: milestoneAnnotationKey,
					references: milestoneReferences,
					payload: milestonePayload,
				},
			});
		} else {
			baseWrites.turnAnnotationWrites.push({
				kind: "create",
				input: {
					instanceId: input.instanceId,
					annotationType: "turn_milestone",
					annotationKey: milestoneAnnotationKey,
					references: milestoneReferences,
					payload: milestonePayload,
				},
			});
		}
		const existing = ctx.deps.turnRecords.getById(payload.turnRecordId);
		const completion = {
			turnType: payload.turnType,
			status: "succeeded" as const,
			resultPiEntryId: payload.resultPiEntryId ?? null,
			turnResultMarkdown: payload.turnResultMarkdown ?? null,
			endedAt: recordedAt,
		};
		const completedTurnRecord: ProcessTurnRecord = {
			...(existing ?? {
				id: payload.turnRecordId,
				instanceId: input.instanceId,
				turnId: payload.turnId,
				attemptNumber: 1,
				parentTurnRecordId: null,
				pathType: payload.pathType ?? "primary",
				forkPiEntryId: payload.forkPiEntryId ?? null,
				modelProfileId: null,
				startedAt: recordedAt,
			}),
			...completion,
			turnType: existing ? (payload.turnType ?? existing.turnType) : payload.turnType,
			errorSummary: null,
			errorClass: null,
		};
		if (existing) {
			baseWrites.turnRecordWrites.push({
				kind: "update",
				id: payload.turnRecordId,
				input: completion,
			});
		} else {
			const { modelProfileId, ...recordInput } = completedTurnRecord;
			baseWrites.turnRecordWrites.push({
				kind: "create",
				input: {
					...recordInput,
					...(modelProfileId !== null ? { modelProfileId } : {}),
				},
			});
		}
		applyProcessPatchField(baseWrites, ctx.process, "currentExecution", null);
		if (ctx.process.lifecycleStatus === "error") {
			applyProcessPatchField(baseWrites, ctx.process, "lifecycleStatus", "active");
		}

		const candidateProcess = { ...ctx.process, ...baseWrites.processPatch };
		const outcomeWrites = await buildTurnOutcomeWrites({
			process: candidateProcess,
			projects,
			payload,
			turnRecords: ctx.deps.turnRecords,
			events: ctx.deps.events,
			processGraphs: ctx.deps.processGraphs,
			processActionRegistry,
			mappedRuns: ctx.deps.mappedRuns,
			iteration: currentStart?.iteration ?? null,
			outcomeContract: outcomeContract ? { ...outcomeContract } : undefined,
		});
		if (isWriteBuildFailure(outcomeWrites)) {
			return reject(outcomeWrites.code, outcomeWrites.message);
		}

		Object.assign(milestonePayload, {
			...(outcomeWrites.processPatch.selectedTurnId !== undefined
				? { selectedTurnIdAfter: outcomeWrites.processPatch.selectedTurnId }
				: {}),
			...transitionStartReferences(outcomeWrites),
		});
		const mergedWrites = mergeWrites(baseWrites, outcomeWrites);
		const semanticEntryRefPatch = deriveTurnOutcomeSemanticEntryRefPatch({
			turnRecordId: payload.turnRecordId,
			resultSemanticRef,
			pathType: payload.pathType ?? "primary",
			resultPiEntryId: payload.resultPiEntryId ?? null,
			rootEntryId: payload.rootEntryId,
		});
		const productRefPatch = deriveTurnOutcomeProductRefPatch({
			turnRecordId: payload.turnRecordId,
			publishedProduct,
			resultPiEntryId: payload.resultPiEntryId ?? null,
		});
		const semanticStateJson = applySemanticEntryRefPatch(
			mergedWrites.processPatch.stateJson ?? ctx.process.stateJson,
			semanticEntryRefPatch,
			{ fallbackStateJson: ctx.process.stateJson },
		);
		const productStateJson = applyProductRefPatch(
			semanticStateJson ?? mergedWrites.processPatch.stateJson ?? ctx.process.stateJson,
			productRefPatch,
			{ fallbackStateJson: ctx.process.stateJson },
		);
		const nextStateJson = productStateJson ?? semanticStateJson;
		if (nextStateJson !== null) {
			applyProcessPatchField(
				mergedWrites,
				{ stateJson: mergedWrites.processPatch.stateJson ?? ctx.process.stateJson },
				"stateJson",
				nextStateJson,
			);
		}

		const previousState = parseStructuralProcessState(
			parseProcessStateJsonLenient(ctx.process.stateJson),
		);
		const nextState = parseStructuralProcessState(
			parseProcessStateJsonLenient(mergedWrites.processPatch.stateJson ?? ctx.process.stateJson),
		);
		const previousSemanticEntryRefs = previousState.semanticEntryRefs;
		const nextSemanticEntryRefs = nextState.semanticEntryRefs;
		const previousPrimaryLeaf = previousSemanticEntryRefs.currentPrimaryPathLeaf;
		const nextPrimaryLeaf = nextSemanticEntryRefs.currentPrimaryPathLeaf;
		const previousResultSemanticRef = resultSemanticRef
			? previousSemanticEntryRefs[resultSemanticRef]
			: null;
		const nextResultSemanticRef = resultSemanticRef
			? nextSemanticEntryRefs[resultSemanticRef]
			: null;
		const automaticLeafOutcomeCaptureTarget =
			payload.turnType === "automatic"
				? {
						entryId: `automatic:${payload.turnRecordId}`,
						turnRecordId: payload.turnRecordId,
					}
				: null;
		const leafOutcomeCaptureTarget =
			processUiRegistry && ctx.deps.sessionReader
				? (payload.pathType ?? "primary") === "primary" &&
					nextPrimaryLeaf &&
					!sameEntryRef(previousPrimaryLeaf, nextPrimaryLeaf) &&
					ctx.deps.leafOutcomeSnapshots.getByInstanceAndLeafEntryId(
						input.instanceId,
						nextPrimaryLeaf.entryId,
					) === null
					? nextPrimaryLeaf
					: resultSemanticRef &&
							nextResultSemanticRef &&
							!sameEntryRef(previousResultSemanticRef, nextResultSemanticRef) &&
							ctx.deps.leafOutcomeSnapshots.getByInstanceAndLeafEntryId(
								input.instanceId,
								nextResultSemanticRef.entryId,
							) === null
						? nextResultSemanticRef
						: automaticLeafOutcomeCaptureTarget &&
								ctx.deps.leafOutcomeSnapshots.getByInstanceAndLeafEntryId(
									input.instanceId,
									automaticLeafOutcomeCaptureTarget.entryId,
								) === null
							? automaticLeafOutcomeCaptureTarget
							: null
				: null;
		if (leafOutcomeCaptureTarget && processUiRegistry && ctx.deps.sessionReader) {
			const capturedProcess = {
				...ctx.process,
				...mergedWrites.processPatch,
				stateJson: mergedWrites.processPatch.stateJson ?? ctx.process.stateJson,
			};
			const mappedWrite = mergedWrites.mappedRunWrites.find(
				(write) =>
					write.kind === "complete_item" && write.input.turnRecordId === completedTurnRecord.id,
			);
			const snapshotInput = await captureLeafOutcomeSnapshot({
				...(mappedWrite?.kind === "complete_item"
					? { mappedResult: JSON.parse(mappedWrite.input.resultJson) as unknown }
					: {}),
				process: capturedProcess,
				projects,
				processActionRegistry,
				processUiRegistry,
				turnRecords: ctx.deps.turnRecords,
				sessionReader: ctx.deps.sessionReader,
				leaf: leafOutcomeCaptureTarget,
				turnRecord: completedTurnRecord,
				anchoredAt: completedTurnRecord.endedAt ?? recordedAt,
			});
			if (snapshotInput) {
				mergedWrites.leafOutcomeSnapshotWrites.push({
					kind: "create",
					input: snapshotInput,
				});
			}
		}

		return accept({ writes: mergedWrites });
	},
});
