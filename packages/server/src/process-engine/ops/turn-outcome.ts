import { isDeepStrictEqual } from "node:util";
import {
	areSemanticEntryRefsEqual,
	isUnknownRecord,
	type ProcessInstance,
	type ProcessProject,
	type ProcessSemanticEntryRefKey,
	type ProcessTurnRecord,
	parseSemanticEntryRefsFromStateJsonLenient,
	type TurnAnnotationReference,
	type TurnOutcomePayload,
	type TurnStartRecord,
	trimString,
} from "@leitwerk-dev/domain";
import {
	applyOutcomeContract,
	type MappedLlmTurnSpec,
	resolveOutcomeContract,
	SafeOutcomePlanningError,
	stripNullOptionalOutcomeParameters,
	type TurnDefinition,
} from "@leitwerk-dev/process-sdk";
import { validateTurnOutcome } from "../../domain-logic/outcome-tools.js";
import { findOutcomeTransition } from "../../domain-logic/process-state-machine.js";
import { captureLeafOutcomeSnapshot } from "../../leaf-outcome-snapshot-capture.js";
import type { ProcessActionRegistry } from "../../process-action-registry.js";
import {
	deriveTurnOutcomeProductRefPatch,
	mergeProductRefPatchIntoStateJson,
} from "../../product-ref-state.js";
import {
	deriveTurnOutcomeSemanticEntryRefPatch,
	mergeSemanticEntryRefPatchIntoStateJson,
} from "../../semantic-entry-ref-state.js";
import { readTurnRecovery } from "../../turn-recovery-history.js";
import {
	accept,
	admitTerminalReport,
	type OperationSpec,
	type RejectedDecision,
	reject,
} from "../decision.js";
import { applyMappedItemOutcome, mappedIteration } from "../mapped-turns.js";
import { createDeferredExtensionEvent, Mutation } from "../mutation.js";
import { createProcessPlan, selectTurn, transitionStartReferences } from "../transitions.js";
import type { ProcessEngineDeps } from "../types.js";

export interface TurnOutcomeInput {
	instanceId: string;
	payload: TurnOutcomePayload;
	onRecorded?: () => void;
}

function resolveDefinition(
	deps: ProcessEngineDeps,
	registry: ProcessActionRegistry,
	process: ProcessInstance,
	start: TurnStartRecord,
	turnId: string,
) {
	const definition = registry.getTurnDefinition(process.processId, turnId);
	if (definition?.kind !== "llm") return definition;
	// Validate against exactly the tools the worker saw. Older accepted starts
	// can lack a frozen contract and need the same mapped item as at preparation.
	const accepted = start.state.kind === "accepted" ? start.state.start : undefined;
	if (accepted?.kind === "llm" && accepted.outcomeContract)
		return applyOutcomeContract(definition, accepted.outcomeContract);
	const ref = start.iteration;
	const item = ref ? deps.mappedRuns?.getItem(ref.runId, ref.itemIndex) : undefined;
	const run = ref ? deps.mappedRuns?.getById(ref.runId) : undefined;
	const snapshot = resolveOutcomeContract(
		definition,
		registry.resolveContextData(process.processId, process),
		item && run ? mappedIteration(run.id, run.itemCount, item) : undefined,
	);
	return applyOutcomeContract(definition, snapshot);
}

function normalizeOutcomePayloadParams(
	payload: TurnOutcomePayload,
	definition: TurnDefinition,
): TurnOutcomePayload {
	if (
		(definition.kind !== "llm" && definition.kind !== "automatic") ||
		!isUnknownRecord(payload.params)
	)
		return payload;
	const outcomeSpec = definition.outcomes?.[payload.outcome];
	if (!outcomeSpec) return payload;
	const params = stripNullOptionalOutcomeParameters(outcomeSpec.parameters, payload.params);
	return params === payload.params ? payload : { ...payload, params };
}

/** Compare a replay against the original start, even after the process has advanced. @internal */
export function matchesOutcomeParams(
	deps: ProcessEngineDeps,
	startId: string | null,
	payload: TurnOutcomePayload,
	accepted: unknown,
): boolean {
	if (!isUnknownRecord(accepted) || !startId) return false;
	const process = deps.processes.getById(payload.instanceId);
	const start = deps.turnStarts.getById(startId);
	const registry = deps.getProcessActionRegistry?.();
	if (!registry || !process || !start || start.instanceId !== process.id) return false;
	try {
		const definition = resolveDefinition(deps, registry, process, start, payload.turnId);
		if (!definition) return false;
		return isDeepStrictEqual(
			normalizeOutcomePayloadParams({ ...payload, params: accepted }, definition).params,
			normalizeOutcomePayloadParams(payload, definition).params,
		);
	} catch {
		return false;
	}
}

function resolvePublication(payload: TurnOutcomePayload, definition: TurnDefinition) {
	const llm = definition.kind === "llm" ? definition : undefined;
	const outcome = (definition.kind === "automatic" ? definition : llm)?.outcomes?.[payload.outcome];
	const publishedProduct = outcome?.publishedProduct ?? llm?.publishedProduct ?? null;
	const summary =
		outcome?.resultSummaryParameter && payload.params?.[outcome.resultSummaryParameter];
	if (typeof summary === "string") payload.resultSummary = summary;
	if (!trimString(payload.turnResultMarkdown) && outcome?.turnResultMarkdownParameter) {
		const value = payload.params?.[outcome.turnResultMarkdownParameter];
		if (typeof value === "string" && value.trim()) payload.turnResultMarkdown = value;
	}
	if (publishedProduct && payload.turnType === "automatic" && !trimString(payload.resultPiEntryId))
		payload.resultPiEntryId = `automatic:${payload.turnRecordId}:${publishedProduct}`;
	const markdown = llm?.turnResultMarkdown;
	if (
		markdown &&
		"required" in markdown &&
		markdown.required &&
		!trimString(payload.turnResultMarkdown)
	)
		return reject(
			"turn_result_markdown_missing",
			`Turn '${payload.turnId}' requires non-empty turn-result markdown`,
		);
	if (publishedProduct && !trimString(payload.resultPiEntryId))
		return reject(
			"published_product_result_entry_missing",
			`Turn '${payload.turnId}' publishes product '${publishedProduct}' but did not report a result entry`,
		);
	if (publishedProduct && !trimString(payload.turnResultMarkdown))
		return reject(
			"published_product_markdown_missing",
			`Turn '${payload.turnId}' publishes product '${publishedProduct}' but did not report non-empty turn-result markdown`,
		);
	return {
		ok: true as const,
		payload,
		publishedProduct,
		resultSemanticRef: llm?.resultSemanticRef ?? null,
	};
}

async function applyOutcome(
	mutation: Mutation,
	deps: ProcessEngineDeps,
	registry: ProcessActionRegistry,
	projects: readonly ProcessProject[],
	payload: TurnOutcomePayload,
	start: TurnStartRecord,
	spec?: MappedLlmTurnSpec,
): Promise<RejectedDecision | undefined> {
	const { turnRecordId, turnId, outcome, params } = payload;
	mutation.event({
		eventType: "turn_outcome_recorded",
		level: "info",
		message: `Recorded turn outcome ${turnId}.${outcome}`,
		data: { turnRecordId, turnId, outcome, params },
	});
	if (payload.state !== undefined) mutation.patch.stateJson = JSON.stringify(payload.state);
	const { process } = mutation;
	const preparation = deps.events
		.listByInstanceTurnRecordEventTypes(process.id, turnRecordId, ["turn.prepared"])
		.at(-1)?.data;
	const prepared =
		preparation && typeof preparation === "object" && "data" in preparation
			? preparation.data
			: undefined;
	const event = {
		turnRecordId,
		turnId,
		outcome,
		params: params ?? {},
		turnResultMarkdown: payload.turnResultMarkdown ?? null,
	};
	const { processGraphs, mappedRuns, turnRecords } = deps;
	if (spec) {
		const failure = await applyMappedItemOutcome({
			mutation,
			processGraphs,
			registry,
			projects,
			mappedRuns,
			payload,
			spec,
			iteration: start.iteration,
			prepared,
		});
		if (failure) return failure;
	} else {
		const handlers =
			registry.getProcessGraph(process.processId)?.server?.turnOutcomeHandlers.get(turnId) ?? [];
		// The state codec also guards worker outcomes that follow a static route.
		const { params, state } = registry.resolveContextData(process.processId, process);
		if (handlers.length) {
			const plan = createProcessPlan(
				mutation,
				{ processGraphs, projects, turnRecords, params, state },
				{ kind: "outcome" },
			);
			try {
				for (const handler of handlers)
					await handler(
						{ ...event, ...(prepared !== undefined ? { prepared } : {}) },
						plan.context,
					);
			} catch (error) {
				if (error instanceof SafeOutcomePlanningError) return reject(error.code, error.message);
				throw error;
			}
			const failure = plan.finish();
			if (failure) return failure;
		}
		const candidate = mutation.process;
		if (candidate.selectedTurnId === turnId && candidate.lifecycleStatus === "active") {
			const route = findOutcomeTransition(processGraphs, process.processId, turnId, outcome);
			if (route && (!mutation.start || route.toTurnId !== turnId)) {
				// A same-turn handler reservation is provisional until the declared route is applied.
				mutation.start = undefined;
				const failure = selectTurn(mutation, processGraphs, route);
				if (failure) return failure;
			}
		}
	}
	mutation.extensionEvents.push(createDeferredExtensionEvent(process.id, "turn_outcome", event));
}

function recordMilestone(
	mutation: Mutation,
	payload: TurnOutcomePayload,
	resultSemanticRef: ProcessSemanticEntryRefKey | null,
) {
	const { turnRecordId, turnId, turnType, pathType, outcome, resultPiEntryId } = payload;
	const instanceId = mutation.before.id;
	const annotationKey = `turn_milestone:${turnRecordId}`;
	const references: TurnAnnotationReference[] = [
		{ kind: "turn_record", turnRecordId, role: "subject" },
	];
	if (resultPiEntryId)
		references.push({ kind: "entry", entryId: resultPiEntryId, role: "subject" });
	const resultSummary = trimString(payload.resultSummary);
	mutation.write((tx) => {
		const selectedTurnIdAfter = mutation.process.selectedTurnId;
		const existing = tx.repos.turnAnnotations.findByKey(instanceId, annotationKey);
		const annotation = {
			annotationType: "turn_milestone",
			annotationKey,
			references,
			payload: {
				...existing?.payload,
				turnId,
				turnType: turnType ?? "llm",
				pathType: pathType ?? "primary",
				outcome,
				...(resultSummary ? { resultSummary } : {}),
				...(resultSemanticRef ? { resultSemanticRef } : {}),
				...(selectedTurnIdAfter !== mutation.before.selectedTurnId ? { selectedTurnIdAfter } : {}),
				...transitionStartReferences(mutation),
			},
		};
		if (existing) tx.updateAnnotation(existing.id, annotation);
		else tx.createAnnotation({ instanceId, ...annotation });
	});
}

function updateReferences(
	mutation: Mutation,
	payload: TurnOutcomePayload,
	resultSemanticRef: ProcessSemanticEntryRefKey | null,
	publishedProduct: string | null,
) {
	const { turnRecordId, rootEntryId } = payload;
	const resultPiEntryId = payload.resultPiEntryId ?? null;
	const original = { fallbackStateJson: mutation.before.stateJson };
	const stateJson = mutation.patch.stateJson ?? mutation.before.stateJson;
	const semantic = mergeSemanticEntryRefPatchIntoStateJson(
		stateJson,
		deriveTurnOutcomeSemanticEntryRefPatch({
			turnRecordId,
			resultSemanticRef,
			pathType: payload.pathType ?? "primary",
			resultPiEntryId,
			rootEntryId,
		}),
		original,
	);
	const next =
		mergeProductRefPatchIntoStateJson(
			semantic ?? stateJson,
			deriveTurnOutcomeProductRefPatch({
				turnRecordId,
				publishedProduct,
				resultPiEntryId,
			}),
			original,
		) ?? semantic;
	if (next !== null) mutation.patch.stateJson = next;
}

async function captureLeaf(
	mutation: Mutation,
	deps: ProcessEngineDeps,
	processActionRegistry: ProcessActionRegistry,
	projects: readonly ProcessProject[],
	turnRecord: ProcessTurnRecord & { endedAt: string },
	resultSemanticRef: ProcessSemanticEntryRefKey | null,
) {
	const { process, before } = mutation;
	const leafOutcomeDefinition = deps.processGraphs.get(process.processId)?.ui?.leafOutcome;
	if (!leafOutcomeDefinition || !deps.sessionReader) return;
	const previous = parseSemanticEntryRefsFromStateJsonLenient(before.stateJson);
	const next = parseSemanticEntryRefsFromStateJsonLenient(process.stateJson);
	const changed = (key: ProcessSemanticEntryRefKey) =>
		areSemanticEntryRefsEqual(previous[key], next[key]) ? null : next[key];
	const candidates = [
		turnRecord.pathType === "primary" ? changed("currentPrimaryPathLeaf") : null,
		resultSemanticRef ? changed(resultSemanticRef) : null,
		turnRecord.turnType === "automatic"
			? { entryId: `automatic:${turnRecord.id}`, turnRecordId: turnRecord.id }
			: null,
	];
	const leaf = candidates.find(
		(ref) => ref && !deps.leafOutcomeSnapshots.getByInstanceAndLeafEntryId(process.id, ref.entryId),
	);
	if (!leaf) return;
	const snapshot = await captureLeafOutcomeSnapshot({
		...(mutation.mappedResultJson !== undefined
			? { mappedResult: JSON.parse(mutation.mappedResultJson) }
			: {}),
		process,
		projects,
		processActionRegistry,
		leafOutcomeDefinition,
		turnRecords: deps.turnRecords,
		sessionReader: deps.sessionReader,
		leaf,
		turnRecord,
		anchoredAt: turnRecord.endedAt,
	});
	if (snapshot)
		mutation.write((tx) => {
			tx.captureLeaf(snapshot);
		});
}

export const TurnOutcome: OperationSpec<TurnOutcomeInput> = {
	kind: "turn_outcome",
	afterRecord(input) {
		input.onRecorded?.();
	},
	async decide(ctx, input) {
		const admission = admitTerminalReport(ctx, input.payload);
		if (!admission.ok) return admission;
		const { process, deps } = ctx;
		const { start, record } = admission;
		const { processId } = process;
		const { turnId, turnRecordId } = input.payload;
		const recovery = readTurnRecovery(deps.events, process.id, turnRecordId);
		if (!recovery.acceptsOutcome(input.payload.resultPiEntryId))
			return reject(
				"stale_turn_record",
				"Missing or mismatched completed snapshot, or turn stopped",
			);
		const leitwerkMetadata = process.metadata?._leitwerk as Record<string, unknown> | undefined;
		if (
			leitwerkMetadata?.requiresExternalReceipt === true &&
			(!process.externalId || !process.externalUrl)
		)
			return reject(
				"ticket_receipt_missing",
				"Ticket creation cannot complete until a valid ticket receipt has been recorded",
			);
		const registry = deps.getProcessActionRegistry?.();
		if (!registry)
			return reject(
				"registry_not_ready",
				`Turn outcome handlers are not available for process '${processId}'`,
			);

		const mutation = new Mutation(process);
		mutation.patch.currentExecution = null;
		if (process.lifecycleStatus === "error") mutation.patch.lifecycleStatus = "active";
		let definition: TurnDefinition | undefined;
		try {
			definition = resolveDefinition(deps, registry, mutation.process, start, turnId);
		} catch (error) {
			return reject(
				"invalid_outcome_contract",
				error instanceof Error ? error.message : "Invalid outcome contract",
			);
		}
		if (!definition)
			return reject(
				"turn_not_in_definition",
				`'${turnId}' is not available for process '${processId}'`,
			);
		const normalizedPayload = normalizeOutcomePayloadParams(
			{
				...input.payload,
				turnType: record.turnType,
				pathType: record.pathType,
			},
			definition,
		);
		const publication = resolvePublication(normalizedPayload, definition);
		if (!publication.ok) return publication;
		const { payload, resultSemanticRef, publishedProduct } = publication;
		const projects = deps.projects.listByInstance(process.id);
		const invalid = validateTurnOutcome(payload, definition, new Set(projects.map((p) => p.key)));
		if (invalid) return invalid;

		const completion = {
			status: "succeeded" as const,
			resultPiEntryId: payload.resultPiEntryId ?? null,
			turnResultMarkdown: payload.turnResultMarkdown ?? null,
			endedAt: new Date().toISOString(),
		};
		mutation.write((tx) => {
			tx.updateTurn(turnRecordId, completion);
		});
		const failure = await applyOutcome(
			mutation,
			deps,
			registry,
			projects,
			payload,
			start,
			definition?.kind === "llm" ? definition.forEach : undefined,
		);
		if (failure) return failure;
		if (recovery.milestone && recovery.episode.some((e) => e.eventType === "recovery.started"))
			mutation.event({
				eventType: "recovery.succeeded",
				level: "info",
				message: "Recovered turn accepted",
				data: { turnRecordId },
			});
		recordMilestone(mutation, payload, resultSemanticRef);
		updateReferences(mutation, payload, resultSemanticRef, publishedProduct);
		await captureLeaf(
			mutation,
			deps,
			registry,
			projects,
			{ ...record, ...completion, errorSummary: null, errorClass: null },
			resultSemanticRef,
		);
		return accept({ mutation });
	},
};
