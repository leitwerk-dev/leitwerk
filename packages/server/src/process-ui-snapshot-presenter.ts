import {
	asUnknownRecord as asRecord,
	CONTINUE_PROMPT_METADATA_KEY,
	DEFAULT_CONTINUE_PROMPT,
	formatProcessIdentifier as formatDefinition,
	inferTerminalRecordingFailedTurnRecoveryContext,
	normalizeContinuePrompt,
	type ProcessEvent,
	type ProcessInput,
	type ProcessInstance,
	type ProcessProject,
	type ProcessTurnAnnotation,
	type ProcessTurnRecord,
	parseProcessStateJsonLenient,
	readFailedTurnRecoveryContext,
	trimString as stringValue,
	trimToNull as stringValueOrNull,
	type TurnStartRecord,
	type WorkerLease,
} from "@leitwerk-dev/domain";
import { parseStructuralProcessState } from "@leitwerk-dev/process-sdk";
import {
	buildActiveTimelineTurnSummary,
	buildUsageSnapshotsByTurnRecordId,
	type CompactActiveTurnSnapshot,
	type CompactTurnSummary,
	type CurrentProcessErrorSummary,
	type CurrentTurnRecoverySummary,
	emptyCompactTurnSummary,
	extractFirstUserPromptOnBranch,
	extractInitialPromptFromParamsJson,
	hasTurnContinuationProgress,
	mergeUsageSnapshots,
	type PiSessionEntry,
	type PrimaryPathUiSnapshot,
	type ProcessDetailUiSnapshotResponseBody,
	type ProcessExternalTriggerSignal,
	type ProcessExternalTriggerSummary,
	type ProcessSelectedTurnSummary,
	type ProcessTimelineInputSummary,
	type ProcessTimelineSnapshot,
	type ProcessTimelineTurnSummary,
	type ProcessUiSnapshotProcess,
	type ProcessUsageEstimateSnapshot,
	type ReadonlyEntryTree,
	resolveTurnContinuationUserPrompt,
	type TurnTracePreview,
	type TurnTraceSnapshot,
	timelinePresentationForTurnType,
} from "@leitwerk-dev/protocol";
import type { HistoryWindow } from "./db/history-window.js";
import type { SessionSummary } from "./db/turn-summary-repo.js";
import { normalizeExternalObservation } from "./external-source-reporting.js";
import { getScheduledActionDetailForProcess } from "./future-execution-presenter.js";
import { physicalWorkerStarts, type WorkerAcceptance } from "./physical-worker-starts.js";
import type { ReadonlyPiSessionTree } from "./pi-session-tree.js";
import { listVisibleActionsForProcess } from "./process-action-presenter.js";
import { pendingTurnWait } from "./process-engine/turn-wait-state.js";
import { resolveCurrentExecutionTurnRecordId } from "./process-execution.js";
import { buildProcessFlowViewForProcess, getProcessGraph } from "./process-graph.js";
import { presentProcessInstanceTree } from "./process-instance-tree-presenter.js";
import { getProcessDisplayName } from "./process-operator-attention.js";
import { presentProcessTurnNavigation } from "./process-turn-navigation.js";
import {
	buildTurnTracePreviewFromCompactSummary,
	buildTurnTracePreviewsFromSession,
} from "./process-turn-trace.js";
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
		input.currentExecutionTurnRecordId == null &&
		typeof input.process.metadata?.retryFromTurnRecordId === "string"
			? input.process.metadata.retryFromTurnRecordId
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
		getById(id: string): import("@leitwerk-dev/domain").TurnStartRecord | null;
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
	const failedTurnRecordId = resolveCurrentExecutionTurnRecordId(input.process, input.turnStarts);
	if (!failedTurnRecordId) {
		return null;
	}
	const failedTurnRecord = input.turnRecords.find(
		(turnRecord) => turnRecord.id === failedTurnRecordId,
	);
	if (
		!failedTurnRecord ||
		failedTurnRecord.status !== "failed" ||
		failedTurnRecord.turnId !== input.process.selectedTurnId
	) {
		return null;
	}
	const recoveryContext =
		readFailedTurnRecoveryContext(input.process.metadata, failedTurnRecord.id) ??
		inferTerminalRecordingFailedTurnRecoveryContext(failedTurnRecord);
	const continuationBounds = { endedAt: failedTurnRecord.endedAt };
	const canContinue =
		failedTurnRecord.turnType === "llm" &&
		recoveryContext !== null &&
		(input.continuation?.hasProgress ??
			hasTurnContinuationProgress(input.piEntries, failedTurnRecord, continuationBounds));
	const rawErrorSummary = stringValueOrNull(failedTurnRecord.errorSummary);
	const presentation = formatProcessErrorPresentation(rawErrorSummary, failedTurnRecord.errorClass);
	const acceptedStart =
		input.process.currentExecution?.kind === "worker_start"
			? input.turnStarts.getById(input.process.currentExecution.id)
			: null;
	const acceptedLlmStart =
		acceptedStart?.state.kind === "accepted" && acceptedStart.state.start.kind === "llm"
			? acceptedStart.state.start
			: null;
	return {
		turnRecordId: failedTurnRecord.id,
		title: input.selectedTurnDescription ?? formatDefinition(failedTurnRecord.turnId),
		summary: presentation.summary,
		guidance: presentation.guidance,
		technicalDetail: presentation.technicalDetail,
		defaultContinuePrompt:
			input.continuation?.userPrompt ??
			resolveTurnContinuationUserPrompt(input.piEntries, failedTurnRecord, continuationBounds) ??
			normalizeContinuePrompt(input.process.metadata?.[CONTINUE_PROMPT_METADATA_KEY]) ??
			recoveryContext?.suggestedContinuePrompt ??
			DEFAULT_CONTINUE_PROMPT,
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
export function buildProcessUiSnapshotProjections(input: {
	/** @internal */
	process: ProcessInstance;
	/** @internal */
	turnStarts?: {
		/** @internal */
		getById(id: string): TurnStartRecord | null;
	};
	/** @internal */
	startupTurnStarts?: readonly TurnStartRecord[];
	/** @internal */
	workerAcceptances?: readonly WorkerAcceptance[];
	/** @internal */
	workerLeases?: readonly WorkerLease[];
	/** @internal */
	startupObservations?: readonly import("@leitwerk-dev/domain").StartupObservation[];
	/** @internal */
	turnRecords: readonly ProcessTurnRecord[];
	/** @internal */
	turnAnnotations: readonly ProcessTurnAnnotation[];
	/** @internal */
	events: readonly ProcessEvent[];
	/** @internal */
	inputs: readonly ProcessInput[];
	/** @internal */
	selectedTurn: ProcessSelectedTurnSummary | null;
	/** @internal */
	primaryPathSnapshot: PrimaryPathUiSnapshot;
	/** @internal */
	sessionTree?: ReadonlyPiSessionTree;
	/** @internal */
	sessionSummary?: SessionSummary | null;
	/** @internal */
	eventSummariesByTurnRecordId?: Record<string, CompactTurnSummary>;
	/** @internal */
	eventUsageByTurnRecordId?: Record<string, TurnTraceSnapshot["usage"]>;
	/** @internal */
	activeModelProfileId?: string | null;
}) {
	const previews =
		input.sessionSummary?.tracePreviewsByTurnRecordId ??
		(input.sessionTree
			? buildTurnTracePreviewsFromSession({
					tree: input.sessionTree,
					turnRecords: input.turnRecords,
					events: input.events,
				})
			: {});
	const tracePreviewsByTurnRecordId: Record<string, TurnTracePreview> = {};
	for (const turn of input.turnRecords) {
		const turnRecordId = turn.id;
		const preview = previews[turnRecordId];
		if (preview) {
			tracePreviewsByTurnRecordId[turnRecordId] = preview;
			continue;
		}
		const summary = input.eventSummariesByTurnRecordId?.[turnRecordId];
		if (turn.status === "running" || !summary) continue;
		tracePreviewsByTurnRecordId[turnRecordId] = buildTurnTracePreviewFromCompactSummary(
			turnRecordId,
			summary,
		);
	}
	const currentLeafEntryId =
		input.primaryPathSnapshot.currentLeaf?.entryId ??
		input.primaryPathSnapshot.semanticEntryRefs.currentPrimaryPathLeaf?.entryId ??
		null;
	const prompt = {
		...(input.sessionSummary?.prompt ??
			(input.sessionTree
				? extractFirstUserPromptOnBranch(
						input.sessionTree as unknown as ReadonlyEntryTree<PiSessionEntry>,
						currentLeafEntryId,
					)
				: { text: null, createdAt: null })),
	};
	prompt.text ??= extractInitialPromptFromParamsJson(input.process.paramsJson);
	const activeTurn = input.primaryPathSnapshot.turnState.activeTurn;
	const currentExecutionTurnRecordId = resolveCurrentExecutionTurnRecordId(
		input.process,
		input.turnStarts ?? { getById: () => null },
	);
	const recovery = buildCurrentTurnRecovery({
		process: input.process,
		turnRecords: input.turnRecords,
		selectedTurnDescription: input.selectedTurn?.description ?? null,
		piEntries: (input.sessionTree?.entries ?? []) as unknown as PiSessionEntry[],
		continuation:
			input.sessionSummary?.continuationByTurnRecordId[currentExecutionTurnRecordId ?? ""],
		turnStarts: input.turnStarts ?? { getById: () => null },
	});
	const startup = presentProcessStartupSummary(
		buildStartupEvidence({
			events: input.events,
			process: input.process,
			turnStarts: input.startupTurnStarts ?? [],
			leases: input.workerLeases ?? [],
			turnRecords: input.turnRecords,
		}),
	);
	startup.workerStarts = physicalWorkerStarts({
		leases: input.workerLeases ?? [],
		turnStarts: input.startupTurnStarts ?? [],
		turnRecords: input.workerAcceptances ?? input.turnRecords,
		observations: input.startupObservations ?? [],
	});
	return {
		/** @internal */
		process: projectProcessForUiSnapshot(input.process),
		/** @internal */
		primaryPath: input.primaryPathSnapshot,
		/** @internal */
		timeline: {
			/** @internal */
			prompt,
			/** @internal */
			turns: presentProcessTimelineTurns({
				process: input.process,
				turnRecords: input.turnRecords,
				turnAnnotations: input.turnAnnotations,
				events: input.events,
				activeTurn,
				currentExecutionTurnRecordId,
				selectedTurnType: input.selectedTurn?.kind ?? null,
				activeModelProfileId: input.activeModelProfileId,
			}),
			/** @internal */
			tracePreviewsByTurnRecordId,
			/** @internal */
			inputs: input.inputs.map(buildTimelineInputSummary),
			/** @internal */
			externalTriggerSignals: buildExternalTriggerSignals({
				externalTriggers: input.selectedTurn?.externalTriggers ?? [],
				events: input.events,
				isWaitingForSelectedTurn:
					input.process.lifecycleStatus === "waiting" &&
					(input.selectedTurn?.turnId ?? null) === (input.process.selectedTurnId ?? null),
			}),
		} satisfies ProcessTimelineSnapshot,
		/** @internal */
		recovery,
		/** @internal */
		startup,
		/** @internal */
		startupRecovery: startup.recovery,
		/** @internal */
		processError: buildCurrentProcessError({
			process: input.process,
			events: input.events,
			selectedTurnDescription: input.selectedTurn?.description ?? null,
			currentTurnRecovery: recovery,
		}),
		/** @internal */
		usageEstimate: buildUsageEstimate({
			turnRecords: input.turnRecords,
			activeTurn,
			currentTurnRecordId: activeTurn?.turnRecordId ?? currentExecutionTurnRecordId,
			usageByTurnRecordId:
				input.eventUsageByTurnRecordId ?? buildUsageSnapshotsByTurnRecordId(input.events),
			tracePreviewsByTurnRecordId,
		}),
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

function includeMissingRecords<T extends { id: string }>(
	records: T[],
	ids: (string | null | undefined)[],
	load: (missing: string[]) => T[],
): void {
	const missing = new Set(ids.filter((id): id is string => Boolean(id)));
	for (const record of records) missing.delete(record.id);
	if (missing.size) records.push(...load([...missing]));
}

function pageAnnotations(
	annotations: ProcessTurnAnnotation[],
	turns: readonly ProcessTurnRecord[],
	window: HistoryWindow,
): ProcessTurnAnnotation[] {
	const ids = new Set(turns.map((turn) => turn.id));
	const entries = new Set(turns.flatMap((turn) => [turn.resultPiEntryId, turn.forkPiEntryId]));
	const relevant = annotations.filter(({ references, createdAt, payload }) => {
		if (!window.since && !window.until) return true;
		if (typeof payload.targetTurnRecordId === "string" && ids.has(payload.targetTurnRecordId))
			return true;
		// Prefer explicit turn links even when timestamps tie or a result is also the next fork.
		let linked = false;
		for (const ref of references) {
			if (ref.kind !== "turn_record") continue;
			if (ids.has(ref.turnRecordId)) return true;
			linked = true;
		}
		if (linked) return false;
		if (references.some((ref) => ref.kind === "entry" && entries.has(ref.entryId))) return true;
		return (
			(!window.since || createdAt >= window.since) && (!window.until || createdAt <= window.until)
		);
	});
	// Projections written before compact timeline annotations can contain the
	// entire external event. Keep the source in diagnostics and Trace only.
	return relevant.map((annotation) => {
		if (!("event" in annotation.payload)) return annotation;
		const { event: _, ...payload } = annotation.payload;
		return { ...annotation, payload };
	});
}

export class ProcessUiSnapshotAssembler {
	constructor(private readonly deps: ProcessUiSnapshotDeps) {}

	private workerHistory(
		process: ProcessInstance,
		turns: readonly ProcessTurnRecord[],
		window: HistoryWindow,
	) {
		const instanceId = process.id;
		const workerLeases = this.deps.leases.listByInstance(instanceId, window);
		const workerLease = this.deps.leases.getByInstance(instanceId);
		if (workerLease && !workerLeases.some((lease) => lease.id === workerLease.id)) {
			workerLeases.push(workerLease);
		}
		includeMissingRecords(
			workerLeases,
			turns.map((turn) => turn.acceptedWorkerLeaseId),
			(ids) => this.deps.leases.listByIds(instanceId, ids),
		);
		// A lease can span many turns. Its launch belongs to the original start,
		// even when that start and acceptance precede the visible window.
		const startupTurnStarts = this.deps.turnStarts.listByInstance(instanceId, window);
		const launchIds = new Set(workerLeases.map((lease) => lease.turnStartRecordId));
		const startIds = [...launchIds, ...turns.map((turn) => turn.turnStartRecordId)];
		if (process.currentExecution?.kind === "worker_start")
			startIds.push(process.currentExecution.id);
		includeMissingRecords(startupTurnStarts, startIds, (ids) =>
			this.deps.turnStarts.listByIds(instanceId, ids),
		);
		const workerAcceptances: WorkerAcceptance[] = [...turns];
		includeMissingRecords(
			workerAcceptances,
			startupTurnStarts.map((start) =>
				launchIds.has(start.id) && start.state.kind === "accepted"
					? start.state.turnRecordId
					: null,
			),
			(ids) => this.deps.turnRecords.listWorkerAcceptances(instanceId, ids),
		);
		return { workerLease, workerLeases, startupTurnStarts, workerAcceptances };
	}

	private timelineAnnotations(
		instanceId: string,
		window: HistoryWindow,
		pinned?: ProcessTurnRecord,
	) {
		// Actions reserve the next worker turn. Look back one distinct timestamp
		// so a decision survives even if several turns tie across the cursor.
		const previous = (time: string) =>
			this.deps.turnRecords.previousTurnTime(instanceId, time) ?? time;
		const since = window.since && previous(window.since);
		const annotations = this.deps.turnAnnotations.listForTimeline(instanceId, { ...window, since });
		if (
			pinned &&
			((window.since && pinned.startedAt < window.since) ||
				(window.until && pinned.startedAt >= window.until))
		) {
			const linked = this.deps.turnAnnotations.listForTimeline(instanceId, {
				since: previous(pinned.startedAt),
				until: pinned.startedAt,
			});
			for (const annotation of linked) {
				if (
					annotation.payload.targetTurnRecordId === pinned.id &&
					!annotations.some((row) => row.id === annotation.id)
				)
					annotations.push(annotation);
			}
		}
		return annotations;
	}

	async assemble(
		instanceId: string,
		beforeTurnRecordId?: string,
	): Promise<ProcessDetailUiSnapshotResponseBody | null> {
		const process = this.deps.processes.getById(instanceId);
		if (!process) {
			return null;
		}
		// Capture every synchronous durable read before yielding so one response cannot
		// combine process/turn state from opposite sides of a concurrent mutation.
		const projects = this.deps.projects.listByInstance(instanceId);
		const before = beforeTurnRecordId ? this.deps.turnRecords.getById(beforeTurnRecordId) : null;
		if (beforeTurnRecordId && before?.instanceId !== instanceId) return null;
		const page = this.deps.turnRecords.listPage(instanceId, before ?? undefined, 41);
		const hasMore = page.length > 40;
		const turnRecords = hasMore ? page.slice(1) : page;
		const cursor = hasMore ? turnRecords[0] : null;
		const window = {
			since: cursor?.startedAt,
			until: before?.startedAt,
		};
		// Decide which page owns startup before adding the current execution for
		// recovery. Human decisions may precede the first worker by several pages.
		const firstStartId =
			hasMore || before ? this.deps.turnStarts.firstAcceptedId(instanceId) : null;
		const ownsStartup = firstStartId
			? turnRecords.some((turn) => turn.turnStartRecordId === firstStartId)
			: !before;
		// The accepted execution can sort before the newest page (including tied
		// timestamps). Keep its live or recovery controls without moving the cursor.
		const currentTurnRecordId = resolveCurrentExecutionTurnRecordId(process, this.deps.turnStarts);
		let pinned: ProcessTurnRecord | undefined;
		if (
			currentTurnRecordId &&
			(process.lifecycleStatus === "active" || process.lifecycleStatus === "error") &&
			!turnRecords.some((turn) => turn.id === currentTurnRecordId)
		) {
			const current = this.deps.turnRecords.getById(currentTurnRecordId);
			if (
				current?.instanceId === instanceId &&
				current.turnId === process.selectedTurnId &&
				(current.status === "running" || current.status === "failed")
			) {
				pinned = current;
				turnRecords.push(current);
			}
		}
		const turnRecordIds = turnRecords.map((turn) => turn.id);
		const mapped = this.deps.mappedRuns?.listForNavigation(
			instanceId,
			turnRecords.flatMap((turn) => (turn.iteration ? [turn.iteration] : [])),
		);
		const events = this.deps.events.listUiSnapshotEvents(instanceId, turnRecordIds);
		const turnAnnotations = this.timelineAnnotations(instanceId, window, pinned);
		const inputs = this.deps.inputs.listForTimeline(instanceId, window);
		const leafOutcomeSnapshots = this.deps.leafOutcomeSnapshots.listByInstance(instanceId, window);
		const questionRequests = this.deps.questionRequests.listForTimeline(instanceId, turnRecordIds);
		const toolApprovalRequests = this.deps.toolApprovalRequests.listForTimeline(
			instanceId,
			turnRecordIds,
		);
		const { workerLease, workerLeases, startupTurnStarts, workerAcceptances } = this.workerHistory(
			process,
			turnRecords,
			ownsStartup ? { until: window.until } : window,
		);
		const metadata = buildProcessDetailMetadataFields(this.deps, process, projects);
		const session = this.deps.turnSummaries.getSession(instanceId);
		const summaries = this.deps.turnSummaries.listByInstance(instanceId, turnRecordIds);
		const activeRecord = turnRecords.find(
			(turn) => turn.id === currentTurnRecordId && turn.status === "running",
		);
		const activeTurn = activeRecord
			? {
					...(summaries[activeRecord.id] ?? emptyCompactTurnSummary()),
					turnRecordId: activeRecord.id,
					turnId: activeRecord.turnId,
					turnType: activeRecord.turnType,
					pathType: activeRecord.pathType,
					startedAt: activeRecord.startedAt,
					summaryPending: !summaries[activeRecord.id],
				}
			: null;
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
			throughEventSequence: this.deps.events.latestSequence(instanceId),
			primaryPathEntries: [],
			labels: {},
			entryCount: session?.primaryPath.entryCount ?? 0,
			entriesOmitted: true,
			currentLeaf: semanticEntryRefs.currentPrimaryPathLeaf,
			semanticEntryRefs,
			turnAnnotations: pageAnnotations(
				session?.primaryPath.turnAnnotations ?? [],
				turnRecords,
				window,
			),
			detailRail: { keyPoints: [], futureTurns: [], currentPosition: null },
			turnState: {
				currentTurnRecordId,
				workerState: workerLease?.state ?? null,
				isStreaming: activeTurn !== null,
				activeTurn,
			},
		};
		const projections = buildProcessUiSnapshotProjections({
			process,
			turnStarts: this.deps.turnStarts,
			startupTurnStarts,
			workerAcceptances,
			workerLeases,
			startupObservations:
				this.deps.startupObservations?.listByLeases(workerLeases.map((lease) => lease.id)) ?? [],
			turnRecords,
			turnAnnotations,
			events,
			inputs,
			selectedTurn: metadata.selectedTurn,
			primaryPathSnapshot: primaryPath,
			sessionSummary: session,
			eventSummariesByTurnRecordId: summaries,
			eventUsageByTurnRecordId: Object.fromEntries(
				Object.entries(summaries).map(([id, summary]) => [id, summary.usage]),
			),
			activeModelProfileId:
				metadata.modelConfiguration.effectiveSelectedTurn?.modelProfileId ?? null,
		});
		for (const current of this.deps.externalSourceService?.currentGenerations(instanceId) ?? []) {
			const signal = projections.timeline.externalTriggerSignals.find(
				(signal) => signal.triggerId === current.id,
			);
			const annotation = turnAnnotations.find(
				(annotation) =>
					annotation.annotationKey === `external_observation:${current.id}:${current.generation}`,
			);
			if (signal && annotation)
				Object.assign(signal, {
					observation: normalizeExternalObservation(annotation.payload.observation) ?? undefined,
					refreshError: annotation.payload.refreshError,
					refreshedAt: annotation.payload.refreshedAt,
				});
		}
		if ((hasMore || before) && projections.usageEstimate) {
			projections.usageEstimate.isPartial = true;
			projections.usageEstimate.historyLimited = true;
		}
		// Later worker launches have their own physical start evidence. Treating
		// the first one on each page as process startup fabricates extra attempts.
		if (!ownsStartup) {
			projections.startup.attempts = [];
			projections.startup.authoritativeAttemptId = null;
		}
		const navigation = presentProcessTurnNavigation({
			graph: getProcessGraph(this.deps.processGraphs, process.processId),
			turns: projections.timeline.turns,
			selectedTurnId: process.selectedTurnId,
			lifecycleStatus: process.lifecycleStatus,
			turnRecords,
			mapped,
		});

		return {
			...projections,
			timeline: {
				...projections.timeline,
				turns: navigation.turns,
				history: { beforeTurnRecordId: cursor?.id ?? null },
			},
			plannedNextTurn: navigation.plannedNextTurn,
			instanceTree: presentProcessInstanceTree({
				process,
				turnRecords,
				leases: workerLeases,
				observations: this.deps.executionInspections.listContextFacts(instanceId, turnRecordIds),
				turnDetails: metadata.runDetails.turns,
				currentPiEntryId: session?.leafId ?? null,
			}),
			leafOutcomeSnapshots,
			questionRequests,
			toolApprovalRequests,
			...metadata,
			persistedModelSelectionWarning: readPersistedModelSelectionWarning(process),
			session: { signature: session?.signature ?? null },
			sessionTransfer: presentSessionTransferOperation(
				this.deps.sessionTransferService?.activeForProcess(process.id) ?? null,
			),
		};
	}
}
