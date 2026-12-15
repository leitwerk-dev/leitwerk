<script lang="ts">
import type {
	FutureLaunchSummary,
	LauncherModelConfigDefaults,
	LauncherModelConfigPreview,
	LauncherTurnModelConfigPreview,
	ProcessRetryConfig,
	ScheduleConfigInput,
	UiLauncherSummary,
} from "@leitwerk-dev/protocol/http-contracts";
import type {
	LauncherFieldDefinition,
	LauncherFieldOptionDefinition,
	LauncherReadiness,
	LauncherValidationError,
} from "@leitwerk-dev/protocol/launcher-contract";
import ModelPolicyDetails from "../chronicle/components/ModelPolicyDetails.svelte";
import ModelProfileOptions from "../chronicle/components/ModelProfileOptions.svelte";
import {
	fetchLauncherDefaults,
	fetchLauncherModelConfigPreview,
	fetchLauncherOptions,
	fetchLauncherReadiness,
	fetchLauncherRecentValues,
	launchLauncher,
	previewCronExpression,
	updateScheduledLaunch,
	validateLauncher,
} from "../lib/api.js";
import { getBrowserStorage } from "../lib/browser-storage.js";
import { formatLocalDateTime24Hour, formatUtcDateTime24Hour } from "../lib/format.js";
import { LatestRequest } from "../lib/latest-request.svelte.js";
import {
	normalizeLauncherRecentValues,
	readLauncherRecentValues,
	writeLauncherRecentValue,
} from "../lib/launcher-recent-values.js";
import { followLink } from "../lib/router.svelte.js";
import { onSettingsChanged } from "../lib/settings.js";
import FormFieldRenderer from "./FormFieldRenderer.svelte";
import LaunchChecklist from "./LaunchChecklist.svelte";
import LauncherReadinessNotice from "./LauncherReadinessNotice.svelte";
import LaunchSummary from "./LaunchSummary.svelte";
import type { LauncherDrafts } from "./launcher-drafts.js";
import {
	buildLauncherDefaultsNotice,
	getFirstLauncherFieldIdWithErrors,
	normalizeLauncherValidationErrors,
} from "./launcher-form-copy.js";
import {
	buildLauncherModelSummaryView,
	describeDefaultModelDisplayLine,
	describeTurnModelDisplayLine,
	getDefaultModelBlankOptionLabel,
	getLauncherModelCustomizationState,
	summarizeLauncherModels,
} from "./launcher-model-config.js";
import {
	localScheduleDateTime,
	prefillScheduleDateTime,
	scheduleDateTimeToIso,
} from "./launcher-schedule.js";
import {
	changeLauncherSelection,
	initializeLauncherSelections,
	type LauncherSelections,
	reconcileLauncherSelections,
	selectionValues,
} from "./launcher-selections.js";
import ScheduleDateTimePicker from "./ScheduleDateTimePicker.svelte";
import SkillSelector from "./SkillSelector.svelte";

type LauncherFieldInputValue = boolean | string;

interface Props {
	launcher: UiLauncherSummary;
	drafts?: LauncherDrafts;
	initialRelaunchDraft?: ProcessRetryConfig | null;
	initialTitle?: string | null;
	initialValues?: Record<string, unknown> | null;
	initialSkillIds?: readonly string[] | null;
	initialModelConfig?: LauncherModelConfigDefaults | null;
	initialSchedule?: ScheduleConfigInput | null;
	editingFutureLaunch?: FutureLaunchSummary | null;
	onLaunched: (instanceId: string, launchWarning?: string | null) => void;
	onScheduled?: (futureExecution: FutureLaunchSummary) => void;
}

let {
	launcher,
	drafts,
	initialRelaunchDraft = null,
	initialTitle = undefined,
	initialValues = null,
	initialSkillIds = null,
	initialModelConfig = null,
	initialSchedule = null,
	editingFutureLaunch = null,
	onLaunched,
	onScheduled,
}: Props = $props();

let titleInputValue = $state("");
let selectedSkillIds = $state<string[]>([]);
let fieldInputValues = $state<Record<string, LauncherFieldInputValue>>({});
let fieldOptionsById = $state<Record<string, readonly LauncherFieldOptionDefinition[]>>({});
let knownFieldOptionsById = $state<Record<string, readonly LauncherFieldOptionDefinition[]>>({});
let launcherSelections: LauncherSelections = {};
let recentFieldValuesById = $state<Record<string, readonly string[]>>({});
let defaultModelProfileId = $state("");
let turnModelProfileIds = $state<Record<string, string>>({});
let advancedModelConfigOpen = $state(false);
let turnModelProfileIdsBeforeEditing = $state<Record<string, string> | null>(null);
const defaultsRequest = new LatestRequest("We couldn't load the starter values", true);
let defaultsWarnings = $state<LauncherValidationError[]>([]);
const optionsRequest = new LatestRequest("We couldn't refresh the available options");
let modelConfigPreview = $state<LauncherModelConfigPreview | null>(null);
let recommendedDefaultModelPreview = $state<LauncherModelConfigPreview["defaultModel"] | null>(
	null,
);
const modelPreviewRequest = new LatestRequest("We couldn't refresh the model preview");
let readiness = $state<LauncherReadiness | null>(null);
const readinessRequest = new LatestRequest("Couldn't check configuration", false, true);
const readinessError = $derived(readinessRequest.error !== null);
let readinessRevision = $state(0);
const readinessKey = $derived(
	JSON.stringify({ launcherId: launcher.id, input: buildLaunchInput() }),
);
const readinessPending = $derived(
	Boolean(launcher.readiness) && readinessRequest.key !== readinessKey,
);

$effect(() => {
	if (!launcher.readiness || defaultsRequest.loading) return;
	const key = readinessKey;
	readinessRevision;
	const input = buildLaunchInput();
	return readinessRequest.schedule(
		key,
		async (isCurrent) => {
			const result = await fetchLauncherReadiness(launcher.id, input);
			if (isCurrent()) readiness = result;
		},
		150,
	);
});

let submitBusy = $state(false);
let activeLaunchRunId = $state<string | null>(null);
let submitError = $state<string | null>(null);
let submitSuccess = $state<string | null>(null);
let formErrors = $state<string[]>([]);
let fieldErrors = $state<Record<string, string[]>>({});
let touchedFields = $state<Record<string, boolean>>({});
let revealedFields = $state<Record<string, boolean>>({});
let revealAllErrors = $state(false);
const validationCheck = new LatestRequest("Couldn't validate the launch values. Try again.");
let validationRevision = $state(0);
let settingsRevision = $state(0);
let validationDelay = 0;
let scheduleMode = $state<ScheduleConfigInput["mode"]>("now");
let scheduledAt = $state(localScheduleDateTime());
const scheduledRunAtIso = $derived(scheduleDateTimeToIso(scheduledAt));
let cronExpression = $state("");
let cronPreviewAt = $state<string | null>(null);
const cronPreview = new LatestRequest("Couldn't preview this cron");

const draft = $derived({
	title: titleInputValue,
	fields: { ...fieldInputValues },
	skillIds: [...selectedSkillIds],
	defaultModelProfileId,
	turnModelProfileIds: { ...turnModelProfileIds },
	scheduleMode,
	scheduledAt: { ...scheduledAt },
	cronExpression,
});
let initialDraftKey = $state<string | null>(null);
let hasDraft = $state(false);

$effect(() => {
	if (!drafts || initialDraftKey === null) return;
	hasDraft = JSON.stringify(draft) !== initialDraftKey;
	if (hasDraft) drafts.set(launcher.id, draft);
	else drafts.delete(launcher.id);
});

function clearDraft() {
	initialDraftKey = null;
	hasDraft = false;
	drafts?.delete(launcher.id);
}

function discardDraft() {
	clearDraft();
	void loadDefaults();
}

$effect(() =>
	onSettingsChanged(() => {
		settingsRevision += 1;
		void loadModelConfigPreview(fieldInputValues, buildLaunchModelConfig());
	}, true),
);
let deferredDependentRefreshValues = $state.raw<Record<string, LauncherFieldInputValue> | null>(
	null,
);

const launcherSkills = $derived(launcher.skills ?? []);
const recentValueFields = $derived(
	launcher.launchConfigSchema.fields.filter(
		(field) => field.kind === "text" && field.rememberRecentValues === true,
	),
);
const fields = $derived(
	launcher.launchConfigSchema.fields.map((field) => {
		const presentation = field.kind === "boolean" && field.checkbox;
		if (!presentation) return field;
		const checked = getBooleanValue(field.id) === presentation.checkedValue;
		return {
			...field,
			label: presentation.label,
			description: checked ? presentation.checkedDescription : presentation.uncheckedDescription,
		};
	}),
);
const inactiveSteps = $derived(
	new Set(
		fields.flatMap((field) =>
			field.checkbox && field.checkbox.checkedValue !== getBooleanValue(field.id)
				? (field.checkbox.turnsWhenChecked ?? [])
				: [],
		),
	),
);
const activeOverrides = $derived(
	Object.fromEntries(Object.entries(turnModelProfileIds).filter(([id]) => !inactiveSteps.has(id))),
);
const modelCustomizationState = $derived(
	getLauncherModelCustomizationState({
		defaultModelProfileId,
		turnModelProfileIds: activeOverrides,
	}),
);
const activePreview = $derived(
	modelConfigPreview && {
		...modelConfigPreview,
		turns: modelConfigPreview.turns.filter((turn) => !inactiveSteps.has(turn.turnId)),
	},
);
const defaultModelDisplayLine = $derived(
	describeDefaultModelDisplayLine(modelConfigPreview?.defaultModel ?? null),
);
const modelSummaryView = $derived(
	buildLauncherModelSummaryView({
		preview: activePreview,
		hasCustomizations: modelCustomizationState.hasCustomizations,
	}),
);
const recommendedDefaultModelProfile = $derived(
	recommendedDefaultModelPreview?.profile ??
		(defaultModelProfileId.trim() === ""
			? (modelConfigPreview?.defaultModel.profile ?? null)
			: null),
);
const defaultModelBlankOptionLabel = $derived(
	getDefaultModelBlankOptionLabel(recommendedDefaultModelProfile),
);
const defaultModelSelectableProfiles = $derived(
	launcher.modelConfigSchema?.availableProfiles ?? [],
);
const defaultsNotice = $derived(
	buildLauncherDefaultsNotice({
		fields: launcher.launchConfigSchema.fields,
		values: fieldInputValues,
		warnings: defaultsWarnings,
	}),
);
const fieldErrorCount = $derived(
	Object.values(fieldErrors).reduce((total, messages) => total + messages.length, 0),
);
const titleField: LauncherFieldDefinition = {
	id: "process-title",
	label: "Title",
	kind: "text",
	placeholder: "Optional title",
	description: "Leave blank to generate a title later.",
};
const validationFields = $derived([
	...fields,
	titleField,
	{ id: "model-config", label: "Model setup", kind: "text" as const },
	{ id: "skills", label: "Skills", kind: "text" as const },
	{ id: "schedule-date", label: "Start at", kind: "text" as const },
	{ id: "schedule-cron", label: "Cron expression", kind: "text" as const },
]);
const validationRequest = $derived({
	...(editingFutureLaunch ? { futureExecutionId: editingFutureLaunch.id } : {}),
	title: buildSubmittedTitle(),
	launcherInput: buildLaunchInput(),
	modelConfig: buildLaunchModelConfig(),
	schedule: buildScheduleConfig(),
	skillIds: [...selectedSkillIds],
});
const validationKey = $derived(
	JSON.stringify({ launcherId: launcher.id, request: validationRequest, settingsRevision }),
);
const validationPending = $derived(
	defaultsRequest.loading ||
		optionsRequest.loading ||
		deferredDependentRefreshValues !== null ||
		validationCheck.loading ||
		validationCheck.key !== validationKey,
);
const submitDisabled = $derived(
	submitBusy ||
		readinessPending ||
		readinessError ||
		(Boolean(launcher.readiness) && readiness?.status !== "ready") ||
		activeLaunchRunId !== null ||
		validationPending ||
		validationCheck.error !== null ||
		fieldErrorCount > 0 ||
		formErrors.length > 0,
);
const invalidFields = $derived(validationFields.filter((field) => fieldErrors[field.id]?.length));
const modelSummary = $derived(
	modelPreviewRequest.error
		? "Preview unavailable"
		: modelPreviewRequest.loading
			? "Checking models…"
			: summarizeLauncherModels(modelSummaryView.turns) ||
				defaultModelDisplayLine.modelName ||
				"Automatic",
);
const timingFieldId = $props.id();
const timing = $derived.by(() => {
	if (scheduleMode === "now") return "Start now";
	if (scheduleMode === "once")
		return scheduledRunAtIso
			? `${formatLocalDateTime24Hour(scheduledRunAtIso)} local · ${formatUtcDateTime24Hour(scheduledRunAtIso)}`
			: "Choose a start time";
	if (!cronExpression.trim()) return "Enter a cron expression";
	return [
		`${cronExpression} UTC`,
		cronPreviewAt
			? `Next run · ${formatLocalDateTime24Hour(cronPreviewAt)} local · ${formatUtcDateTime24Hour(cronPreviewAt)}`
			: cronPreview.loading
				? "Checking the next run…"
				: "Next run unavailable",
	].join("\n");
});
const summaryItems = $derived.by(() => {
	const entries: { fieldId: string; label: string; value: string; attention?: boolean }[] = [];
	for (const field of fields) {
		const { id: fieldId, label } = field;
		if (field.kind === "boolean") {
			const checked = getBooleanValue(fieldId) === (field.checkbox?.checkedValue ?? true);
			entries.push({
				fieldId,
				label,
				value: checked ? "Yes" : (field.checkbox?.uncheckedDescription ?? "No"),
				attention: !checked && Boolean(field.checkbox),
			});
			continue;
		}
		const raw = getStringValue(fieldId).trim();
		if (!field.required && !raw) continue;
		const selected = new Set(field.kind === "select" ? selectionValues(raw) : []);
		const value =
			field.kind === "select"
				? getFieldOptions(field)
						.filter((option) => selected.has(option.value))
						.map((option) => option.label)
						.join(", ")
				: raw;
		entries.push({ fieldId, label, value: value || raw || "Required", attention: !raw });
	}
	if (titleInputValue.trim())
		entries.push({
			fieldId: titleField.id,
			label: titleField.label,
			value: titleInputValue.trim(),
		});
	if (selectedSkillIds.length)
		entries.push({
			fieldId: "skills",
			label: "Skills",
			value: selectedSkillIds
				.map((id) => launcherSkills.find((skill) => skill.id === id)?.label ?? id)
				.join(", "),
		});
	if (hasModelConfigFields())
		entries.push({ fieldId: "model-config", label: "Models", value: modelSummary });
	entries.push({ fieldId: timingFieldId, label: "When to run", value: timing });
	return entries;
});

function editField(fieldId: string) {
	if (fieldId === "model-config" && !advancedModelConfigOpen) openModelConfigEditor();
	revealedFields = { ...revealedFields, [fieldId]: true };
	focusLauncherField(fieldId);
}

function touchField(fieldId: string, delay = 0) {
	touchedFields = { ...touchedFields, [fieldId]: true };
	validationDelay = delay;
}

function blurField(fieldId: string) {
	touchField(fieldId);
	flushDeferredDependentRefresh();
	if (validationCheck.key !== validationKey) validationRevision += 1;
	else revealedFields = { ...revealedFields, [fieldId]: true };
}

function retryValidation() {
	validationDelay = 0;
	validationCheck.key = null;
	validationRevision += 1;
}

$effect(() => {
	// Settle dependent choices before enabling the launch and correction buttons.
	// Starting an options request on blur would remove the button between press and click.
	if (deferredDependentRefreshValues) {
		const timer = setTimeout(() => {
			validationDelay = 0;
			flushDeferredDependentRefresh();
		}, validationDelay);
		return () => clearTimeout(timer);
	}
	const key = validationKey;
	const request = validationRequest;
	const launcherId = launcher.id;
	validationRevision;
	if (defaultsRequest.loading || defaultsRequest.error || optionsRequest.loading) return;
	return validationCheck.schedule(
		key,
		async (isCurrent, signal) => {
			const errors = await validateLauncher(launcherId, request, signal);
			if (isCurrent() && key === validationKey) applyValidationErrors(errors);
		},
		validationDelay,
	);
});

const cronExamples = [
	{ expression: "0 9 * * 1-5", label: "Weekdays at 09:00 UTC" },
	{ expression: "0 13 * * *", label: "Daily at 13:00 UTC" },
	{ expression: "0 */4 * * *", label: "Every 4 hours" },
	{ expression: "30 8 * * 1", label: "Mondays at 08:30 UTC" },
] as const;
const MAX_PROCESS_TITLE_LENGTH = 80;
const scheduleModes = [
	{ mode: "now", label: "Start now" },
	{ mode: "once", label: "Start later" },
	{ mode: "cron", label: "Run on cron" },
] as const;

function buildFieldDomId(fieldId: string): string {
	return `${launcher.launchConfigSchema.id}-${fieldId}`;
}

function fieldDescriptionDomId(fieldId: string): string {
	return `${buildFieldDomId(fieldId)}-description`;
}

function fieldOptionDescriptionDomId(fieldId: string): string {
	return `${buildFieldDomId(fieldId)}-option-description`;
}

function fieldErrorsDomId(fieldId: string): string {
	return `${buildFieldDomId(fieldId)}-errors`;
}

function focusLauncherField(fieldId: string) {
	queueMicrotask(() => {
		const field = document.getElementById(buildFieldDomId(fieldId));
		if (!(field instanceof HTMLElement)) {
			return;
		}
		field.focus();
		if (typeof field.scrollIntoView === "function") {
			field.scrollIntoView({ behavior: "smooth", block: "center" });
		}
	});
}

function hasSelectableFields(): boolean {
	return launcher.launchConfigSchema.fields.some((field) => field.kind === "select");
}

function hasModelConfigFields(): boolean {
	return (launcher.modelConfigSchema?.llmTurns.length ?? 0) > 0;
}

function clearDeferredDependentRefresh() {
	deferredDependentRefreshValues = null;
}

function flushDeferredDependentRefresh() {
	if (!deferredDependentRefreshValues) return;
	const pendingValues = deferredDependentRefreshValues;
	clearDeferredDependentRefresh();
	refreshDependentLauncherState(pendingValues);
}

function getFieldDependentRefreshMode(field: LauncherFieldDefinition): "immediate" | "deferred" {
	return field.kind === "textarea" ? "deferred" : "immediate";
}

function createDefaultModelProfileId(modelConfig: LauncherModelConfigDefaults): string {
	return typeof modelConfig.defaultModelProfileId === "string"
		? modelConfig.defaultModelProfileId
		: "";
}

function createTurnModelProfileIds(
	modelConfig: LauncherModelConfigDefaults,
): Record<string, string> {
	const nextValues: Record<string, string> = {};
	for (const turn of launcher.modelConfigSchema?.llmTurns ?? []) {
		const configuredValue = modelConfig.turnConfigs?.[turn.turnId]?.modelProfileId;
		nextValues[turn.turnId] = typeof configuredValue === "string" ? configuredValue : "";
	}
	return nextValues;
}

function loadRecentFieldValuesFromStorage(): Record<string, readonly string[]> {
	const storage = getBrowserStorage();
	if (!storage) {
		return {};
	}
	const nextValues: Record<string, readonly string[]> = {};
	for (const field of recentValueFields) {
		nextValues[field.id] = readLauncherRecentValues(storage, launcher.id, field.id);
	}
	return nextValues;
}

function mergeRecentFieldValues(
	...sources: readonly Record<string, readonly string[]>[]
): Record<string, readonly string[]> {
	const nextValues: Record<string, readonly string[]> = {};
	for (const field of recentValueFields) {
		nextValues[field.id] = normalizeLauncherRecentValues(
			sources.flatMap((source) => source[field.id] ?? []),
		);
	}
	return nextValues;
}

async function loadRecentFieldValues(): Promise<Record<string, readonly string[]>> {
	const localValues = loadRecentFieldValuesFromStorage();
	try {
		return mergeRecentFieldValues(await fetchLauncherRecentValues(launcher.id), localValues);
	} catch {
		return localValues;
	}
}

function rememberSuccessfulLauncherFieldValues(launcherInput: Record<string, unknown>) {
	const storage = getBrowserStorage();
	if (!storage) {
		return;
	}
	const nextValues = { ...recentFieldValuesById };
	for (const field of recentValueFields) {
		nextValues[field.id] = writeLauncherRecentValue(
			storage,
			launcher.id,
			field.id,
			typeof launcherInput[field.id] === "string" ? (launcherInput[field.id] as string) : "",
		);
	}
	recentFieldValuesById = nextValues;
}

function coerceFieldInputValue(
	field: LauncherFieldDefinition,
	value: unknown,
): LauncherFieldInputValue {
	switch (field.kind) {
		case "boolean":
			return value === true;
		case "number":
			if (typeof value === "number" && Number.isFinite(value)) {
				return String(value);
			}
			return typeof value === "string" ? value : "";
		default:
			if (typeof value === "string") {
				return value;
			}
			return value == null ? "" : String(value);
	}
}

function createFieldInputValues(
	defaults: Record<string, unknown>,
): Record<string, LauncherFieldInputValue> {
	const nextValues: Record<string, LauncherFieldInputValue> = {};
	for (const field of launcher.launchConfigSchema.fields) {
		nextValues[field.id] = coerceFieldInputValue(field, defaults[field.id]);
	}
	return nextValues;
}

function buildLaunchInputFromValues(
	values: Record<string, LauncherFieldInputValue>,
): Record<string, unknown> {
	const nextInput: Record<string, unknown> = {};
	for (const field of launcher.launchConfigSchema.fields) {
		const value = values[field.id];
		switch (field.kind) {
			case "boolean":
				nextInput[field.id] = value === true;
				break;
			case "number": {
				const rawValue = typeof value === "string" ? value : "";
				if (rawValue === "") {
					continue;
				}
				const normalizedValue = Number(rawValue);
				nextInput[field.id] = Number.isFinite(normalizedValue) ? normalizedValue : rawValue;
				break;
			}
			default:
				nextInput[field.id] = typeof value === "string" ? value : "";
		}
	}
	return nextInput;
}

function buildLaunchInput(): Record<string, unknown> {
	return buildLaunchInputFromValues(fieldInputValues);
}

function buildSubmittedTitle(): string | null {
	return titleInputValue.trim() === "" ? null : titleInputValue;
}

function buildLaunchModelConfigFromValues(input: {
	defaultModelProfileId: string;
	turnModelProfileIds: Record<string, string>;
}): LauncherModelConfigDefaults {
	const turnConfigs = Object.fromEntries(
		Object.entries(input.turnModelProfileIds)
			.filter(([, value]) => value.trim() !== "")
			.map(([turnId, modelProfileId]) => [turnId, { modelProfileId }]),
	);
	return {
		...(input.defaultModelProfileId.trim() !== ""
			? { defaultModelProfileId: input.defaultModelProfileId.trim() }
			: {}),
		...(Object.keys(turnConfigs).length > 0 ? { turnConfigs } : {}),
	};
}

function buildLaunchModelConfig(): LauncherModelConfigDefaults {
	return buildLaunchModelConfigFromValues({
		defaultModelProfileId,
		turnModelProfileIds: activeOverrides,
	});
}

function shouldAutoOpenAdvancedModelConfig(modelConfig: LauncherModelConfigDefaults): boolean {
	return (
		getLauncherModelCustomizationState({
			defaultModelProfileId: createDefaultModelProfileId(modelConfig),
			turnModelProfileIds: createTurnModelProfileIds(modelConfig),
		}).turnOverrideCount > 0
	);
}

function clearSubmissionState() {
	submitError = null;
	submitSuccess = null;
}

function getTurnModelPreview(turnId: string): LauncherTurnModelConfigPreview["effective"] | null {
	return modelConfigPreview?.turns.find((turn) => turn.turnId === turnId)?.effective ?? null;
}

function getTurnModelDisplayLine(turnId: string, description: string) {
	return describeTurnModelDisplayLine({
		turnId,
		description,
		effective: getTurnModelPreview(turnId),
		defaultLine: defaultModelDisplayLine,
	});
}

function getRememberedRecentValues(field: LauncherFieldDefinition): readonly string[] {
	if (field.kind !== "text" || field.rememberRecentValues !== true) {
		return [];
	}
	return recentFieldValuesById[field.id] ?? [];
}

async function loadModelConfigPreview(
	values: Record<string, LauncherFieldInputValue>,
	previewModelConfig: LauncherModelConfigDefaults,
) {
	if (!hasModelConfigFields()) {
		modelConfigPreview = null;
		recommendedDefaultModelPreview = null;
		modelPreviewRequest.loading = false;
		modelPreviewRequest.error = null;
		return;
	}

	return modelPreviewRequest.run(async (isCurrent) => {
		const nextPreview = await fetchLauncherModelConfigPreview(
			launcher.id,
			buildLaunchInputFromValues(values),
			previewModelConfig,
		);
		if (!isCurrent()) return;
		modelConfigPreview = nextPreview;
		if ((previewModelConfig.defaultModelProfileId ?? "").trim() === "") {
			recommendedDefaultModelPreview = nextPreview.defaultModel;
		}
	}, modelConfigPreview === null);
}

async function loadOptions(values: Record<string, LauncherFieldInputValue>) {
	if (!hasSelectableFields()) {
		fieldOptionsById = {};
		optionsRequest.error = null;
		return;
	}

	return optionsRequest.run(async (isCurrent) => {
		const options = await fetchLauncherOptions(launcher.id, buildLaunchInputFromValues(values));
		if (!isCurrent()) return;
		fieldOptionsById = options;
		for (const [id, choices] of Object.entries(options)) {
			const known = new Map(
				(knownFieldOptionsById[id] ?? []).map((option) => [option.value, option]),
			);
			for (const option of choices) known.set(option.value, option);
			knownFieldOptionsById[id] = [...known.values()];
		}
		const reconciled = reconcileLauncherSelections(
			launcher.launchConfigSchema.fields,
			fieldInputValues,
			options,
			launcherSelections,
		);
		const changed = JSON.stringify(reconciled.values) !== JSON.stringify(fieldInputValues);
		fieldInputValues = reconciled.values;
		launcherSelections = reconciled.selections;
		if (changed) void loadModelConfigPreview(fieldInputValues, buildLaunchModelConfig());
	});
}

function refreshDependentLauncherState(values: Record<string, LauncherFieldInputValue>) {
	void loadOptions(values);
	void loadModelConfigPreview(values, buildLaunchModelConfig());
}

function scheduleDependentLauncherRefresh(
	values: Record<string, LauncherFieldInputValue>,
	mode: "immediate" | "deferred",
) {
	if (mode === "immediate") {
		clearDeferredDependentRefresh();
		refreshDependentLauncherState(values);
		return;
	}
	deferredDependentRefreshValues = values;
}

async function loadDefaults() {
	initialDraftKey = null;
	hasDraft = false;
	clearDeferredDependentRefresh();
	optionsRequest.loading = false;
	validationCheck.key = null;
	validationCheck.error = null;
	validationDelay = 0;
	touchedFields = {};
	revealedFields = {};
	revealAllErrors = false;
	formErrors = [];
	fieldErrors = {};
	defaultsWarnings = [];
	optionsRequest.error = null;
	modelPreviewRequest.error = null;
	clearSubmissionState();
	titleInputValue = "";
	selectedSkillIds = [];
	fieldInputValues = createFieldInputValues({});
	fieldOptionsById = {};
	knownFieldOptionsById = {};
	launcherSelections = {};
	recentFieldValuesById = loadRecentFieldValuesFromStorage();
	modelConfigPreview = null;
	modelPreviewRequest.loading = false;
	defaultModelProfileId = "";
	turnModelProfileIds = createTurnModelProfileIds({});
	advancedModelConfigOpen = false;
	turnModelProfileIdsBeforeEditing = null;
	scheduleMode = "now";
	scheduledAt = localScheduleDateTime();
	cronExpression = "";

	return defaultsRequest.run(async (isCurrent) => {
		const { defaults, title, modelConfig, warnings } = await fetchLauncherDefaults(launcher.id);
		if (!isCurrent()) return;
		const relaunchDraft = initialRelaunchDraft;
		const saved = drafts?.get(launcher.id);
		const draftValues = saved?.fields ?? relaunchDraft?.launcherInput ?? initialValues;
		const mergedDefaults = draftValues ? { ...defaults, ...draftValues } : defaults;
		const draftTitle = relaunchDraft ? relaunchDraft.title : initialTitle;
		const mergedTitle =
			saved?.title ?? (draftTitle !== undefined ? (draftTitle ?? "") : (title ?? ""));
		const mergedModelConfig = saved
			? buildLaunchModelConfigFromValues(saved)
			: (relaunchDraft?.modelConfig ?? initialModelConfig ?? modelConfig);
		defaultsWarnings = warnings ?? [];
		const nextValues = createFieldInputValues(mergedDefaults);
		launcherSelections = initializeLauncherSelections(
			launcher.launchConfigSchema.fields,
			draftValues ?? defaults,
		);
		titleInputValue = mergedTitle;
		selectedSkillIds = [...(saved?.skillIds ?? relaunchDraft?.skillIds ?? initialSkillIds ?? [])];
		fieldInputValues = nextValues;
		recentFieldValuesById = await loadRecentFieldValues();
		if (!isCurrent()) return;
		defaultModelProfileId = createDefaultModelProfileId(mergedModelConfig);
		turnModelProfileIds = createTurnModelProfileIds(mergedModelConfig);
		advancedModelConfigOpen = !saved && shouldAutoOpenAdvancedModelConfig(mergedModelConfig);
		turnModelProfileIdsBeforeEditing = advancedModelConfigOpen
			? createTurnModelProfileIds(mergedModelConfig)
			: null;
		scheduleMode = initialSchedule?.mode ?? "now";
		if (initialSchedule?.mode === "once" && initialSchedule.runAt) {
			scheduledAt = localScheduleDateTime(initialSchedule.runAt);
		}
		if (initialSchedule?.mode === "cron") cronExpression = initialSchedule.cronExpression ?? "";
		if (saved) {
			scheduleMode = saved.scheduleMode;
			scheduledAt = { ...saved.scheduledAt };
			cronExpression = saved.cronExpression;
		}
		void loadModelConfigPreview(nextValues, buildLaunchModelConfig());
		await loadOptions(nextValues);
		if (isCurrent() && drafts) initialDraftKey = saved ? "" : JSON.stringify(draft);
	});
}

$effect(() => {
	launcher;
	initialRelaunchDraft;
	initialTitle;
	initialValues;
	initialSkillIds;
	initialModelConfig;
	initialSchedule;
	editingFutureLaunch?.id;
	void loadDefaults();
	return () => {
		clearDeferredDependentRefresh();
		defaultsRequest.invalidate();
		optionsRequest.invalidate();
		modelPreviewRequest.invalidate();
	};
});

function getStringValue(fieldId: string): string {
	const value = fieldInputValues[fieldId];
	return typeof value === "string" ? value : "";
}

function getBooleanValue(fieldId: string): boolean {
	return fieldInputValues[fieldId] === true;
}

function getFieldErrors(fieldId: string): string[] {
	return revealAllErrors || revealedFields[fieldId] ? (fieldErrors[fieldId] ?? []) : [];
}

function getFieldOptions(field: LauncherFieldDefinition): readonly LauncherFieldOptionDefinition[] {
	const baseOptions = fieldOptionsById[field.id] ?? field.options ?? [];
	const currentValue = getStringValue(field.id).trim();
	if (field.kind === "select" && field.multiple)
		return [
			...currentValue
				.split("\n")
				.filter((value) => value && !baseOptions.some((option) => option.value === value))
				.map((value) => ({
					value,
					label: `${knownFieldOptionsById[field.id]?.find((option) => option.value === value)?.label ?? value} (unavailable)`,
				})),
			...baseOptions,
		];
	if (
		field.kind !== "select" ||
		currentValue === "" ||
		baseOptions.some((option) => option.value === currentValue)
	) {
		return baseOptions;
	}
	return [{ value: currentValue, label: currentValue }, ...baseOptions];
}

function getSelectionDetails(field: LauncherFieldDefinition): Record<string, string> | undefined {
	if (!field.presetsFrom) return undefined;
	const selectedPresets = selectionValues(fieldInputValues[field.presetsFrom]);
	const sourceField = launcher.launchConfigSchema.fields.find(
		(source) => source.id === field.presetsFrom,
	);
	const presets = (knownFieldOptionsById[field.presetsFrom] ?? sourceField?.options ?? []).filter(
		(option) => selectedPresets.includes(option.value),
	);
	const selected = selectionValues(fieldInputValues[field.id]);
	return Object.fromEntries(
		getFieldOptions(field).map((option) => {
			const names = presets
				.filter((preset) => preset.selectionValues?.includes(option.value))
				.map((preset) => preset.label);
			return [
				option.value,
				names.join(", ") ||
					(selected.includes(option.value) ? "Added individually" : "Outside selected groups"),
			];
		}),
	);
}

function getSelectedFieldOption(
	field: LauncherFieldDefinition,
): LauncherFieldOptionDefinition | null {
	if (field.kind !== "select") {
		return null;
	}
	const currentValue = getStringValue(field.id).trim();
	if (currentValue === "") {
		return null;
	}
	return getFieldOptions(field).find((option) => option.value === currentValue) ?? null;
}

function setFieldValue(
	field: LauncherFieldDefinition,
	value: LauncherFieldInputValue,
	options: { dependentRefresh?: "immediate" | "deferred" } = {},
) {
	const changed = changeLauncherSelection(
		launcher.launchConfigSchema.fields,
		fieldInputValues,
		fieldOptionsById,
		launcherSelections,
		field.id,
		value,
	);
	const nextValues = changed.values;
	launcherSelections = changed.selections;
	for (const id of changed.resetFields) {
		delete fieldOptionsById[id];
		delete knownFieldOptionsById[id];
		touchField(id);
	}
	fieldInputValues = nextValues;
	touchField(
		field.id,
		field.kind === "text" || field.kind === "textarea" || field.kind === "number" ? 300 : 0,
	);
	submitError = null;
	scheduleDependentLauncherRefresh(
		nextValues,
		options.dependentRefresh ?? getFieldDependentRefreshMode(field),
	);
}

function refreshEditedModelConfig() {
	touchField("model-config");
	submitError = null;
	clearDeferredDependentRefresh();
	void loadModelConfigPreview(fieldInputValues, buildLaunchModelConfig());
}

function setDefaultModelProfileValue(value: string) {
	defaultModelProfileId = value;
	refreshEditedModelConfig();
}

function setTurnModelProfileValue(turnId: string, value: string) {
	turnModelProfileIds = { ...turnModelProfileIds, [turnId]: value };
	refreshEditedModelConfig();
}

function openModelConfigEditor() {
	turnModelProfileIdsBeforeEditing = { ...turnModelProfileIds };
	advancedModelConfigOpen = true;
}

function closeModelConfigEditor() {
	turnModelProfileIdsBeforeEditing = null;
	advancedModelConfigOpen = false;
}

function cancelModelConfigEditing() {
	turnModelProfileIds = turnModelProfileIdsBeforeEditing ?? { ...turnModelProfileIds };
	closeModelConfigEditor();
	refreshEditedModelConfig();
}

function resetModelConfigToRecommended() {
	turnModelProfileIds = createTurnModelProfileIds({});
	refreshEditedModelConfig();
}

function setScheduleMode(value: ScheduleConfigInput["mode"]) {
	scheduleMode = value;
	touchField(value === "cron" ? "schedule-cron" : "schedule-date");
	if (value === "once") scheduledAt = prefillScheduleDateTime(scheduledAt);
	clearSubmissionState();
}

function buildScheduleConfig(): ScheduleConfigInput {
	if (scheduleMode === "once") return { mode: "once", runAt: scheduledRunAtIso };
	if (scheduleMode === "cron") return { mode: "cron", cronExpression };
	return { mode: "now" };
}

function setCronExpression(expression: string, delay = 0) {
	touchField("schedule-cron", delay);
	cronExpression = expression;
	clearSubmissionState();
}

$effect(() => {
	const expression = scheduleMode === "cron" ? cronExpression.trim() : "";
	cronPreviewAt = null;
	if (!expression) {
		cronPreview.loading = false;
		cronPreview.error = null;
		return;
	}
	return cronPreview.schedule(expression, async (isCurrent) => {
		const nextRunAt = await previewCronExpression(expression);
		if (isCurrent()) cronPreviewAt = nextRunAt;
	});
});

function applyValidationErrors(errors: readonly LauncherValidationError[], focus = false) {
	// Reveal newly edited fields only when their current values have been checked.
	// Otherwise an empty field's initial error can flash while the user starts typing.
	revealedFields = { ...revealedFields, ...touchedFields };
	const normalized = normalizeLauncherValidationErrors(
		validationFields,
		errors.map((error) => ({
			...error,
			fieldId:
				error.fieldId ??
				(error.code === "invalid_schedule"
					? scheduleMode === "cron"
						? "schedule-cron"
						: "schedule-date"
					: error.code === "invalid_model_config"
						? "model-config"
						: error.code === "invalid_skill_selection"
							? "skills"
							: undefined),
		})),
	);
	fieldErrors = normalized.fieldErrors;
	formErrors = normalized.formErrors;

	if (!focus) return;
	revealAllErrors = true;
	const firstInvalidFieldId = getFirstLauncherFieldIdWithErrors(
		validationFields,
		normalized.fieldErrors,
	);
	if (firstInvalidFieldId) {
		focusLauncherField(firstInvalidFieldId);
	}
}

function getFieldDescribedBy(field: LauncherFieldDefinition): string | undefined {
	const ids: string[] = [];
	if (field.description) {
		ids.push(fieldDescriptionDomId(field.id));
	}
	if (field.kind === "select" && getSelectedFieldOption(field)?.description) {
		ids.push(fieldOptionDescriptionDomId(field.id));
	}
	if (getFieldErrors(field.id).length > 0) {
		ids.push(fieldErrorsDomId(field.id));
	}
	return ids.length > 0 ? ids.join(" ") : undefined;
}

function submitButtonLabel(): string {
	if (submitBusy) {
		return editingFutureLaunch
			? scheduleMode === "now"
				? "Running now…"
				: "Saving schedule…"
			: scheduleMode === "now"
				? "Starting process…"
				: "Saving schedule…";
	}
	if (editingFutureLaunch) {
		return scheduleMode === "now" ? "Run now" : "Save schedule";
	}
	if (scheduleMode === "now") {
		return launcher.launchConfigSchema.submitLabel ?? "Start process";
	}
	return scheduleMode === "cron" ? "Save cron schedule" : "Schedule process";
}

async function handleSubmit(event: SubmitEvent) {
	event.preventDefault();
	if (submitDisabled) {
		if (!validationPending) {
			revealAllErrors = true;
			const first = getFirstLauncherFieldIdWithErrors(validationFields, fieldErrors);
			if (first) focusLauncherField(first);
		}
		return;
	}
	clearDeferredDependentRefresh();
	clearSubmissionState();
	submitBusy = true;

	try {
		const { title, launcherInput, modelConfig, schedule, skillIds } = validationRequest;
		const submit = editingFutureLaunch ? updateScheduledLaunch : launchLauncher;
		const result = await submit(
			editingFutureLaunch?.id ?? launcher.id,
			title,
			launcherInput,
			modelConfig,
			schedule,
			skillIds,
		);
		switch (result.kind) {
			case "launch_started":
				clearDraft();
				activeLaunchRunId = result.launchRunId;
				return;
			case "success":
				clearDraft();
				rememberSuccessfulLauncherFieldValues(launcherInput);
				onLaunched(result.process.id);
				return;
			case "scheduled":
				clearDraft();
				rememberSuccessfulLauncherFieldValues(launcherInput);
				if (onScheduled) {
					onScheduled(result.futureExecution);
					return;
				}
				submitSuccess =
					result.futureExecution.scheduleKind === "cron"
						? `Saved cron schedule. Next run: ${formatLocalDateTime24Hour(result.futureExecution.nextRunAt)}.`
						: `Scheduled for ${formatLocalDateTime24Hour(result.futureExecution.nextRunAt)}.`;
				return;
			case "validation_error":
				applyValidationErrors(result.errors, true);
				return;
			case "failure":
				submitError = result.error;
				return;
		}
	} catch (error) {
		submitError = error instanceof Error ? error.message : "We couldn't start this process";
	} finally {
		submitBusy = false;
	}
}
</script>

{#snippet validationMessages(fieldId: string)}
	{#if getFieldErrors(fieldId).length > 0}
		<ul class="inline-validation-errors" id={fieldErrorsDomId(fieldId)} aria-live="polite">
			{#each getFieldErrors(fieldId) as message (message)}<li>{message}</li>{/each}
		</ul>
	{/if}
{/snippet}

<div class="launcher-form" data-launcher-id={launcher.id} aria-busy={submitBusy || defaultsRequest.loading}>
	{#if launcher.readiness}
		{#if readinessError}
			<div role="status">
				<p>Configuration readiness could not be checked. Your input has been preserved.</p>
				<button type="button" onclick={() => { readinessRequest.key = null; readinessRevision += 1; }}>Retry configuration check</button>
			</div>
		{:else if readinessPending}
			{#if defaultsRequest.loading}
				<LauncherReadinessNotice readiness={launcher.readiness} />
			{:else}
				<p role="status">Checking launcher configuration…</p>
			{/if}
		{:else if readiness}
			<LauncherReadinessNotice {readiness} />
		{/if}
	{/if}
	{#if defaultsRequest.loading}
		<p class="state-msg">Loading the starter values for this process…</p>
	{:else if defaultsRequest.error}
		<div class="state-block error" role="status">
			<div class="state-copy">
				<p class="state-title">We couldn't prepare this form yet.</p>
				<p class="state-msg error">{defaultsRequest.error}</p>
			</div>
			<button
				type="button"
				class="secondary-button"
				data-pressable="true"
				onclick={() => void loadDefaults()}
			>
				Retry
			</button>
		</div>
	{:else}
		{#if optionsRequest.error}
			<p class="state-msg error refresh-error" role="status">
				We couldn't refresh the latest options, so we're showing the last set we loaded.
			</p>
		{/if}
		{#if modelPreviewRequest.error}
			<p class="state-msg error refresh-error" role="status">
				We couldn't refresh the current model preview, so we're showing the last preview we loaded.
			</p>
		{/if}
		{#if defaultsNotice}
			<div
				class="state-block warning"
				data-section="launcher-defaults-notice"
				data-tone={defaultsNotice.tone}
				data-field-count={defaultsNotice.fieldIds.length}
				role="status"
			>
				<div class="state-copy">
					<p class="state-title">{defaultsNotice.title}</p>
					<p class="state-msg">{defaultsNotice.message}</p>
					{#if defaultsNotice.details.length > 0}
						<ul class="warning-list">
							{#each defaultsNotice.details as detail (detail)}
								<li class="state-msg warning">{detail}</li>
							{/each}
						</ul>
					{/if}
				</div>
			</div>
		{/if}

		{#if submitError || formErrors.length > 0 || (revealAllErrors && fieldErrorCount > 0)}
			<div
				class="form-error-banner"
				data-section="launcher-form-error-banner"
				data-field-error-count={fieldErrorCount}
				data-form-error-count={formErrors.length}
				role="alert"
			>
				<p class="form-error-title">
					{fieldErrorCount > 0 ? "Check the highlighted fields." : "We couldn't continue yet."}
				</p>
				{#if fieldErrorCount > 0}
					<p>Review the highlighted details before continuing.</p>
				{/if}
				{#if submitError}
					<p>{submitError}</p>
				{/if}
				{#if formErrors.length > 0}
					<ul>
						{#each formErrors as message (message)}
							<li>{message}</li>
						{/each}
					</ul>
				{/if}
			</div>
		{/if}

		{#if submitSuccess}
			<div class="state-block success" role="status">
				<div class="state-copy">
					<p class="state-title">Saved</p>
					<p class="state-msg">{submitSuccess}</p>
				</div>
			</div>
		{/if}

		<form class="launcher-fields" novalidate onsubmit={handleSubmit}>
			<div class="launcher-editor">
				{#if drafts}
					<div class="draft-controls">
						<span>{hasDraft ? "Draft saved in this tab" : "Edits stay in this tab until you reload or sign out."}</span>
						{#if hasDraft}
							<button type="button" class="field-link" disabled={submitBusy} onclick={discardDraft}>Discard draft</button>
						{/if}
					</div>
				{/if}
				{#each fields as field (field.id)}
					<FormFieldRenderer
						{field}
						id={buildFieldDomId(field.id)}
						value={field.kind === "boolean" ? getBooleanValue(field.id) === (field.checkbox?.checkedValue ?? true) : getStringValue(field.id)}
						errors={getFieldErrors(field.id)}
						descriptionId={fieldDescriptionDomId(field.id)}
						errorId={fieldErrorsDomId(field.id)}
						describedBy={getFieldDescribedBy(field)}
						marker="launcher"
						textareaRows={4}
						options={getFieldOptions(field)}
						optionDetails={getSelectionDetails(field)}
						selectedOptionDescription={getSelectedFieldOption(field)?.description ?? null}
						selectedOptionDescriptionId={fieldOptionDescriptionDomId(field.id)}
						recentValues={getRememberedRecentValues(field)}
						layout="split"
						onValueChange={(changedField, value) => setFieldValue(changedField,
							field.checkbox?.checkedValue === false ? !value : value)}
						onTextBlur={() => blurField(field.id)}
						onRecentValue={(changedField, value) =>
							setFieldValue(changedField, value, { dependentRefresh: "immediate" })}
					/>
				{/each}

				<div class="field-group title-field">
					<FormFieldRenderer
						field={titleField}
						id={buildFieldDomId(titleField.id)}
						value={titleInputValue}
						maxLength={MAX_PROCESS_TITLE_LENGTH}
						errors={getFieldErrors(titleField.id)}
						descriptionId={fieldDescriptionDomId(titleField.id)}
						errorId={fieldErrorsDomId(titleField.id)}
						describedBy={getFieldDescribedBy(titleField)}
						layout="split"
						onTextBlur={() => blurField(titleField.id)}
						onValueChange={(_, value) => {
							titleInputValue = String(value);
							touchField(titleField.id, 300);
							clearSubmissionState();
						}}
					/>
				</div>
				{#if launcherSkills.length > 0}
					<SkillSelector skills={launcherSkills} bind:selectedIds={selectedSkillIds}
						id={buildFieldDomId("skills")}
						invalid={getFieldErrors("skills").length > 0}
						describedBy={getFieldErrors("skills").length ? fieldErrorsDomId("skills") : undefined}
						onSelectionChange={() => touchField("skills")} />
					{@render validationMessages("skills")}
				{/if}

				{#if hasModelConfigFields()}
					<section class="field-group model-config-group" data-section="launcher-model-config"
						id={buildFieldDomId("model-config")} tabindex="-1" role="group" aria-label="Model setup"
						data-invalid={getFieldErrors("model-config").length > 0}
						aria-describedby={getFieldErrors("model-config").length ? fieldErrorsDomId("model-config") : undefined}>
						{@render validationMessages("model-config")}
						{#each modelConfigPreview?.settingsExplanations ?? [] as explanation}<p>{explanation}</p>{/each}
						{#each activePreview?.turns ?? [] as turn}
							{#if turn.effective.error}<p role="alert">{turn.description}: {turn.effective.error}</p>{/if}
						{/each}
						<div class="model-config-intro">
							<div class="model-heading">
								<p class="field-label">Model setup</p>
								<a href={`/settings?scope=${encodeURIComponent(modelConfigPreview?.settingsSubjectId ?? "instance")}`}
									onclick={(event) => followLink(event, event.currentTarget.pathname + event.currentTarget.search)}
								>Repository and instance defaults</a>
							</div>
							<p class="field-description">
								{#if activePreview?.turns.some((turn) => turn.effective.error)}
									Resolve the model issues above before launching. Your choices are retained.
								{:else}
									Steps use the default model unless a step has its own setting.
								{/if}
							</p>
						</div>

						<div
							class="field-group model-config-default-group"
							data-section="launcher-model-config-default"
							data-effective-source={modelConfigPreview?.defaultModel.source ?? "none"}
							data-effective-profile-id={defaultModelDisplayLine.profile?.id ?? ""}
							data-model-state={defaultModelDisplayLine.state}
						>
							<div class="model-config-default-row">
								<label class="field-label model-step-title" for={`${launcher.launchConfigSchema.id}-default-model-profile`}>
									Default model
								</label>
								<div class="model-config-choice">
								<select
									id={`${launcher.launchConfigSchema.id}-default-model-profile`}
									class="model-config-default-select"
									aria-invalid={getFieldErrors("model-config").length > 0}
									aria-describedby={getFieldErrors("model-config").length ? fieldErrorsDomId("model-config") : undefined}
									value={defaultModelProfileId}
									onchange={(event) =>
										setDefaultModelProfileValue((event.currentTarget as HTMLSelectElement).value)}
								>
									<option value="">{defaultModelBlankOptionLabel}</option>
									<ModelProfileOptions profiles={defaultModelSelectableProfiles} selectedId={defaultModelProfileId} />
								</select>
								<ModelPolicyDetails profiles={defaultModelSelectableProfiles} excluded={launcher.modelConfigSchema?.excludedProfiles?.[""]} selectedId={defaultModelProfileId} />
								</div>
							</div>
							{#if modelPreviewRequest.loading && modelConfigPreview === null}
								<p class="field-description model-config-status-note">Refreshing the current recommendation…</p>
							{/if}
						</div>

						<div class="model-config-status-row">
							<div
								class="model-config-status"
								data-section="launcher-model-config-summary"
								data-summary-mode={modelSummaryView.mode}
								data-customization-mode={modelCustomizationState.mode}
								data-customization-count={modelCustomizationState.totalCustomizedChoices}
								data-preview-loading={modelPreviewRequest.loading}
								data-editing={advancedModelConfigOpen ? "true" : "false"}
								data-override-count={modelCustomizationState.turnOverrideCount}
								role="status"
								aria-live="polite"
							>
								<div class="model-config-summary-header">
									<p class="field-label model-config-summary-title" data-section="launcher-model-config-summary-copy">
										Models per step
									</p>
									<div class="model-config-actions-row">
										<button
											type="button"
											class="model-config-link-button"
											data-action="toggle-model-config-editor"
											aria-controls={buildFieldDomId("step-models")}
											aria-expanded={advancedModelConfigOpen}
											onclick={() => {
												if (advancedModelConfigOpen) {
													closeModelConfigEditor();
													return;
												}
												openModelConfigEditor();
											}}
										>
											{advancedModelConfigOpen ? "Done" : "Edit step models"}
										</button>
										{#if advancedModelConfigOpen}
											<button
												type="button"
												class="model-config-link-button"
												data-action="cancel-model-config-editor"
												onclick={cancelModelConfigEditing}
											>
												Cancel
											</button>
										{/if}
										{#if !advancedModelConfigOpen && modelCustomizationState.turnOverrideCount > 0}
											<button
												type="button"
												class="model-config-link-button model-config-reset-link"
												data-action="reset-model-config"
												onclick={resetModelConfigToRecommended}
											>
												Reset overrides
											</button>
										{/if}
									</div>
								</div>
								{#if !advancedModelConfigOpen}
									<p class="field-description model-summary">{modelSummary}</p>
								{/if}
									<div
										id={buildFieldDomId("step-models")}
										hidden={!advancedModelConfigOpen}
										class="model-config-turn-list-shell"
										data-section="launcher-model-config-turn-list"
										data-open={advancedModelConfigOpen ? "true" : "false"}
										data-customization-mode={modelCustomizationState.mode}
										data-override-count={modelCustomizationState.turnOverrideCount}
									>
										<ul
											class="model-config-summary-turn-list"
											data-section="launcher-model-config-summary-turn-list"
										>
											{#each modelSummaryView.turns as turn, index (turn.turnId)}
												{@const turnDisplayLine = getTurnModelDisplayLine(turn.turnId, turn.label)}
												<li
													class="model-config-summary-turn"
													role="listitem"
													data-turn-id={turn.turnId}
													data-turn-index={index + 1}
													data-model-state={turnDisplayLine.state}
													data-effective-source={turn.source}
													data-effective-profile-id={turn.profile?.id ?? ""}
													data-model-name={turn.modelName ?? ""}
													data-adjusted={turn.isAdjusted ? "true" : "false"}
													data-editing={advancedModelConfigOpen ? "true" : "false"}
												>
													<span class="model-config-summary-turn-label">{turn.label}</span>
													{#if advancedModelConfigOpen}
														<div class="model-config-choice">
														<select
															id={`${launcher.launchConfigSchema.id}-${turn.turnId}-model-profile`}
															class="model-config-summary-turn-select"
															aria-label={`${turn.label} model`}
									aria-invalid={getFieldErrors("model-config").length > 0}
									aria-describedby={getFieldErrors("model-config").length ? fieldErrorsDomId("model-config") : undefined}
															value={turnModelProfileIds[turn.turnId] ?? ""}
															onchange={(event) =>
																setTurnModelProfileValue(
																	turn.turnId,
																	(event.currentTarget as HTMLSelectElement).value,
																)}
														>
															<option value="">Use automatic selection</option>
													<ModelProfileOptions profiles={launcher.modelConfigSchema?.profilesByTurn?.[turn.turnId] ?? launcher.modelConfigSchema?.availableProfiles ?? []} selectedId={turnModelProfileIds[turn.turnId] ?? ""} />
														</select>
														<ModelPolicyDetails profiles={launcher.modelConfigSchema?.profilesByTurn?.[turn.turnId] ?? launcher.modelConfigSchema?.availableProfiles ?? []} excluded={launcher.modelConfigSchema?.excludedProfiles?.[turn.turnId]} selectedId={turnModelProfileIds[turn.turnId] ?? ""} />
														{#if getTurnModelPreview(turn.turnId)?.explanation}
															<p class="field-description">{getTurnModelPreview(turn.turnId)?.explanation}</p>
														{/if}
														</div>
													{:else}
														<span class="model-config-summary-turn-model">
															{turn.modelName ?? "No model available"}
														</span>
													{/if}
													<div class="model-config-summary-turn-side">
														{#if turn.isAdjusted}
															<span class="model-config-summary-turn-adjusted">Adjusted</span>
														{/if}
													</div>
												</li>
											{/each}
										</ul>
									</div>
							</div>
						</div>
					</section>
				{/if}

				<section class="field-group schedule-group" data-section="launcher-schedule-config">
					<div class="model-config-header">
						<div>
							<p class="field-label">When to run</p>
							<p class="field-description">
								Choose a local start time or set a repeating schedule in UTC.
							</p>
						</div>
					</div>

					<div class="schedule-mode-grid" role="radiogroup" aria-label="When to run">
						{#each scheduleModes as option (option.mode)}
							<label class="schedule-choice" data-selected={scheduleMode === option.mode}>
								<input
									type="radio"
									id={scheduleMode === option.mode ? buildFieldDomId(timingFieldId) : undefined}
									name={`${launcher.launchConfigSchema.id}-schedule-mode`}
									checked={scheduleMode === option.mode}
									onchange={() => setScheduleMode(option.mode)}
								/>
								<span>{option.label}</span>
							</label>
						{/each}
					</div>

					{#if scheduleMode === "once"}
						<div class="field-group nested-field-group schedule-date-time-group">
							<label class="field-label" for={`${launcher.launchConfigSchema.id}-schedule-date`}>
								Start at
							</label>
							<ScheduleDateTimePicker
								dateId={`${launcher.launchConfigSchema.id}-schedule-date`}
								hourId={`${launcher.launchConfigSchema.id}-schedule-hour`}
								minuteId={`${launcher.launchConfigSchema.id}-schedule-minute`}
								value={scheduledAt}
								dataSection="launcher-schedule-once-picker"
								invalid={getFieldErrors("schedule-date").length > 0}
								describedBy={getFieldErrors("schedule-date").length ? fieldErrorsDomId("schedule-date") : undefined}
								onChange={(value) => {
									scheduledAt = value;
									touchField("schedule-date");
									clearSubmissionState();
								}}
							/>
							{@render validationMessages("schedule-date")}
							{#if scheduledRunAtIso}
								<p class="field-description">
									Runs at {formatLocalDateTime24Hour(scheduledRunAtIso)} · {formatUtcDateTime24Hour(scheduledRunAtIso)}
								</p>
							{/if}
							<p class="field-description">The server stores this in UTC and catches it up after a restart.</p>
						</div>
					{:else if scheduleMode === "cron"}
						<div class="field-group nested-field-group">
							<label class="field-label" for={`${launcher.launchConfigSchema.id}-schedule-cron`}>
								Cron expression
							</label>
							<input
								id={`${launcher.launchConfigSchema.id}-schedule-cron`}
								aria-invalid={getFieldErrors("schedule-cron").length > 0}
								aria-describedby={getFieldErrors("schedule-cron").length ? fieldErrorsDomId("schedule-cron") : undefined}
								onblur={() => blurField("schedule-cron")}
								type="text"
								placeholder="0 9 * * 1-5"
								value={cronExpression}
								oninput={(event) => setCronExpression(event.currentTarget.value, 300)}
							/>
							{@render validationMessages("schedule-cron")}
							<p class="field-description">Cron uses 5 fields and runs in UTC.</p>
							<div class="cron-example-list" data-section="launcher-cron-examples">
								{#each cronExamples as example (example.expression)}
									<button
										type="button"
										class="cron-example-chip"
										data-cron-example={example.expression}
										onclick={() => setCronExpression(example.expression)}
									>
										<span class="cron-example-expression">{example.expression}</span>
										<span class="cron-example-label">{example.label}</span>
									</button>
								{/each}
							</div>
							{#if cronPreview.loading}
								<p class="field-description">Checking the next run…</p>
							{:else if cronPreviewAt}
								<p class="field-description">
									Next run: {formatLocalDateTime24Hour(cronPreviewAt)} · {formatUtcDateTime24Hour(cronPreviewAt)}
								</p>
							{:else if cronPreview.error && getFieldErrors("schedule-cron").length === 0}
								<p class="field-description schedule-error">{cronPreview.error}</p>
							{/if}
						</div>
					{/if}
				</section>

			</div>
			<div class="launch-review">
				{#if !activeLaunchRunId}
					<LaunchSummary items={summaryItems} onEdit={editField} />
				{/if}
				<div class="form-footer">
				{#if activeLaunchRunId}
					<div class="active-launch-checklist">
					<LaunchChecklist
						launchRunId={activeLaunchRunId}
						onInstanceAvailable={(instanceId) => {
							rememberSuccessfulLauncherFieldValues(buildLaunchInput());
							onLaunched(instanceId);
						}}
						onTryAgain={() => {
							initialDraftKey = "";
							activeLaunchRunId = null;
							submitBusy = false;
						}}
					/>
					</div>
				{:else}
				<div class="validation-status" id={`${launcher.launchConfigSchema.id}-validation-status`} role="status" aria-live="polite">
					{#if readinessPending}Checking launcher configuration…
					{:else if readinessError}Retry the configuration check above to continue.
					{:else if launcher.readiness && readiness?.status !== "ready"}Resolve the configuration issues above or change your selection.
					{:else if validationPending}Checking values…
					{:else if validationCheck.error}
						<span class="schedule-error">{validationCheck.error}</span>
						<button type="button" class="secondary-button" onclick={retryValidation}>Retry validation</button>
					{:else if invalidFields.length > 0}
						Check
						{#each invalidFields as field, index (field.id)}
							{#if index > 0} · {/if}<button type="button" class="field-link" onclick={() => editField(field.id)}>{field.label}</button>
						{/each}
					{:else if formErrors.length > 0}Resolve the validation errors above to continue.
					{/if}
				</div>
				<button
					class="submit-button"
					type="submit"
					disabled={submitDisabled}
					aria-describedby={`${launcher.launchConfigSchema.id}-validation-status`}
					data-pressable="true"
				>
					{submitButtonLabel()}
				</button>
				{/if}
			</div>
			</div>
		</form>
	{/if}
</div>

<style>
	.inline-validation-errors {
		margin: 0;
		padding: 0;
		list-style: none;
		color: var(--chronicle-danger);
		font-size: 0.875rem;
		line-height: 1.5;
	}

	.validation-status {
		color: var(--chronicle-text-muted);
		font-size: 0.875rem;
		line-height: 1.5;
		flex: 1;
		min-width: 0;
		overflow-wrap: anywhere;
	}

	.validation-status:empty { display: none; }

	.launcher-fields input[aria-invalid="true"],
	.launcher-fields select[aria-invalid="true"],
	.model-config-group[data-invalid="true"] {
		border-color: var(--chronicle-danger);
	}

	.launcher-form {
		container-type: inline-size;
		display: flex;
		flex-direction: column;
		gap: var(--space-lg);
		width: 100%;
	}

	.launcher-fields {
		display: flex;
		flex-direction: column;
		gap: 0;
	}

	.launcher-fields:has(.active-launch-checklist) > .launcher-editor {
		display: none;
	}

	.launcher-editor, .launch-review {
		min-width: 0;
		container-type: inline-size;
	}

	.draft-controls {
		display: flex;
		flex-wrap: wrap;
		justify-content: space-between;
		align-items: center;
		gap: 4px 12px;
		font-size: var(--type-body-sm);
		color: var(--chronicle-text-muted);
		min-height: 36px;
		margin-bottom: 12px;
	}

	.field-link {
		padding: 0;
		min-height: 32px;
		border: 0;
		color: var(--chronicle-accent);
		background: transparent;
		font: inherit;
		font-weight: 600;
		cursor: pointer;
	}
	.field-link:hover { text-decoration: underline; }
	.launcher-editor > :global(.form-field-group + .form-field-group) { margin-top: 16px; }
	.launch-review:not(:has(.active-launch-checklist)) {
		padding: 18px;
		margin-top: var(--space-sm);
		border: 1px solid var(--chronicle-border);
		border-radius: 14px;
		align-self: stretch;
	}
	@container (min-width: 935px) {
		.launcher-fields:not(:has(.active-launch-checklist)) {
			display: grid;
			grid-template-columns: minmax(0, 1fr) clamp(295px, 30%, 352px);
			column-gap: var(--space-xl);
		}
		.launch-review:not(:has(.active-launch-checklist)) {
			position: sticky;
			top: var(--space-md);
			align-self: start;
			margin: 0;
			max-height: calc(100dvh - 2 * var(--space-xl));
			overflow-y: auto;
		}
	}

	.field-group {
		display: flex;
		flex-direction: column;
		gap: var(--space-xs);
		padding: var(--space-lg) 0;
		border-top: 1px solid color-mix(in srgb, var(--chronicle-border) 84%, white 16%);
	}

	.model-config-group,
	.schedule-group {
		margin-top: var(--space-sm);
		padding: 16px 18px;
		border: 1px solid color-mix(in srgb, var(--chronicle-border) 86%, white 14%);
		border-radius: 14px;
		background: color-mix(in srgb, var(--chronicle-panel-muted) 42%, transparent 58%);
	}

	.model-config-group {
		gap: var(--space-xs);
	}
	.model-heading { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 12px; justify-content: space-between; }
	.model-heading a { color: var(--chronicle-accent); font-size: var(--type-body-sm); }

	.schedule-group {
		gap: var(--space-sm);
	}

	.model-config-intro,
	.model-config-turn-list-shell {
		display: grid;
		gap: 8px;
	}

	.model-config-status-row {
		display: grid;
		gap: 8px;
	}

	.model-config-status {
		display: grid;
		gap: 12px;
		max-width: 72ch;
	}

	.model-config-summary-header {
		display: flex;
		flex-wrap: wrap;
		align-items: baseline;
		justify-content: space-between;
		gap: 8px 16px;
	}

	.model-config-summary-title {
		margin: 0;
	}

	.model-config-turn-list-shell {
		display: grid;
		gap: 0;
	}

	.model-config-turn-list-shell[hidden] { display: none; }
	.model-summary { white-space: pre-line; overflow-wrap: anywhere; }

	.model-config-summary-turn-list {
		margin: 0;
		padding: 0;
		list-style: none;
		display: grid;
		gap: 0;
	}

	.model-config-summary-turn {
		display: grid;
		grid-template-columns: minmax(0, 1fr) minmax(0, 1.4fr) auto;
		align-items: center;
		gap: 12px 16px;
		min-height: 52px;
		padding: 8px 0;
		border-top: 1px solid color-mix(in srgb, var(--chronicle-border) 82%, white 18%);
		color: var(--chronicle-text);
		font-size: 0.9375rem;
		line-height: 1.45;
		background: transparent;
	}

	.model-config-summary-turn-label {
		min-width: 0;
		font-weight: 620;
	}

	.model-config-summary-turn-model {
		min-width: 0;
		color: var(--chronicle-text-muted);
	}

	.model-config-choice {
		display: grid;
		gap: var(--space-xs);
		min-width: 0;
	}

	.model-config-summary-turn-select {
		min-width: 0;
		max-width: 100%;
	}

	.model-config-summary-turn-side {
		display: flex;
		justify-content: flex-end;
		min-width: 72px;
	}

	.model-config-summary-turn-adjusted {
		color: var(--chronicle-link);
		font-size: 0.8125rem;
		font-weight: 620;
		line-height: 1.4;
	}

	.model-config-summary-turn[data-adjusted="true"] .model-config-summary-turn-label,
	.model-config-summary-turn[data-adjusted="true"] .model-config-summary-turn-model {
		color: color-mix(in srgb, var(--chronicle-accent) 74%, var(--chronicle-text) 26%);
	}

	.model-config-status-note {
		color: color-mix(in srgb, var(--chronicle-accent) 68%, var(--chronicle-text) 32%);
	}

	.model-config-actions-row {
		display: flex;
		flex-wrap: wrap;
		align-items: baseline;
		gap: 8px 14px;
	}

	.model-config-link-button {
		min-height: 36px;
		padding: 0;
		border: 0;
		background: transparent;
		color: var(--chronicle-link);
		font: inherit;
		font-size: 0.95rem;
		font-weight: 620;
		line-height: 1.4;
		cursor: pointer;
		text-decoration: none;
	}

	.model-config-link-button:hover {
		color: color-mix(in srgb, var(--chronicle-accent) 78%, var(--chronicle-text) 22%);
		text-decoration: underline;
		text-underline-offset: 0.18em;
	}

	.model-config-reset-link {
		color: color-mix(in srgb, var(--chronicle-link) 88%, var(--chronicle-text) 12%);
	}

	.model-config-default-group {
		display: grid;
		gap: 10px;
		padding: 4px 0;
		border-top: 0;
		background: transparent;
	}

	.model-config-default-row {
		display: grid;
		grid-template-columns: minmax(188px, 0.36fr) minmax(0, 1fr);
		gap: var(--space-xs) var(--space-lg);
		align-items: center;
	}

	.model-config-default-select {
		min-width: 0;
	}

	.model-step-title {
		display: block;
	}

	.title-field { margin-top: 16px; padding-block: 16px 8px; }

	.field-label {
		margin: 0;
		font-size: 0.95rem;
		line-height: 1.4;
		font-weight: 620;
		color: var(--chronicle-text);
	}

	.field-description,
	.state-msg {
		margin: 0;
		font-size: 0.875rem;
		line-height: 1.55;
		color: var(--chronicle-text-muted);
	}


	input,
	select {
		width: 100%;
		border: 1px solid color-mix(in srgb, var(--chronicle-border) 88%, white 12%);
		border-radius: 14px;
		background: color-mix(in srgb, white 88%, var(--chronicle-panel-muted) 12%);
		color: var(--chronicle-text);
		padding: 12px 14px;
		font: inherit;
		transition:
			border-color var(--duration-fast) var(--ease-out-quart),
			background var(--duration-fast) var(--ease-out-quart),
			box-shadow var(--duration-fast) var(--ease-out-quart);
	}

	input::placeholder {
		color: var(--chronicle-text-faint);
	}

	input:hover,
	select:hover {
		border-color: color-mix(in srgb, var(--chronicle-accent) 20%, var(--chronicle-border) 80%);
	}

	input:focus-visible,
	select:focus-visible,
	.cron-example-chip:focus-visible,
	.secondary-button:focus-visible,
	.model-config-link-button:focus-visible,
	.submit-button:focus-visible {
		outline: 2px solid color-mix(in srgb, var(--chronicle-accent) 72%, white 28%);
		outline-offset: 2px;
	}


	.cron-example-chip {
		border: 1px solid color-mix(in srgb, var(--chronicle-border-strong) 82%, white 18%);
		background: color-mix(in srgb, var(--chronicle-card-surface) 95%, white 5%);
		color: var(--chronicle-text);
		border-radius: 999px;
		padding: 6px 12px;
		font: inherit;
		cursor: pointer;
		transition:
			transform var(--duration-fast) var(--ease-out-quart),
			border-color var(--duration-fast) var(--ease-out-quart),
			background var(--duration-fast) var(--ease-out-quart);
	}

	.cron-example-chip:hover {
		transform: translateY(-1px);
		border-color: color-mix(in srgb, var(--chronicle-accent) 28%, var(--chronicle-border-strong) 72%);
		background: color-mix(in srgb, white 94%, var(--chronicle-accent-soft) 6%);
	}


	.form-error-banner ul {
		margin: 0;
		padding-left: 18px;
	}

	.form-error-banner li,
	.form-error-banner p {
		color: var(--chronicle-danger-text);
		font-size: 0.875rem;
		line-height: 1.55;
	}

	.form-error-banner {
		display: grid;
		gap: 8px;
		padding: 14px 16px;
		border: 1px solid color-mix(in srgb, var(--chronicle-danger) 36%, var(--chronicle-border) 64%);
		border-radius: 16px;
		background: color-mix(in srgb, white 90%, var(--chronicle-danger) 10%);
	}

	.form-error-title,
	.state-title {
		margin: 0;
		font-size: 0.95rem;
		line-height: 1.4;
		font-weight: 620;
		color: var(--chronicle-text);
	}

	.state-block {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: 12px;
		padding: 16px;
		border-radius: 16px;
		background: var(--chronicle-panel-muted);
		border: 1px solid var(--chronicle-border);
	}

	.state-block.error {
		background: color-mix(in srgb, white 92%, var(--chronicle-danger) 8%);
		border-color: color-mix(in srgb, var(--chronicle-danger) 34%, var(--chronicle-border) 66%);
	}

	.state-block.success {
		background: color-mix(in srgb, white 94%, var(--chronicle-success) 6%);
		border-color: color-mix(in srgb, var(--chronicle-success) 28%, var(--chronicle-border) 72%);
	}

	.state-block.warning {
		background: color-mix(in srgb, white 94%, var(--chronicle-warning, #d97706) 6%);
		border-color: color-mix(
			in srgb,
			var(--chronicle-warning, #d97706) 28%,
			var(--chronicle-border) 72%
		);
	}

	.state-copy {
		display: grid;
		gap: 6px;
	}

	.state-msg.error,
	.refresh-error,
	.schedule-error {
		color: var(--chronicle-danger-text);
	}

	.state-msg.warning {
		color: color-mix(in srgb, var(--chronicle-text) 78%, var(--chronicle-warning, #d97706) 22%);
	}

	.warning-list {
		margin: 0;
		padding-left: 18px;
		display: grid;
		gap: 6px;
	}

	.schedule-mode-grid {
		display: grid;
		grid-template-columns: repeat(3, minmax(0, 1fr));
		gap: var(--space-sm);
	}

	.schedule-choice {
		min-height: 44px;
		padding: 8px 10px;
		border-radius: 10px;
	}
	.schedule-choice[data-selected="true"] {
		border-color: var(--chronicle-accent);
		background: var(--chronicle-accent-soft);
	}
	@container (max-width: 470px) {
		.schedule-mode-grid {
			grid-template-columns: 1fr;
			gap: 6px;
		}
	}

	.schedule-date-time-group {
		gap: 10px;
	}

	.cron-example-list {
		display: grid;
		gap: 8px;
	}

	.cron-example-chip {
		display: flex;
		flex-wrap: wrap;
		align-items: baseline;
		justify-content: space-between;
		gap: 8px 14px;
		border-radius: 14px;
		padding: 10px 12px;
	}

	.cron-example-expression {
		font-family: var(--font-family-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
		font-size: 0.875rem;
		font-weight: 620;
	}

	.cron-example-label {
		font-size: 0.875rem;
		line-height: 1.45;
		color: var(--chronicle-text-muted);
	}

	.form-footer {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: flex-end;
		gap: var(--space-sm);
		margin-top: 16px;
		padding-top: 12px;
		border-top: 1px solid color-mix(in srgb, var(--chronicle-border) 84%, white 16%);
	}

	.secondary-button,
	.submit-button {
		width: 100%;
		min-height: 46px;
		padding: 0 16px;
		border-radius: 999px;
		font: inherit;
		font-weight: 620;
		cursor: pointer;
		transition:
			transform var(--duration-fast) var(--ease-out-quart),
			background var(--duration-fast) var(--ease-out-quart),
			border-color var(--duration-fast) var(--ease-out-quart),
			box-shadow var(--duration-fast) var(--ease-out-quart);
	}

	.secondary-button {
		border: 1px solid color-mix(in srgb, var(--chronicle-border-strong) 84%, white 16%);
		background: color-mix(in srgb, var(--chronicle-card-surface) 94%, white 6%);
		color: var(--chronicle-text);
	}

	.submit-button {
		border: 1px solid color-mix(in srgb, var(--chronicle-accent) 72%, var(--chronicle-text) 28%);
		background: var(--chronicle-accent);
		color: var(--chronicle-text-on-accent);
		box-shadow: none;
	}

	.secondary-button:hover,
	.submit-button:hover {
		transform: translateY(-1px);
	}

	.submit-button:disabled,
	.secondary-button:disabled {
		opacity: 0.62;
		cursor: default;
		transform: none;
		box-shadow: none;
	}

	@container (max-width: 600px) {
		.model-config-default-row, .model-config-summary-turn { grid-template-columns: minmax(0, 1fr); gap: 6px; }
		.model-config-summary-turn-side:empty { display: none; }
		.model-config-group, .schedule-group { padding: 12px; }
		.model-config-link-button { min-height: 44px; }
		.model-config-summary-turn-side { justify-content: flex-start; }
	}

	@media (max-width: 860px) {
		.model-config-default-row,
		.model-config-summary-turn {
			grid-template-columns: 1fr;
		}

		.model-config-summary-turn-side {
			justify-content: flex-start;
			min-width: 0;
		}
	}

	@media (max-width: 720px) {
		.model-config-status-row {
			align-items: stretch;
		}

		.model-config-summary-header {
			align-items: flex-start;
		}

		.cron-example-chip {
			justify-content: flex-start;
		}

		.form-footer {
			align-items: stretch;
		}

		.submit-button,
		.secondary-button {
			width: 100%;
			justify-content: center;
		}
	}
</style>
