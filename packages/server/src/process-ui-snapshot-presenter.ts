import {
	asUnknownRecord as asRecord,
	formatProcessIdentifier as formatDefinition,
	type ProcessEvent,
	type ProcessInput,
	type ProcessInstance,
	type ProcessProject,
	type ProcessTurnAnnotation,
	type ProcessTurnRecord,
	parseProcessStateJsonLenient,
	trimString as stringValue,
	trimToNull as stringValueOrNull,
	type TurnStartRecord,
} from "@leitwerk-dev/domain";
import { parseStructuralProcessState } from "@leitwerk-dev/process-sdk";
import {
	buildActiveTimelineTurnSummary,
	type CompactActiveTurnSnapshot,
	type CurrentProcessErrorSummary,
	type CurrentTurnRecoverySummary,
	emptyCompactTurnSummary,
	extractInitialPromptFromParamsJson,
	hasTurnContinuationProgress,
	mergeUsageSnapshots,
	type PiSessionEntry,
	type PrimaryPathUiSnapshot,
	type ProcessDetailUiSnapshotResponseBody,
	type ProcessExternalTriggerSignal,
	type ProcessExternalTriggerSummary,
	type ProcessTimelineInputSummary,
	type ProcessTimelineTurnSummary,
	type ProcessUiSnapshotProcess,
	type ProcessUsageEstimateSnapshot,
	resolveTurnContinuationUserPrompt,
	type TurnTracePreview,
	type TurnTraceSnapshot,
	timelinePresentationForTurnType,
} from "@leitwerk-dev/protocol";
import type { ProcessHistoryPage } from "@leitwerk-dev/protocol/http-contracts";
import { normalizeExternalObservation } from "./external-source-reporting.js";
import { getScheduledActionDetailForProcess } from "./future-execution-presenter.js";
import { physicalWorkerStarts } from "./physical-worker-starts.js";
import { listVisibleActionsForProcess } from "./process-action-presenter.js";
import { pendingTurnWait } from "./process-engine/turn-wait-state.js";
import { buildProcessFlowViewForProcess, getProcessGraph } from "./process-graph.js";
import { presentProcessInstanceTree } from "./process-instance-tree-presenter.js";
import { getProcessDisplayName } from "./process-operator-attention.js";
import { presentProcessTurnNavigation } from "./process-turn-navigation.js";
import { buildTurnTracePreviewFromCompactSummary } from "./process-turn-trace.js";
import {
	buildProcessLaunchConfigurationView,
	buildProcessRunDetailsView,
	getSelectedTurnSummaryForProcess,
	processDefinesLeafOutcome,
	type RouteDeps,
} from "./routes/process-route-helpers.js";
import { presentSessionTransferOperation } from "./session-transfer-service.js";
import { buildStartupEvidence, presentProcessStartupSummary } from "./startup-evidence.js";
import { normalizeTurnProgressLinks, normalizeTurnProgressReport } from "./turn-progress.js";
import { failedTurnRecovery, matchesAcceptedAttempt } from "./turn-recovery.js";

export function projectProcessForUiSnapshot(process: ProcessInstance): ProcessUiSnapshotProcess {
	return {
		id: process.id,
		processId: process.processId,
		selectedTurnId: process.selectedTurnId,
		lifecycleStatus: process.lifecycleStatus,
		currentExecution: process.currentExecution,
		planRevision: process.planRevision,
		title: process.title,
		externalId: process.externalId,
		externalUrl: process.externalUrl,
		initialDefaultModelProfileId: process.initialDefaultModelProfileId ?? null,
		createdAt: process.createdAt,
		updatedAt: process.updatedAt,
		closedAt: process.closedAt ?? null,
	};
}

export { buildStartupRecovery } from "./startup-evidence.js";

function readPersistedModelSelectionWarning(
	process: Pick<ProcessInstance, "lifecycleStatus" | "metadata">,
): string | null {
	if (process.lifecycleStatus === "completed" || process.lifecycleStatus === "aborted") return null;
	const leitwerkMetadata = asRecord(process.metadata?._leitwerk);
	const issue = asRecord(leitwerkMetadata?.persistedModelSelectionIssue);
	return typeof issue?.summary === "string" ? issue.summary : null;
}

function paramsRecord(value: unknown): Record<string, unknown> {
	return asRecord(value) ?? {};
}

function indexByTurnRecordId<T>(
	records: readonly T[],
	key: (record: T) => string | null,
): Map<string, T> {
	return new Map(
		records.flatMap((record) => {
			const id = key(record);
			return id ? [[id, record] as const] : [];
		}),
	);
}

function turnRecordIdFromAnnotation(annotation: ProcessTurnAnnotation): string | null {
	return (
		annotation.references.find((reference) => reference.kind === "turn_record")?.turnRecordId ??
		null
	);
}

function outputFromTurnParams(params: Record<string, unknown>): string {
	return stringValue(params.feedback) || stringValue(params.summary);
}

function summarizeTurnOutcome(
	turnId: string,
	outcome: string,
	params: Record<string, unknown>,
): string {
	const summary = stringValue(params.summary);
	if (summary) return summary;
	return `${formatDefinition(turnId)}: ${formatDefinition(outcome)}`;
}

function fallbackOutcomeFromTurnRecord(turnRecord: ProcessTurnRecord): string {
	return ["failed", "superseded", "succeeded"].includes(turnRecord.status)
		? turnRecord.status
		: "completed";
}

function fallbackSummaryFromTurnRecord(turnRecord: ProcessTurnRecord): string {
	switch (turnRecord.status) {
		case "failed":
			return (
				stringValue(turnRecord.errorSummary) || `${formatDefinition(turnRecord.turnId)} failed`
			);
		case "superseded":
			return `${formatDefinition(turnRecord.turnId)} superseded`;
		case "succeeded":
			return `${formatDefinition(turnRecord.turnId)} completed`;
		default:
			return `Current step: ${formatDefinition(turnRecord.turnId ?? "unknown")}`;
	}
}

function annotationLabel(annotation: ProcessTurnAnnotation): string {
	return (
		stringValue(paramsRecord(annotation.payload.eventDescription).summary) ||
		stringValue(annotation.payload.actionLabel) ||
		stringValue(annotation.payload.triggerLabel) ||
		stringValue(annotation.payload.label) ||
		stringValue(annotation.payload.actionId) ||
		stringValue(annotation.payload.acceptanceState)
	);
}

function annotationOutput(annotation: ProcessTurnAnnotation): string {
	const fields = Array.isArray(annotation.payload.submittedFields)
		? annotation.payload.submittedFields
		: [];
	const actor = paramsRecord(annotation.payload.actor);
	const attribution = stringValue(actor.displayName) || stringValue(actor.id);
	return [
		stringValue(paramsRecord(annotation.payload.eventDescription).markdown) ||
			stringValue(annotation.payload.triggerDescription) ||
			stringValue(annotation.payload.description),
		attribution ? `Actor:\n${attribution}` : "",
		...fields.map((field: unknown) => {
			const record = paramsRecord(field);
			const label = stringValue(record.label) || stringValue(record.fieldId);
			const value = stringValue(record.value);
			return label && value ? `${label}:\n${value}` : "";
		}),
	]
		.filter(Boolean)
		.join("\n\n");
}

type TimelineActionSource = ProcessTimelineTurnSummary["actionSource"];

function buildTurnProgressIndex(events: readonly ProcessEvent[]) {
	const index = new Map<
		string,
		{ progress: NonNullable<ProcessTimelineTurnSummary["progress"]>; progressRecordedAt: string }
	>();
	const revisions = new Map<string, number>();
	for (const event of events) {
		if (event.eventType !== "turn.progress") continue;
		const turnRecordId = stringValue(event.data.turnRecordId);
		const report = normalizeTurnProgressReport(event.data.report);
		const revision = Number(event.data.revision ?? 0);
		if (
			turnRecordId &&
			report &&
			Number.isSafeInteger(revision) &&
			revision >= (revisions.get(turnRecordId) ?? -1)
		) {
			revisions.set(turnRecordId, revision);
			index.set(turnRecordId, { progress: report, progressRecordedAt: event.createdAt });
		}
	}
	return index;
}

function actionSourceFromAnnotation(annotation: ProcessTurnAnnotation): TimelineActionSource {
	const source = annotation.payload.actionSource;
	return source === "ui" || source === "external" || source === "scheduled" ? source : null;
}

function buildActionSourceIndex(
	annotations: readonly ProcessTurnAnnotation[],
	turnRecords: readonly ProcessTurnRecord[],
): Map<string, Exclude<TimelineActionSource, null>> {
	const sortedTurnRecords = [...turnRecords].sort(
		(left, right) =>
			left.startedAt.localeCompare(right.startedAt) || left.id.localeCompare(right.id),
	);
	const turnRecordById = new Map(sortedTurnRecords.map((record) => [record.id, record]));
	const direct = new Map<string, Exclude<TimelineActionSource, null>>();
	for (const annotation of annotations) {
		const turnRecordId = turnRecordIdFromAnnotation(annotation);
		const source = actionSourceFromAnnotation(annotation);
		if (turnRecordId && source) direct.set(turnRecordId, source);
	}
	const index = new Map(direct);
	for (const annotation of annotations) {
		const source = actionSourceFromAnnotation(annotation);
		const targetId = stringValue(annotation.payload.targetTurnRecordId);
		if (source && turnRecordById.has(targetId) && !direct.has(targetId))
			index.set(targetId, source);
	}
	for (const record of sortedTurnRecords) {
		if (!index.has(record.id) && record.parentTurnRecordId) {
			const source = index.get(record.parentTurnRecordId);
			if (source) index.set(record.id, source);
		}
	}

	return index;
}

function effectiveTurnRecordForDisplay(
	turnRecord: ProcessTurnRecord,
	process: ProcessInstance,
): ProcessTurnRecord {
	if (
		turnRecord.status !== "running" ||
		(process.lifecycleStatus !== "completed" && process.lifecycleStatus !== "aborted")
	) {
		return turnRecord;
	}
	return {
		...turnRecord,
		status: process.lifecycleStatus === "completed" ? "succeeded" : "superseded",
		endedAt: turnRecord.endedAt ?? process.updatedAt,
	};
}

/** @internal */
export function presentProcessTimelineTurns(input: {
	/** @internal */
	process: ProcessInstance;
	/** @internal */
	currentExecutionTurnRecordId?: string | null;
	/** @internal */
	historyOnly?: boolean;
	/** @internal */
	pendingRetryTurnRecordId?: string | null;
	/** @internal */
	turnRecords: readonly ProcessTurnRecord[];
	/** @internal */
	turnAnnotations: readonly ProcessTurnAnnotation[];
	/** @internal */
	events: readonly ProcessEvent[];
	/** @internal */
	activeTurn: CompactActiveTurnSnapshot | null;
	/** @internal */
	selectedTurnType: ProcessTurnRecord["turnType"] | null;
	/** @internal */
	activeModelProfileId?: string | null;
}): ProcessTimelineTurnSummary[] {
	const outcomeEventsByTurnRecordId = indexByTurnRecordId(
		input.events.filter((event) => event.eventType === "turn_outcome_recorded"),
		(event) => stringValue(paramsRecord(event.data).turnRecordId),
	);
	const progressByTurnRecordId = buildTurnProgressIndex(input.events);
	const annotationMap = (annotationType: string) =>
		indexByTurnRecordId(
			input.turnAnnotations.filter((annotation) => annotation.annotationType === annotationType),
			turnRecordIdFromAnnotation,
		);
	const milestoneAnnotationsByTurnRecordId = annotationMap("turn_milestone");
	const acceptanceAnnotationsByTurnRecordId = annotationMap("acceptance_state");
	const externalTriggerAnnotationsByTurnRecordId = annotationMap("external_trigger");
	const actionSourceByTurnRecordId = buildActionSourceIndex(
		input.turnAnnotations,
		input.turnRecords,
	);
	const turns: ProcessTimelineTurnSummary[] = [];
	const sortedTurnRecords = [...input.turnRecords].sort((left, right) =>
		left.startedAt.localeCompare(right.startedAt),
	);
	const hasRunningTurn = sortedTurnRecords.some((turnRecord) => turnRecord.status === "running");
	const retryReplacingFailedTurnRecordId =
		!input.activeTurn &&
		!hasRunningTurn &&
		input.process.lifecycleStatus === "active" &&
		input.currentExecutionTurnRecordId == null
			? input.pendingRetryTurnRecordId
			: null;

	for (const durableTurnRecord of sortedTurnRecords) {
		if (
			retryReplacingFailedTurnRecordId === durableTurnRecord.id &&
			durableTurnRecord.status === "failed" &&
			durableTurnRecord.turnId === input.process.selectedTurnId
		) {
			continue;
		}
		const turnRecord = effectiveTurnRecordForDisplay(durableTurnRecord, input.process);
		const common = {
			id: turnRecord.id,
			turnType: turnRecord.turnType,
			pathType: turnRecord.pathType,
			presentation: timelinePresentationForTurnType(turnRecord.turnType),
			modelProfileId: turnRecord.modelProfileId ?? null,
			actionSource: actionSourceByTurnRecordId.get(turnRecord.id) ?? null,
			attemptNumber: turnRecord.attemptNumber,
			parentTurnRecordId: turnRecord.parentTurnRecordId,
			startedAt: turnRecord.startedAt,
			endedAt: turnRecord.endedAt,
			...progressByTurnRecordId.get(turnRecord.id),
		};
		if (turnRecord.status === "running") {
			if (input.historyOnly) continue;
			turns.push({
				...common,
				turnId: turnRecord.turnId,
				displayTurn: turnRecord.turnId,
				outcome: "in_progress",
				summary: `Current step: ${formatDefinition(turnRecord.turnId)}`,
				output:
					input.activeTurn?.turnRecordId === turnRecord.id
						? input.activeTurn.assistant.text.trim()
						: "",
				turnResultMarkdown: "",
				createdAt: turnRecord.startedAt,
				status: "in_progress",
			});
			continue;
		}

		const turnResultMarkdown = stringValue(turnRecord.turnResultMarkdown);
		const outcomeEvent = outcomeEventsByTurnRecordId.get(turnRecord.id);
		const milestoneAnnotation = milestoneAnnotationsByTurnRecordId.get(turnRecord.id);
		const actionAnnotation =
			acceptanceAnnotationsByTurnRecordId.get(turnRecord.id) ??
			externalTriggerAnnotationsByTurnRecordId.get(turnRecord.id);
		let presentation: Pick<
			ProcessTimelineTurnSummary,
			"turnId" | "outcome" | "summary" | "output" | "createdAt"
		> & { displayTurn?: string };

		const recordedOutcome = outcomeEvent ?? (!actionAnnotation ? milestoneAnnotation : null);
		if (recordedOutcome) {
			const data = "data" in recordedOutcome ? recordedOutcome.data : recordedOutcome.payload;
			const turnId = stringValue(data.turnId) || turnRecord.turnId || "turn";
			const outcome =
				stringValue(data.outcome) ||
				stringValue(milestoneAnnotation?.payload.outcome) ||
				fallbackOutcomeFromTurnRecord(turnRecord);
			const params = paramsRecord(outcomeEvent?.data.params);
			presentation = {
				turnId,
				outcome,
				summary: summarizeTurnOutcome(turnId, outcome, params),
				output: outputFromTurnParams(params),
				createdAt: turnRecord.endedAt ?? recordedOutcome.createdAt ?? turnRecord.startedAt,
			};
		} else if (actionAnnotation) {
			const label = annotationLabel(actionAnnotation);
			presentation = {
				turnId: turnRecord.turnId,
				displayTurn: label || turnRecord.turnId,
				outcome: label || "completed",
				summary:
					label ||
					(externalTriggerAnnotationsByTurnRecordId.has(turnRecord.id)
						? "External event received"
						: "Operator action recorded"),
				output: annotationOutput(actionAnnotation),
				createdAt: actionAnnotation.createdAt ?? turnRecord.endedAt ?? turnRecord.startedAt,
			};
		} else {
			const summary = fallbackSummaryFromTurnRecord(turnRecord);
			presentation = {
				turnId: turnRecord.turnId,
				outcome: fallbackOutcomeFromTurnRecord(turnRecord),
				summary,
				output: turnResultMarkdown ? "" : stringValue(turnRecord.errorSummary) || summary,
				createdAt: turnRecord.endedAt ?? turnRecord.startedAt,
			};
		}
		turns.push({
			...common,
			resources:
				normalizeTurnProgressLinks(
					paramsRecord(actionAnnotation?.payload.eventDescription).links,
				) ?? [],
			...(stringValue(actionAnnotation?.payload.sourceTurnRecordId)
				? { reviewedTurnRecordId: stringValue(actionAnnotation?.payload.sourceTurnRecordId) }
				: {}),
			...presentation,
			displayTurn: presentation.displayTurn ?? presentation.turnId,
			output: presentation.output.trim() || (turnResultMarkdown ? "" : presentation.summary),
			turnResultMarkdown,
			status: "completed",
			progress: common.progress ?? null,
			...(stringValue(milestoneAnnotation?.payload.resultSummary)
				? { resultSummary: stringValue(milestoneAnnotation?.payload.resultSummary) }
				: {}),
		});
	}

	if (input.historyOnly) return turns;
	if (
		input.activeTurn &&
		!turns.some((turnRecord) => turnRecord.id === input.activeTurn?.turnRecordId)
	) {
		const activeTurn = input.activeTurn;
		turns.push(
			buildActiveTimelineTurnSummary(activeTurn, {
				summary: `Current step: ${formatDefinition(activeTurn.turnId)}`,
				output: activeTurn.assistant.text.trim(),
				actionSource: actionSourceByTurnRecordId.get(activeTurn.turnRecordId) ?? null,
			}),
		);
	} else if (
		!turns.some((turnRecord) => turnRecord.status === "in_progress") &&
		input.process.lifecycleStatus === "active"
	) {
		const turnId = input.process.selectedTurnId ?? "unknown";
		turns.push({
			...buildActiveTimelineTurnSummary(
				{
					turnRecordId: input.currentExecutionTurnRecordId ?? `current:${turnId}`,
					turnId,
					turnType: input.selectedTurnType ?? "llm",
					pathType: "primary",
					startedAt: input.process.updatedAt,
					assistant: { text: "", thinking: "", lastUpdatedAt: null },
				},
				{ summary: `Current step: ${formatDefinition(turnId)}`, output: "" },
			),
			modelProfileId:
				input.activeModelProfileId === undefined
					? (input.process.selectedTurnModelProfileId ?? null)
					: input.activeModelProfileId,
		});
	}

	return turns;
}

function buildTimelineInputSummary(input: ProcessInput): ProcessTimelineInputSummary {
	return {
		id: input.id,
		sequence: input.sequence,
		source: input.source,
		kind: input.kind,
		bodyMarkdown: input.bodyMarkdown,
		receivedAt: input.receivedAt,
		consumedAt: input.consumedAt,
	};
}

function matchesTrigger(trigger: ProcessExternalTriggerSummary, event: ProcessEvent): boolean {
	const armingId = stringValueOrNull(event.data.armingId);
	const legacyTriggerId = stringValueOrNull(event.data.trigger);
	return armingId === trigger.id || legacyTriggerId === trigger.id;
}

function setupDetail(event: ProcessEvent | null): string | null {
	if (!event) {
		return null;
	}
	const provider = asRecord(event.data.provider) ?? {};
	const path = stringValueOrNull(event.data.path) ?? stringValueOrNull(provider.path);
	const pollInterval =
		stringValueOrNull(event.data.pollInterval) ?? stringValueOrNull(provider.pollInterval);
	if (path && pollInterval) {
		return `Watching ${path} · polling every ${pollInterval}.`;
	}
	if (path) {
		return `Watching ${path}.`;
	}
	if (pollInterval) {
		return `Polling every ${pollInterval}.`;
	}
	return null;
}

function joinDetails(...parts: Array<string | null>): string | null {
	const joined = parts.filter((part) => part && part.trim().length > 0).join(" ");
	return joined.length > 0 ? joined : null;
}

/** @internal */
export function buildExternalTriggerSignals(args: {
	/** @internal */
	externalTriggers: readonly ProcessExternalTriggerSummary[];
	/** @internal */
	events: readonly ProcessEvent[];
	/** @internal */
	isWaitingForSelectedTurn: boolean;
}): ProcessExternalTriggerSignal[] {
	return args.externalTriggers.map((trigger) => {
		const matchingEvents = args.events.filter((event) => matchesTrigger(trigger, event));
		const latestEvent = matchingEvents.at(-1) ?? null;
		const latestArmedEvent =
			matchingEvents.findLast(
				(event) =>
					event.eventType === "external_trigger_listener_armed" ||
					event.eventType === "external_source_armed",
			) ?? null;
		const latestConfiguredEvent = latestArmedEvent ?? latestEvent;
		const configuredDetail = setupDetail(latestConfiguredEvent);
		let state: ProcessExternalTriggerSignal["state"] = "waiting";
		let occurredAt: string | null = null;
		let secondaryDetail = configuredDetail;
		if (
			latestEvent?.eventType === "external_trigger_failed" ||
			latestEvent?.eventType === "external_source_failed"
		) {
			state = "error";
			occurredAt = latestEvent.createdAt;
			secondaryDetail = joinDetails(stringValueOrNull(latestEvent.data.message), configuredDetail);
		} else if (args.isWaitingForSelectedTurn) {
			state = "armed";
			occurredAt = latestArmedEvent?.createdAt ?? null;
			secondaryDetail = configuredDetail ?? "No trigger attempts recorded yet.";
		} else if (
			latestEvent?.eventType === "external_trigger_consumed" ||
			latestEvent?.eventType === "external_source_consumed"
		) {
			state = "triggered";
			occurredAt = latestEvent.createdAt;
		}
		return { triggerId: trigger.id, state, occurredAt, secondaryDetail };
	});
}

const PROCESS_ERROR_CATEGORY_LABELS: Record<string, string> = {
	llm_error: "The model request failed",
	git_error: "A git operation failed",
	pi_crash: "The agent crashed",
	pipeline_error: "The CI pipeline failed",
	infrastructure: "An internal error occurred",
	protocol_error: "An internal error occurred",
	operator_abort: "The process was stopped",
};

const PROCESS_ERROR_GUIDANCE: Record<string, string> = {
	llm_error:
		"Retry once provider capacity or quota is available, or switch to a different model before continuing.",
	git_error: "Check the repository state, then retry or restart the process.",
	pipeline_error: "Review the pipeline output, then retry once the issue is resolved.",
	pi_crash: "Inspect the latest state, then retry or restart the process.",
};

const DEFAULT_PROCESS_ERROR_SUMMARY =
	"This process is parked in error and needs operator attention before it can continue.";
const DEFAULT_PROCESS_ERROR_GUIDANCE =
	"This process stopped before it produced a recoverable failed turn. Inspect the latest state, then retry or restart it when you are ready.";

function lowerFirst(value: string): string {
	const second = value[1];
	return second && second === second.toUpperCase() && second !== second.toLowerCase()
		? value
		: value.charAt(0).toLowerCase() + value.slice(1);
}

function findProviderMessage(value: unknown): string | null {
	const record = asRecord(value);
	if (!record) return null;
	const message = stringValueOrNull(record.message);
	return message ?? (record.error === undefined ? null : findProviderMessage(record.error));
}

function extractProviderMessage(value: string): string | null {
	const braceIndex = value.indexOf("{");
	if (braceIndex < 0) return null;
	try {
		return findProviderMessage(JSON.parse(value.slice(braceIndex)));
	} catch {
		return null;
	}
}

export function formatProcessErrorPresentation(
	rawReason: string | null | undefined,
	errorClass?: string | null,
): { summary: string; guidance: string; technicalDetail: string | null } {
	const raw = (rawReason ?? "").trim();
	const category = errorClass ? PROCESS_ERROR_CATEGORY_LABELS[errorClass] : undefined;
	const guidance =
		(errorClass && PROCESS_ERROR_GUIDANCE[errorClass]) || DEFAULT_PROCESS_ERROR_GUIDANCE;
	if (!raw) {
		return {
			summary: category ?? DEFAULT_PROCESS_ERROR_SUMMARY,
			guidance,
			technicalDetail: null,
		};
	}
	const withoutPrefix = raw.replace(/^Turn\s+'[^']*'\s+.*?failed:\s*/i, "").trim() || raw;
	if (
		(!errorClass || errorClass === "llm_error") &&
		withoutPrefix.startsWith("Turn aborted by LLM:")
	) {
		const reason = withoutPrefix.slice("Turn aborted by LLM:".length).trim();
		return {
			summary: reason
				? `The agent stopped this turn — ${lowerFirst(reason)}`
				: "The agent stopped this turn",
			guidance:
				"Review the reported reason and resolve any blocker before continuing or retrying the turn.",
			technicalDetail: raw,
		};
	}
	const detail = extractProviderMessage(withoutPrefix) ?? withoutPrefix;
	const summary =
		category && detail.toLowerCase() !== category.toLowerCase()
			? `${category} — ${lowerFirst(detail)}`
			: (category ?? detail);
	return {
		summary: summary || DEFAULT_PROCESS_ERROR_SUMMARY,
		guidance,
		technicalDetail: raw === summary ? null : raw,
	};
}

/** @internal */
export function buildCurrentTurnRecovery(input: {
	/** @internal */
	process: ProcessInstance;
	/** @internal */
	turnStarts: {
		/** @internal */
		getById(id: string): TurnStartRecord | null;
	};
	/** @internal */
	turnRecords: readonly ProcessTurnRecord[];
	/** @internal */
	selectedTurnDescription: string | null;
	/** @internal */
	piEntries: readonly PiSessionEntry[];
	/** @internal */
	continuation?: {
		/** @internal */
		hasProgress: boolean;
		/** @internal */
		userPrompt: string | null;
	};
}): CurrentTurnRecoverySummary | null {
	if (input.process.lifecycleStatus !== "error") {
		return null;
	}
	const acceptedStart =
		input.process.currentExecution && input.turnStarts.getById(input.process.currentExecution.id);
	if (acceptedStart?.state.kind !== "accepted") return null;
	const failedTurnRecordId = acceptedStart.state.turnRecordId;
	const failedTurnRecord = input.turnRecords.find(
		(turnRecord) => turnRecord.id === failedTurnRecordId,
	);
	if (
		!failedTurnRecord ||
		failedTurnRecord.status !== "failed" ||
		failedTurnRecord.turnId !== input.process.selectedTurnId ||
		!matchesAcceptedAttempt(acceptedStart, failedTurnRecord)
	) {
		return null;
	}
	const recovery = failedTurnRecovery(input.process.metadata, failedTurnRecord);
	const continuationBounds = { endedAt: failedTurnRecord.endedAt };
	const canContinue =
		recovery.eligible &&
		(input.continuation?.hasProgress ??
			hasTurnContinuationProgress(input.piEntries, failedTurnRecord, continuationBounds));
	const rawErrorSummary = stringValueOrNull(failedTurnRecord.errorSummary);
	const presentation = formatProcessErrorPresentation(rawErrorSummary, failedTurnRecord.errorClass);
	const acceptedLlmStart =
		acceptedStart.state.start.kind === "llm" ? acceptedStart.state.start : null;
	return {
		turnRecordId: failedTurnRecord.id,
		title: input.selectedTurnDescription ?? formatDefinition(failedTurnRecord.turnId),
		summary: presentation.summary,
		guidance: presentation.guidance,
		technicalDetail: presentation.technicalDetail,
		defaultContinuePrompt: recovery.defaultPrompt(
			input.continuation?.userPrompt ??
				resolveTurnContinuationUserPrompt(input.piEntries, failedTurnRecord, continuationBounds),
		),
		canContinue,
		supportsModelOverride: failedTurnRecord.turnType === "llm",
		defaultModelProfileId: acceptedLlmStart?.model.profileId ?? failedTurnRecord.modelProfileId,
		providerOptions: acceptedLlmStart ? { ...acceptedLlmStart.providerOptions } : {},
	};
}

/** @internal */
export function buildCurrentProcessError(input: {
	/** @internal */
	process: ProcessInstance;
	/** @internal */
	events: readonly ProcessEvent[];
	/** @internal */
	selectedTurnDescription: string | null;
	/** @internal */
	currentTurnRecovery: CurrentTurnRecoverySummary | null;
}): CurrentProcessErrorSummary | null {
	if (input.process.lifecycleStatus !== "error" || input.currentTurnRecovery) {
		return null;
	}
	const wait = pendingTurnWait(input.process);
	if (wait?.status === "error")
		return {
			title: input.selectedTurnDescription ?? "Waiting condition",
			summary: wait.message ?? "The waiting condition failed",
			canRetry: true,
			guidance:
				"Fix the condition or its configuration, then retry. Readiness is checked before starting a worker.",
			technicalDetail: null,
		};
	const latestErrorEvent = input.events.findLast(
		(event) => event.eventType === "lifecycle_parked" || event.eventType === "worker_failed",
	);
	const eventData = latestErrorEvent?.data ?? null;
	const rawReason =
		stringValueOrNull(eventData?.reason) ??
		stringValueOrNull(eventData?.message) ??
		(eventData?.errorCode ? `Worker failed: ${String(eventData.errorCode)}` : null);
	const errorClass = stringValueOrNull(eventData?.errorClass);
	const presentation = formatProcessErrorPresentation(rawReason, errorClass);
	return {
		title:
			input.selectedTurnDescription ??
			(input.process.selectedTurnId
				? formatDefinition(input.process.selectedTurnId)
				: "Process error"),
		summary: presentation.summary,
		guidance: presentation.guidance,
		technicalDetail: presentation.technicalDetail,
	};
}

/** @internal */
export function buildUsageEstimate(input: {
	/** @internal */
	turnRecords: readonly ProcessTurnRecord[];
	/** @internal */
	activeTurn: CompactActiveTurnSnapshot | null;
	/** @internal */
	currentTurnRecordId: string | null;
	/** @internal */
	usageByTurnRecordId: Record<string, TurnTraceSnapshot["usage"]>;
	/** @internal */
	tracePreviewsByTurnRecordId: Record<string, TurnTracePreview>;
}): ProcessUsageEstimateSnapshot | null {
	let usage: TurnTraceSnapshot["usage"] = null;
	let totalLlmTurnCount = 0;
	let coveredTurnCount = 0;
	let missingUsageTurnCount = 0;
	let missingCostTurnCount = 0;
	let includesLiveTurn = false;

	for (const turnRecord of input.turnRecords) {
		if (turnRecord.turnType !== "llm") {
			continue;
		}
		totalLlmTurnCount += 1;
		const isActiveTurn = turnRecord.id === input.currentTurnRecordId;
		const turnUsage =
			(isActiveTurn && input.activeTurn?.turnType === "llm" ? input.activeTurn.usage : null) ??
			input.tracePreviewsByTurnRecordId[turnRecord.id]?.usage ??
			input.usageByTurnRecordId[turnRecord.id] ??
			null;
		if (!turnUsage) {
			missingUsageTurnCount += 1;
			continue;
		}
		coveredTurnCount += 1;
		if (!turnUsage.cost) {
			missingCostTurnCount += 1;
		}
		if (isActiveTurn) {
			includesLiveTurn = true;
		}
		usage = mergeUsageSnapshots(usage, turnUsage);
	}

	if (!usage || totalLlmTurnCount === 0) {
		return null;
	}
	return {
		usage,
		includesLiveTurn,
		totalLlmTurnCount,
		coveredTurnCount,
		missingUsageTurnCount,
		missingCostTurnCount,
		isPartial: missingUsageTurnCount > 0 || missingCostTurnCount > 0,
	};
}

/** @internal */
export type ProcessDetailMetadataDeps = Pick<
	RouteDeps,
	| "processes"
	| "projects"
	| "turnRecords"
	| "turnStarts"
	| "futureExecutions"
	| "processGraphs"
	| "processActionRegistry"
	| "processModelPolicy"
	| "modelStatusCache"
	| "launcherService"
	| "toolRenderers"
	| "config"
>;

/** @internal */
export function buildProcessDetailMetadataFields(
	deps: ProcessDetailMetadataDeps,
	process: ProcessInstance,
	projects: readonly ProcessProject[],
) {
	const modelConfiguration = deps.processModelPolicy.project({
		kind: "process_configuration",
		process,
		availability: deps.modelStatusCache.snapshot(),
	});
	return {
		processDisplayName: getProcessDisplayName(deps, process.processId),
		processFlow: buildProcessFlowViewForProcess(deps.processGraphs, process.processId),
		definesLeafOutcome: processDefinesLeafOutcome(deps, process),
		selectedTurn: getSelectedTurnSummaryForProcess(deps, process),
		scheduledAction: getScheduledActionDetailForProcess(deps, process),
		modelConfiguration,
		runDetails: buildProcessRunDetailsView(deps, process, projects),
		launchConfiguration: buildProcessLaunchConfigurationView(deps, process, projects),
		actions: listVisibleActionsForProcess(deps, process),
		toolRenderers: [...(deps.toolRenderers?.values() ?? [])],
	};
}

type ProcessUiSnapshotDeps = ProcessDetailMetadataDeps &
	Pick<
		RouteDeps,
		| "executionInspections"
		| "inputs"
		| "events"
		| "mappedRuns"
		| "turnAnnotations"
		| "turnSummaries"
		| "leafOutcomeSnapshots"
		| "questionRequests"
		| "toolApprovalRequests"
		| "leases"
		| "startupObservations"
		| "sessionReader"
		| "sessionTransferService"
		| "externalSourceService"
	>;

const PAGE_SIZE = 40;

function readPage(deps: ProcessUiSnapshotDeps, instanceId: string, beforeTurnRecordId?: string) {
	const process = deps.processes.getById(instanceId);
	if (!process) return null;
	const before = beforeTurnRecordId ? deps.turnRecords.getById(beforeTurnRecordId) : null;
	if (beforeTurnRecordId && before?.instanceId !== instanceId) return null;
	const rows = deps.turnRecords.listPage(instanceId, before ?? undefined, PAGE_SIZE + 1);
	const hasMore = rows.length > PAGE_SIZE;
	const turnRecords = hasMore ? rows.slice(1) : rows;
	const turnRecordIds = turnRecords.map((turn) => turn.id);
	const window = {
		since: hasMore ? turnRecords[0]?.startedAt : undefined,
		before: before?.startedAt,
	};
	const session = deps.turnSummaries.getSession(instanceId);
	const summaries = deps.turnSummaries.listByInstance(instanceId, turnRecordIds);
	const tracePreviewsByTurnRecordId: Record<string, TurnTracePreview> = {};
	for (const { id, status } of turnRecords) {
		const preview = session?.tracePreviewsByTurnRecordId[id];
		if (preview) tracePreviewsByTurnRecordId[id] = preview;
		else if (status !== "running" && summaries[id]) {
			tracePreviewsByTurnRecordId[id] = buildTurnTracePreviewFromCompactSummary(id, summaries[id]);
		}
	}
	return {
		process,
		window,
		session,
		summaries,
		turnRecords,
		turnRecordIds,
		events: deps.events.listUiSnapshotEvents(instanceId, turnRecordIds),
		turnAnnotations: deps.turnAnnotations.listForTimeline(instanceId, turnRecordIds),
		history: { beforeTurnRecordId: hasMore ? turnRecords[0].id : null },
		tracePreviewsByTurnRecordId,
	};
}

type SnapshotPage = NonNullable<ReturnType<typeof readPage>>;

function presentPage(
	deps: ProcessUiSnapshotDeps,
	data: SnapshotPage,
	current?: {
		activeTurn: CompactActiveTurnSnapshot | null;
		currentStart: TurnStartRecord | null;
		currentTurnRecordId: string | null;
		metadata: ReturnType<typeof buildProcessDetailMetadataFields>;
	},
) {
	const { process, turnRecords, turnRecordIds, turnAnnotations, events, window } = data;
	const instanceId = process.id;
	const start = current?.currentStart;
	const turns = presentProcessTimelineTurns({
		process,
		turnRecords,
		turnAnnotations,
		events,
		historyOnly: !current,
		activeTurn: current?.activeTurn ?? null,
		currentExecutionTurnRecordId: current?.currentTurnRecordId,
		pendingRetryTurnRecordId:
			start?.state.kind === "starting" && !start.continuation ? start.recoveryTurnRecordId : null,
		selectedTurnType: current?.metadata.selectedTurn?.kind ?? null,
		activeModelProfileId:
			current?.metadata.modelConfiguration.effectiveSelectedTurn?.modelProfileId ?? null,
	});
	const graph = getProcessGraph(deps.processGraphs, process.processId);
	const mappedIds = turnRecords.filter((turn) => turn.iteration).map((turn) => turn.id);
	if (
		current?.activeTurn &&
		start?.iteration &&
		!mappedIds.includes(current.activeTurn.turnRecordId)
	)
		mappedIds.push(current.activeTurn.turnRecordId);
	const { selectedTurnId, lifecycleStatus } = process;
	const navigation = presentProcessTurnNavigation({
		graph,
		turns,
		selectedTurnId,
		lifecycleStatus,
		iterations: mappedIds.length
			? deps.mappedRuns?.listTimelineIterations(instanceId, mappedIds)
			: undefined,
		nextIteration:
			current &&
			lifecycleStatus === "active" &&
			selectedTurnId &&
			graph.turns.get(selectedTurnId)?.repetition
				? deps.mappedRuns?.nextTimelineIteration(instanceId, selectedTurnId)
				: null,
	});
	const requestIds = current?.currentTurnRecordId
		? [...turnRecordIds, current.currentTurnRecordId]
		: turnRecordIds;
	const page: ProcessHistoryPage = {
		process: { id: instanceId, planRevision: process.planRevision },
		session: { signature: data.session?.signature ?? null },
		primaryPath: { throughEventSequence: deps.events.latestSequence(instanceId) },
		timeline: {
			turns: navigation.turns,
			history: data.history,
			tracePreviewsByTurnRecordId: data.tracePreviewsByTurnRecordId,
			inputs: deps.inputs.listByInstance(instanceId, window).map(buildTimelineInputSummary),
		},
		leafOutcomeSnapshots: deps.leafOutcomeSnapshots.listByInstance(
			instanceId,
			window,
			turnRecordIds,
		),
		questionRequests: deps.questionRequests.listByInstance(instanceId, requestIds),
		toolApprovalRequests: deps.toolApprovalRequests.listByInstance(instanceId, requestIds),
	};
	return { page, plannedNextTurn: navigation.plannedNextTurn };
}

function readStartup(deps: ProcessUiSnapshotDeps, data: SnapshotPage) {
	const { process, turnRecords, events, window } = data;
	const instanceId = process.id;
	function include<T extends { id: string; instanceId: string }>(
		records: T[],
		id: string | null | undefined,
		repo: { getById(id: string): T | null },
	) {
		if (!id) return null;
		const present = records.find((record) => record.id === id);
		if (present) return present;
		const record = repo.getById(id);
		if (record?.instanceId !== instanceId) return null;
		records.push(record);
		return record;
	}
	// The initial attempts end at first acceptance, independent of which turns are visible.
	const turnStarts = deps.turnStarts.listStartup(instanceId);
	const currentStart = include(turnStarts, process.currentExecution?.id, deps.turnStarts);
	const leases = deps.leases.listByInstance(
		instanceId,
		window,
		turnStarts.map((start) => start.id),
	);
	const workerLease = deps.leases.getByInstance(instanceId);
	if (workerLease && !leases.some((lease) => lease.id === workerLease.id)) leases.push(workerLease);
	for (const { state } of turnStarts) {
		if (state.kind === "accepted") include(leases, state.acceptedWorkerLeaseId, deps.leases);
		if (state.kind === "bootstrap_failed") include(leases, state.failedWorkerLeaseId, deps.leases);
	}
	for (const turn of turnRecords) include(leases, turn.acceptedWorkerLeaseId, deps.leases);
	leases.sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.id.localeCompare(b.id));
	for (const lease of leases) include(turnStarts, lease.turnStartRecordId, deps.turnStarts);
	const evidenceTurns = [...turnRecords];
	for (const { state } of turnStarts) {
		if (state.kind === "accepted") include(evidenceTurns, state.turnRecordId, deps.turnRecords);
	}
	const evidence = { turnStarts, leases, turnRecords: evidenceTurns };
	const startup = presentProcessStartupSummary(
		buildStartupEvidence({ ...evidence, events, process }),
	);
	startup.workerStarts = physicalWorkerStarts({
		...evidence,
		observations: leases.flatMap((lease) => deps.startupObservations?.listByLease(lease.id) ?? []),
	});
	return { startup, workerLease, leases, currentStart, evidenceTurns };
}

export class ProcessUiSnapshotAssembler {
	constructor(private readonly deps: ProcessUiSnapshotDeps) {}

	history(instanceId: string, beforeTurnRecordId: string): ProcessHistoryPage | null {
		const data = readPage(this.deps, instanceId, beforeTurnRecordId);
		return data ? presentPage(this.deps, data).page : null;
	}

	async assemble(
		instanceId: string,
		beforeTurnRecordId?: string,
	): Promise<ProcessDetailUiSnapshotResponseBody | null> {
		// Read all durable state before yielding, including the page's event watermark.
		const data = readPage(this.deps, instanceId, beforeTurnRecordId);
		if (!data) return null;
		const { process, turnRecords, turnRecordIds, events, session, summaries } = data;
		const projects = this.deps.projects.listByInstance(instanceId);
		const metadata = buildProcessDetailMetadataFields(this.deps, process, projects);
		const { startup, workerLease, leases, currentStart, evidenceTurns } = readStartup(
			this.deps,
			data,
		);
		const currentTurnRecordId =
			currentStart?.state.kind === "accepted" ? currentStart.state.turnRecordId : null;
		const activeRecord = evidenceTurns.find(
			(turn) => turn.id === currentTurnRecordId && turn.status === "running",
		);
		const activeSummary = activeRecord
			? (summaries[activeRecord.id] ?? this.deps.turnSummaries.get(activeRecord.id))
			: null;
		const activeTurn = activeRecord
			? {
					...(activeSummary ?? emptyCompactTurnSummary()),
					turnRecordId: activeRecord.id,
					turnId: activeRecord.turnId,
					turnType: activeRecord.turnType,
					pathType: activeRecord.pathType,
					startedAt: activeRecord.startedAt,
					summaryPending: !activeSummary,
				}
			: null;
		const { page, plannedNextTurn } = presentPage(this.deps, data, {
			activeTurn,
			currentStart,
			currentTurnRecordId,
			metadata,
		});
		const structural = parseStructuralProcessState(parseProcessStateJsonLenient(process.stateJson));
		const semanticEntryRefs = {
			...session?.primaryPath.semanticEntryRefs,
			...structural.semanticEntryRefs,
		};
		semanticEntryRefs.rootEntry ??= session?.primaryPath.semanticEntryRefs.rootEntry ?? null;
		semanticEntryRefs.currentPrimaryPathLeaf ??= session?.primaryPath.currentLeaf ?? null;
		const primaryPath: PrimaryPathUiSnapshot = {
			instanceId,
			rebuiltAt: new Date().toISOString(),
			throughEventSequence: page.primaryPath.throughEventSequence,
			primaryPathEntries: [],
			labels: {},
			entryCount: session?.primaryPath.entryCount ?? 0,
			entriesOmitted: true,
			currentLeaf: semanticEntryRefs.currentPrimaryPathLeaf,
			semanticEntryRefs,
			turnAnnotations: [],
			detailRail: { keyPoints: [], futureTurns: [], currentPosition: null },
			turnState: {
				currentTurnRecordId,
				workerState: workerLease?.state ?? null,
				isStreaming: activeTurn !== null,
				activeTurn,
			},
		};

		const selectedTurnDescription = metadata.selectedTurn?.description ?? null;
		const recovery = buildCurrentTurnRecovery({
			process,
			turnRecords: evidenceTurns,
			selectedTurnDescription,
			piEntries: [],
			continuation: session?.continuationByTurnRecordId[currentTurnRecordId ?? ""],
			turnStarts: this.deps.turnStarts,
		});
		const externalTriggerSignals = buildExternalTriggerSignals({
			externalTriggers: metadata.selectedTurn?.externalTriggers ?? [],
			events,
			isWaitingForSelectedTurn:
				process.lifecycleStatus === "waiting" &&
				(metadata.selectedTurn?.turnId ?? null) === (process.selectedTurnId ?? null),
		});
		for (const current of this.deps.externalSourceService?.currentGenerations(instanceId) ?? []) {
			const signal = externalTriggerSignals.find((signal) => signal.triggerId === current.id);
			if (!signal) continue;
			const annotation = this.deps.turnAnnotations.findByKey(
				instanceId,
				`external_observation:${current.id}:${current.generation}`,
			);
			if (annotation)
				Object.assign(signal, {
					observation: normalizeExternalObservation(annotation.payload.observation) ?? undefined,
					refreshError: annotation.payload.refreshError,
					refreshedAt: annotation.payload.refreshedAt,
				});
		}
		const usageEstimate = buildUsageEstimate({
			turnRecords,
			activeTurn,
			currentTurnRecordId,
			usageByTurnRecordId: Object.fromEntries(
				Object.entries(summaries).map(([id, summary]) => [id, summary.usage]),
			),
			tracePreviewsByTurnRecordId: page.timeline.tracePreviewsByTurnRecordId,
		});
		const partial = Boolean(data.history.beforeTurnRecordId || beforeTurnRecordId);
		if (partial && usageEstimate) {
			usageEstimate.isPartial = true;
			usageEstimate.historyLimited = true;
		}
		const prompt = { ...(session?.prompt ?? { text: null, createdAt: null }) };
		prompt.text ??= extractInitialPromptFromParamsJson(process.paramsJson);
		return {
			...page,
			...metadata,
			process: projectProcessForUiSnapshot(process),
			primaryPath,
			timeline: { ...page.timeline, prompt, externalTriggerSignals },
			plannedNextTurn,
			instanceTree: {
				...presentProcessInstanceTree({
					process,
					turnRecords,
					leases,
					observations: this.deps.executionInspections.listContextFacts(instanceId, turnRecordIds),
					turnDetails: metadata.runDetails.turns,
					currentPiEntryId: session?.leafId ?? null,
				}),
				...(partial ? { partial: true } : {}),
			},
			recovery,
			startup,
			startupRecovery: startup.recovery,
			processError: buildCurrentProcessError({
				process,
				events,
				selectedTurnDescription,
				currentTurnRecovery: recovery,
			}),
			usageEstimate,
			persistedModelSelectionWarning: readPersistedModelSelectionWarning(process),
			sessionTransfer: presentSessionTransferOperation(
				this.deps.sessionTransferService?.activeForProcess(process.id) ?? null,
			),
		};
	}
}
