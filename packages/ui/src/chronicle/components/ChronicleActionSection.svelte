<script lang="ts">
import type { ProcessExternalTriggerSignal } from "@leitwerk-dev/protocol";
import type {
	ProcessActionFieldDefinition,
	ProcessActionSummary,
	ProcessExternalTriggerSummary,
	ProcessLaunchConfigurationProjectView,
	ProcessModelConfigurationView,
	ProcessSelectedTurnSummary,
} from "@leitwerk-dev/protocol/http-contracts";
import { tick } from "svelte";
import FormFieldRenderer from "../../components/FormFieldRenderer.svelte";
import ScheduleDateTimePicker from "../../components/ScheduleDateTimePicker.svelte";
import { formatLocalDateTime, formatRelativeTime } from "../../lib/format.js";
import { type ActionSectionController, actionPresentation } from "../lib/action-bindings.js";
import { buildActionModelDisplay } from "../lib/action-model-display.js";
import { describeActionPreview as describeSharedActionPreview } from "../lib/chronicle-view-model.js";
import ActionConfirmation from "./ActionConfirmation.svelte";
import ModelPolicyDetails from "./ModelPolicyDetails.svelte";
import ModelProfileOptions from "./ModelProfileOptions.svelte";

interface Props {
	anchorId: string;
	isFocused: boolean;
	actionSectionController: ActionSectionController;
	externalTriggers: readonly ProcessExternalTriggerSummary[];
	externalTriggerSignals: readonly ProcessExternalTriggerSignal[];
	selectedTurn?: ProcessSelectedTurnSummary | null;
	modelConfiguration: ProcessModelConfigurationView;
	projects?: readonly ProcessLaunchConfigurationProjectView[];
	embedded?: boolean;
}

let {
	anchorId,
	isFocused,
	actionSectionController: actionBindings,
	externalTriggers = [],
	externalTriggerSignals = [],
	selectedTurn = null,
	modelConfiguration,
	projects = [],
	embedded = false,
}: Props = $props();

let sectionElement: HTMLElement | null = null;
let fieldErrors = $state<Record<string, string[]>>({});
let promptCacheClock = $state(Date.now());
let eventsExpanded = $state(false);
const failedListenerCount = $derived(
	externalTriggers.filter((trigger) => externalTriggerSignalFor(trigger)?.state === "error").length,
);

const actions = $derived(actionBindings.actionSectionActions);
const openAction = $derived(
	actions.find((action) => action.id === actionBindings.openActionFormId) ?? null,
);
const hasSplitAction = $derived(actions.some(isSplitAction));
const nextTurn = $derived.by(() => {
	const choices = actions.filter(isSplitAction);
	const next = choices.length === 1 ? choices[0].preview : null;
	return next?.turnKind === "llm"
		? modelConfiguration.turns.find((turn) => turn.turnId === next.turnId)
		: undefined;
});

function repositoryName(project: ProcessLaunchConfigurationProjectView) {
	const path = project.repoLocator
		.split(/[?#]/)[0]
		.replace(/\/+$/, "")
		.replace(/\.git$/, "");
	return path.split("/").pop() || project.key;
}
const splitOptionsOpen = $derived(Boolean(openAction && isSplitAction(openAction)));
const sectionTitle = $derived.by(() => {
	if (openAction && !hasSplitAction) {
		return openAction.label;
	}
	if (actions.length > 0) {
		return "Decide what happens next";
	}
	if (selectedTurn?.readiness) return "Waiting to continue";
	return "Waiting for an update";
});
const sectionDescription = $derived.by(() => {
	if (openAction?.description && !hasSplitAction) {
		return openAction.description;
	}
	if (selectedTurn?.commentary) {
		return selectedTurn.commentary;
	}
	if (actions.length === 0 && selectedTurn?.description) return selectedTurn.description;
	if (actions.length > 0) {
		return "Review the latest result, then choose what happens next.";
	}
	return "This process continues when one of the events below occurs.";
});

$effect(() => {
	const expiresAt = actionBindings.openActionModelPreview?.warmPromptCache?.expiresAt;
	if (!expiresAt) return;
	const expiresAtMs = Date.parse(expiresAt);
	if (!Number.isFinite(expiresAtMs)) return;
	const timeout = setTimeout(
		() => {
			promptCacheClock = Date.now();
		},
		Math.min(2_147_483_647, Math.max(0, expiresAtMs - Date.now() + 1)),
	);
	return () => clearTimeout(timeout);
});

$effect(() => {
	const currentActionId = openAction?.id ?? null;
	fieldErrors = {};
	if (!currentActionId || !sectionElement || splitOptionsOpen) {
		return;
	}
	void tick().then(() => {
		sectionElement?.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
		const firstField = sectionElement?.querySelector<HTMLElement>("[data-action-form-field]");
		firstField?.focus?.({ preventScroll: true });
	});
});

function actionFieldDescriptionId(actionId: string, fieldId: string): string {
	return `${actionBindings.actionFieldDomId(actionId, fieldId)}-description`;
}

function actionFieldErrorId(actionId: string, fieldId: string): string {
	return `${actionBindings.actionFieldDomId(actionId, fieldId)}-errors`;
}

function fieldErrorKey(actionId: string, fieldId: string): string {
	return `${actionId}:${fieldId}`;
}

function getFieldErrors(actionId: string, fieldId: string): string[] {
	return fieldErrors[fieldErrorKey(actionId, fieldId)] ?? [];
}

function clearFieldError(actionId: string, fieldId: string) {
	const errorKey = fieldErrorKey(actionId, fieldId);
	if (!fieldErrors[errorKey]) {
		return;
	}
	const nextErrors = { ...fieldErrors };
	delete nextErrors[errorKey];
	fieldErrors = nextErrors;
}

function setValidatedFieldValue(
	actionId: string,
	field: ProcessActionFieldDefinition,
	value: string | number | boolean,
) {
	clearFieldError(actionId, field.id);
	actionBindings.setActionFieldValue(actionId, field, value);
}

function getFieldDescribedBy(
	actionId: string,
	field: ProcessActionFieldDefinition,
): string | undefined {
	const ids: string[] = [];
	if (field.description) {
		ids.push(actionFieldDescriptionId(actionId, field.id));
	}
	if (getFieldErrors(actionId, field.id).length > 0) {
		ids.push(actionFieldErrorId(actionId, field.id));
	}
	return ids.length > 0 ? ids.join(" ") : undefined;
}

function isMissingRequiredValue(actionId: string, field: ProcessActionFieldDefinition): boolean {
	if (!field.required) {
		return false;
	}
	const value = actionBindings.getActionFieldValue(actionId, field);
	if (field.kind === "boolean") {
		return value !== true;
	}
	return String(value).trim() === "";
}

function validateOpenActionForm(action: ProcessActionSummary): boolean {
	if (!action.form) {
		fieldErrors = {};
		return true;
	}

	const nextFieldErrors: Record<string, string[]> = {};
	for (const field of action.form.fields) {
		if (!isMissingRequiredValue(action.id, field)) {
			continue;
		}
		nextFieldErrors[fieldErrorKey(action.id, field.id)] = [
			field.kind === "boolean"
				? `Select "${field.label}" to continue.`
				: `${field.label} is required.`,
		];
	}
	fieldErrors = nextFieldErrors;
	return Object.keys(nextFieldErrors).length === 0;
}

async function focusFirstInvalidField() {
	await tick();
	const invalidField = sectionElement?.querySelector<HTMLElement>(
		`[data-action-form-field][aria-invalid="true"]`,
	);
	invalidField?.focus?.();
	if (invalidField instanceof HTMLElement) {
		invalidField.scrollIntoView({ behavior: "smooth", block: "nearest" });
	}
}

async function handleActionFormSubmit(event: SubmitEvent) {
	event.preventDefault();
	if (!openAction) {
		return;
	}
	if (!validateOpenActionForm(openAction)) {
		await focusFirstInvalidField();
		return;
	}
	if (splitOptionsOpen) {
		await actionBindings.submitActionDecision(openAction, "settings");
	} else {
		await actionBindings.submitActionDecision(openAction);
	}
}

async function handleActionClick(action: ProcessActionSummary) {
	fieldErrors = {};
	if (presentationFor(action) === "immediate") {
		await actionBindings.submitActionDecision(action);
		return;
	}
	actionBindings.expandActionForm(action.id);
}

function modelOverrideFieldId(actionId: string): string {
	return actionBindings.actionFieldDomId(actionId, "__next-turn-model-profile");
}

function getActionModelDisplay(action: ProcessActionSummary) {
	return buildActionModelDisplay({
		modelPreview: actionBindings.openActionModelPreview,
		availableProfiles: modelConfiguration.availableProfiles,
		selectedModelOverrideValue: actionBindings.getActionModelOverrideValue(action.id),
		now: promptCacheClock,
	});
}

function shouldShowActionModelOverride(action: ProcessActionSummary): boolean {
	return (
		action.supportsNextTurnModelOverride &&
		actionBindings.openActionModelPreview?.kind !== "not_applicable"
	);
}

function presentationFor(action: ProcessActionSummary) {
	return actionPresentation(action, Boolean(actionBindings.editingScheduledActionId));
}

function isSplitAction(action: ProcessActionSummary): boolean {
	return presentationFor(action) === "split";
}

function optionsPanelId(action: ProcessActionSummary): string {
	return actionBindings.actionFieldDomId(action.id, "action-options");
}

async function cancelOptions(action: ProcessActionSummary) {
	actionBindings.collapseActionForm();
	await tick();
	document.getElementById(`${optionsPanelId(action)}-toggle`)?.focus();
}

function scheduleRunAtFieldId(actionId: string): string {
	return actionBindings.actionFieldDomId(actionId, "__schedule-run-at");
}

function scheduleRunAtHourFieldId(actionId: string): string {
	return `${scheduleRunAtFieldId(actionId)}-hour`;
}

function scheduleRunAtMinuteFieldId(actionId: string): string {
	return `${scheduleRunAtFieldId(actionId)}-minute`;
}

function describeActionPreview(action: ProcessActionSummary): string | null {
	return describeSharedActionPreview(action, { includeTurnKindPrefix: true });
}

function describeActionForm(action: ProcessActionSummary): string {
	if (action.description) {
		return action.description;
	}
	if (action.form) {
		return action.supportsScheduling
			? "Fill in any details this action needs, then choose whether it should run now or later."
			: "Fill in any details this action needs, then run it now.";
	}
	if (action.supportsScheduling) {
		return "Review the action settings, then choose whether it should run now or later.";
	}
	return "Review the action settings, then run it now.";
}

function externalTriggerSignalFor(
	trigger: ProcessExternalTriggerSummary,
): ProcessExternalTriggerSignal | null {
	return externalTriggerSignals.find((signal) => signal.triggerId === trigger.id) ?? null;
}

function presentExternalTriggerSignal(signal: ProcessExternalTriggerSignal) {
	const relativeTime = signal.occurredAt ? formatRelativeTime(signal.occurredAt) : null;
	switch (signal.state) {
		case "error":
			return {
				tone: "attention",
				label: "Error",
				detail: relativeTime ? `Last check failed ${relativeTime}.` : "Last check failed.",
			};
		case "armed":
			return {
				tone: "ready",
				label: "Listening",
				detail: relativeTime ? `Listening since ${relativeTime}.` : "Listening for this event.",
			};
		case "triggered":
			return {
				tone: "neutral",
				label: "Received",
				detail: relativeTime ? `Last event received ${relativeTime}.` : "Event received.",
			};
		case "waiting":
			return {
				tone: "neutral",
				label: "Waiting",
				detail: "Not currently listening for this event.",
			};
	}
}
</script>

<section
	id={anchorId}
	class="action-section"
	class:is-embedded={embedded}
	class:is-focused={isFocused}
	class:has-confirmation={Boolean(actionBindings.actionConfirmation)}
	bind:this={sectionElement}
	data-anchor-id={anchorId}
	data-focused={isFocused ? "true" : "false"}
	data-section="leaf-outcome-actions"
	data-action-state={actionBindings.actionConfirmation ? "submitted" : actions.length > 0 ? "required" : "external-trigger"}
	data-action-shortcut-target="true"
	aria-label={actionBindings.actionConfirmation ? "Action result" : actions.length > 0 ? "Process decision" : "External trigger status"}
	tabindex="-1"
>
	{#if actionBindings.actionConfirmation}
		<ActionConfirmation confirmation={actionBindings.actionConfirmation} />
	{:else if !embedded}
	<div class="action-header">
		<div class="action-header-copy">
			<h3>{sectionTitle}</h3>
			<p class="action-description">{sectionDescription}</p>
			{#if hasSplitAction}
				<div class="action-scope">
					{#each projects as project (project.key)}
						<span>{repositoryName(project)} → {project.baseBranch}</span>
					{/each}
					{#if nextTurn?.effectiveModelProfileId}
						<span>{nextTurn.description} · {nextTurn.effectiveModelProfileId}</span>
					{/if}
				</div>
			{/if}
		</div>
		{#if openAction && !hasSplitAction}
			<div class="action-header-controls">{@render hideFormButton()}</div>
		{/if}
	</div>
	{/if}

	{#if selectedTurn?.readiness && !actionBindings.actionConfirmation}
		<div data-section="turn-readiness" role="status">
			<p class="action-description">{selectedTurn.readiness.message ?? "This step will continue when its condition is met."}</p>
			<p class="action-description">{selectedTurn.readiness.nextCheckAt ? `Next check: ${formatLocalDateTime(selectedTurn.readiness.nextCheckAt)}.` : "Checking readiness…"}</p>
		</div>
	{/if}

	{#if actions.length > 0}
		<div class="action-row" class:has-split={hasSplitAction} role="group" aria-label="Available actions">
			{#each actions as action, actionIndex (action.id)}
				{@const primary = isSplitAction(action) || (!hasSplitAction && actions.length > 1 && actionIndex === 0)}
				{#if isSplitAction(action)}
					<div class="split-action">
						<button type="button" class="is-primary-choice run-defaults" data-action-id={action.id}
							data-action-priority="primary" data-pressable="true"
							data-supports-scheduling={action.supportsScheduling ? "true" : undefined}
							data-supports-next-turn-model={action.supportsNextTurnModelOverride ? "true" : undefined}
							disabled={actionBindings.actionBusyId !== null}
							onclick={() => actionBindings.submitActionDecision(action, "defaults")}
						>{actionBindings.actionBusyId === action.id && actionBindings.actionSubmissionMode === "defaults" ? "Running action…" : action.label}</button>
						<button type="button" class="is-primary-choice options-caret"
							id={`${optionsPanelId(action)}-toggle`}
							aria-label={`Options for ${action.label}`} title={`Options for ${action.label}`} aria-expanded={openAction?.id === action.id}
							aria-controls={optionsPanelId(action)} disabled={actionBindings.actionBusyId !== null}
							onclick={() => openAction?.id === action.id ? actionBindings.collapseActionForm() : actionBindings.expandActionForm(action.id)}
						><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg></button>
					</div>
				{:else}
				<button
					type="button"
					class:is-primary-choice={primary}
					class:active={actionBindings.selectedActionId === action.id}
					class:busy={actionBindings.actionBusyId === action.id}
					disabled={actionBindings.actionBusyId !== null}
					data-action-id={action.id}
					data-action-priority={primary ? "primary" : "secondary"}
					data-supports-scheduling={action.supportsScheduling ? "true" : undefined}
					data-supports-next-turn-model={
						action.supportsNextTurnModelOverride ? "true" : undefined
					}
					data-pressable="true"
					onclick={() => handleActionClick(action)}
				>
					{actionBindings.actionBusyId === action.id && presentationFor(action) === "immediate" ? "Running action…" : action.label}
				</button>
				{/if}
			{/each}
		</div>
	{/if}

	{#if hasSplitAction}
		{#each actions.filter(isSplitAction) as action (action.id)}
			<div id={optionsPanelId(action)} hidden={openAction?.id !== action.id}>
				{#if openAction?.id === action.id}{@render actionForm(openAction, true)}{/if}
			</div>
		{/each}
	{/if}

	{#if actionBindings.actionError}
		<p class="action-error" role="alert">{actionBindings.actionError}</p>
	{/if}

	{#if externalTriggers.length > 0}
		<details class="external-trigger-card" data-section="external-triggers" bind:open={eventsExpanded}>
			<summary class="external-trigger-heading">
				<span class="external-trigger-summary-copy">
					<span class="external-trigger-title">{actions.length > 0 || actionBindings.actionConfirmation ? "Events that can continue this process" : "Waiting for an event"}</span>
					<span class="external-trigger-count">{externalTriggers.length} {externalTriggers.length === 1 ? "monitored event type" : "monitored event types"}</span>
					{#if failedListenerCount > 0}<span class="external-trigger-error">{failedListenerCount} {failedListenerCount === 1 ? "listener error" : "listener errors"}</span>{/if}
				</span>
				<span class="external-trigger-toggle">{eventsExpanded ? "Collapse" : "Expand"}<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d={eventsExpanded ? "m6 15 6-6 6 6" : "m6 9 6 6 6-6"} /></svg></span>
			</summary>
			<ul class="external-trigger-list">
				{#each externalTriggers as trigger (trigger.id)}
					{@const signal = externalTriggerSignalFor(trigger)}
					{@const presentation = signal ? presentExternalTriggerSignal(signal) : null}
					<li class="external-trigger-item" data-external-trigger-id={trigger.id}>
						<div class="external-trigger-header-row">
							<p class="external-trigger-label">{trigger.label}</p>
							{#if presentation}
								<span class={`external-trigger-status ${presentation.tone}`}>{presentation.label}</span>
							{/if}
						</div>
						<p class="external-trigger-description">{trigger.description}</p>
 {#if signal?.observation}
 <p>{signal.observation.summary}</p>
 <p>Observed <time datetime={signal.observation.observedAt}>{new Date(signal.observation.observedAt).toLocaleString()}</time></p>
 {#each signal.observation.links ?? [] as link (link.id)}<a href={link.url} target="_blank" rel="noreferrer">{link.label}</a>{/each}
 {:else}<p>Status not yet observed.</p>{/if}
 {#if signal?.refreshError}<p>Refresh failed: {signal.refreshError}. Last observed state retained.</p>{/if}
						{#if signal && presentation}
							<p class="external-trigger-signal-detail" class:is-error={signal.state === "error"}>{presentation.detail}{signal.secondaryDetail ? ` ${signal.secondaryDetail}` : ""}</p>
						{/if}
					</li>
				{/each}
			</ul>
		</details>
	{/if}

	{#if openAction && !splitOptionsOpen}{@render actionForm(openAction, false)}{/if}
</section>

{#snippet hideFormButton()}
	<button type="button" class="secondary-button" data-pressable="true" disabled={actionBindings.actionBusyId !== null} onclick={() => actionBindings.collapseActionForm()}>Hide form</button>
{/snippet}

{#snippet actionForm(openAction: ProcessActionSummary, split: boolean)}
	{@const runLater = openAction.supportsScheduling && actionBindings.getActionScheduleMode(openAction.id) === "once"}
	{@const submitting = actionBindings.actionBusyId === openAction.id && actionBindings.actionSubmissionMode !== "defaults"}
	{@const submitLabel = runLater
		? (submitting ? "Saving schedule…" : "Schedule action")
		: submitting
			? "Running action…"
			: (split ? "Run with settings" : openAction.form?.submitLabel ?? openAction.label)}
		<form
			class="action-form"
			class:split-settings={split}
			data-action-form-id={openAction.id}
			novalidate
			aria-busy={actionBindings.actionBusyId === openAction.id}
			onsubmit={handleActionFormSubmit}
		>
			{#if !split}
			<div class="action-form-header">
				<div>
					<h4>{openAction.form?.title ?? openAction.label}</h4>
					<p>{describeActionForm(openAction)}</p>
					{#if describeActionPreview(openAction)}
						<p class="action-form-preview" data-section="action-preview-detail">
							{describeActionPreview(openAction)}
						</p>
					{/if}
				</div>
			</div>

			{/if}
			<fieldset class="action-form-fields" disabled={actionBindings.actionBusyId !== null}>
			{#if modelConfiguration.availableProfiles.length > 0 && shouldShowActionModelOverride(openAction)}
				{@const actionModelDisplay = getActionModelDisplay(openAction)}
				<div class="action-field-list model-override-list">
					<div class="action-field-group">
						<label class="field-label" for={modelOverrideFieldId(openAction.id)}>
							Next-turn model
						</label>
						<p class="field-description">
							Applies to the next LLM turn this action selects.
						</p>
						<select
							id={modelOverrideFieldId(openAction.id)}
							data-action-form-field
							value={actionBindings.getActionModelOverrideValue(openAction.id)}
							onchange={(event) =>
								actionBindings.setActionModelOverrideValue(
									openAction.id,
									(event.currentTarget as HTMLSelectElement).value,
								)}
						>
							<option value="">
								{actionModelDisplay?.blankOptionLabel ?? "Default model"}
							</option>
							<ModelProfileOptions profiles={modelConfiguration.profilesByTurn?.[actionBindings.openActionModelPreview?.turnId ?? ""] ?? modelConfiguration.availableProfiles} selectedId={actionBindings.getActionModelOverrideValue(openAction.id)} />
						</select>
						<ModelPolicyDetails profiles={modelConfiguration.profilesByTurn?.[actionBindings.openActionModelPreview?.turnId ?? ""] ?? modelConfiguration.availableProfiles} excluded={modelConfiguration.excludedProfiles?.[actionBindings.openActionModelPreview?.turnId ?? ""]} selectedId={actionBindings.getActionModelOverrideValue(openAction.id)} />
						{#if actionBindings.openActionModelPreviewLoading && !actionModelDisplay?.helperText}
							<p class="field-note" data-section="action-model-loading">
								Loading the resolved model preview…
							</p>
						{/if}
						{#if actionModelDisplay?.helperText}
							<p
								class:field-error-note={actionModelDisplay.helperTone === "error"}
								class="field-note"
								data-section="action-model-helper"
								data-tone={actionModelDisplay.helperTone}
							>
								{actionModelDisplay.helperText}
							</p>
						{/if}
						{#if actionModelDisplay?.switchCostWarningText}
							<div
								class="field-warning"
								data-section="action-model-switch-warning"
								role="status"
							>
								{actionModelDisplay.switchCostWarningText}
							</div>
						{/if}
					</div>
				</div>
			{/if}

			{#if openAction.supportsScheduling}
				<div class="action-field-list model-override-list">
					<div class="action-field-group">
						<p class="field-label">When to run</p>
						<div class="schedule-choice-row" role="radiogroup" aria-label="When to run">
							<label class="schedule-choice" data-selected={!runLater}>
								<input
									type="radio"
									name={`schedule-${openAction.id}`}
									checked={!runLater}
									onchange={() => actionBindings.setActionScheduleMode(openAction.id, "now")}
								/>
								<span>Run now</span>
							</label>
							<label class="schedule-choice" data-selected={runLater}>
								<input
									type="radio"
									name={`schedule-${openAction.id}`}
									checked={runLater}
									onchange={() => actionBindings.setActionScheduleMode(openAction.id, "once")}
								/>
								<span>Run later</span>
							</label>
						</div>
					</div>
					{#if runLater}
						<div class="action-field-group">
							<label class="field-label" for={scheduleRunAtFieldId(openAction.id)}>
								Run at
							</label>
							<ScheduleDateTimePicker
								dateId={scheduleRunAtFieldId(openAction.id)}
								hourId={scheduleRunAtHourFieldId(openAction.id)}
								minuteId={scheduleRunAtMinuteFieldId(openAction.id)}
								value={actionBindings.getActionScheduledAtLocalParts(openAction.id)}
								dataSection="action-schedule-once-picker"
								marker="action"
								onChange={(value) => actionBindings.setActionScheduledAtLocalParts(openAction.id, value)}
							/>
							<p class="field-description">
								The server stores this in UTC and catches it up after a restart.
							</p>
						</div>
					{/if}
				</div>
			{/if}

			{#if openAction.form?.fields.length}
				<div class="action-field-list">
					{#each openAction.form.fields as field (field.id)}
						<FormFieldRenderer
							{field}
							id={actionBindings.actionFieldDomId(openAction.id, field.id)}
							value={actionBindings.getActionFieldValue(openAction.id, field)}
							errors={getFieldErrors(openAction.id, field.id)}
							descriptionId={actionFieldDescriptionId(openAction.id, field.id)}
							errorId={actionFieldErrorId(openAction.id, field.id)}
							describedBy={getFieldDescribedBy(openAction.id, field)}
							marker="action"
							textareaRows={4}
							onValueChange={(_, value) => setValidatedFieldValue(openAction.id, field, value)}
							onTextBlur={() => actionBindings.commitActionPreview(openAction.id)}
						/>
					{/each}
				</div>
			{/if}

			</fieldset>
			<div class="action-form-footer">
				{#if split}
					<button type="button" class="secondary-button" data-pressable="true" disabled={actionBindings.actionBusyId !== null} onclick={() => cancelOptions(openAction)}>Cancel</button>
				{:else if hasSplitAction}
					{@render hideFormButton()}
				{/if}
				<button type="submit" class="primary-button" data-pressable="true" disabled={actionBindings.actionBusyId !== null || Boolean(split && actionBindings.getActionModelOverrideValue(openAction.id) && actionBindings.openActionModelPreview?.kind !== "llm_turn")}>
					{submitLabel}
				</button>
			</div>
		</form>
{/snippet}

<style>
	.action-section {
		display: grid;
		gap: var(--space-md);
		padding: var(--space-lg) var(--space-xl);
		margin-inline-start: 0;
		border: 1px solid color-mix(in srgb, var(--chronicle-accent) 30%, var(--chronicle-border) 70%);
		border-radius: 10px;
		background: color-mix(in srgb, white 94%, var(--chronicle-accent-soft) 6%);
		scroll-margin-top: var(--space-xl);
	}

	.action-section[data-action-state="required"] {
		border-color: #c3cedd;
		background: #f6f8fc;
		padding: 18px;
		gap: var(--space-sm);
	}

	.action-section.is-focused:focus-visible {
		outline: 2px solid var(--chronicle-accent);
		outline-offset: 2px;
	}

	.action-header {
		display: flex;
		justify-content: space-between;
		gap: var(--space-lg);
		align-items: start;
	}

	.action-header-copy {
		display: grid;
		gap: 6px;
		max-width: 54ch;
	}

	.action-header-controls {
		display: flex;
		gap: var(--space-xs);
		flex-wrap: wrap;
		justify-content: flex-end;
	}

	.action-header h3,
	.action-form-header h4 {
		margin: 0;
		font-family: var(--font-display);
		font-size: 16px;
		line-height: 1.22;
		font-weight: 720;
		color: var(--chronicle-text);
	}

	.action-description,
	.action-form-header p,
	.field-description,
	.field-note,
	.action-error {
		margin: 0;
		font-size: 14px;
		line-height: 1.55;
		color: var(--chronicle-text-muted);
	}

	.action-form-preview {
		margin-top: var(--space-xs);
		font-size: var(--type-body-sm);
		line-height: 1.5;
		color: var(--chronicle-text);
	}

	.action-scope {
		display: flex;
		flex-wrap: wrap;
		gap: var(--space-2xs) var(--space-md);
		font-size: var(--type-body-sm);
		font-weight: 600;
		overflow-wrap: anywhere;
	}

	.action-scope:empty { display: none; }

	.action-row {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(180px, 1fr));
		align-items: stretch;
		gap: var(--space-sm);
	}

	.action-row.has-split {
		display: flex;
		flex-wrap: wrap;
	}

	.split-action { display: inline-flex; }
	.action-row .run-defaults { border-start-end-radius: 0; border-end-end-radius: 0; }
	.action-row .options-caret {
		width: 44px;
		padding: 0;
		border-start-start-radius: 0;
		border-end-start-radius: 0;
		border-inline-start-color: color-mix(in srgb, currentColor 35%, transparent);
	}
	.options-caret[aria-expanded="true"] svg { transform: rotate(180deg); }

	.action-section.is-embedded { padding: 0; border: 0; border-radius: 0; background: transparent; box-shadow: none; gap: 0; }
	.action-section.has-confirmation { padding: 0; border: 0; background: transparent; }
	.external-trigger-card { border-top: 1px solid var(--chronicle-border); }
	.external-trigger-heading { display: flex; align-items: center; justify-content: space-between; gap: var(--space-sm); min-height: 36px; padding: var(--space-2xs) 0; list-style: none; font-size: var(--type-body-sm); color: var(--chronicle-text-muted); cursor: pointer; }
	.external-trigger-heading::-webkit-details-marker { display: none; }
	.external-trigger-heading:hover .external-trigger-toggle { color: var(--chronicle-text); }
	.external-trigger-heading:focus-visible { outline: 2px solid var(--chronicle-accent); outline-offset: 2px; border-radius: 4px; }
	.external-trigger-summary-copy { display: flex; align-items: baseline; flex-wrap: wrap; gap: var(--space-2xs) var(--space-xs); }
	.external-trigger-title { font-weight: 600; }
	.action-section[data-action-state="external-trigger"] .external-trigger-title { color: var(--chronicle-attention); }
	.external-trigger-count { color: var(--chronicle-text-muted); font-variant-numeric: tabular-nums; }
	.external-trigger-error { color: var(--chronicle-danger-text); }
	.external-trigger-toggle { display: inline-flex; align-items: center; gap: var(--space-2xs); flex-shrink: 0; }
	.external-trigger-list { margin: 0; padding: 0; list-style: none; }
	.external-trigger-item { display: grid; gap: 2px; padding: var(--space-xs) 0; border-top: 1px solid var(--chronicle-border); }
	.external-trigger-header-row { display: flex; align-items: baseline; justify-content: space-between; gap: var(--space-sm); }
	.external-trigger-label { margin: 0; font-size: var(--type-body-sm); font-weight: 620; color: var(--chronicle-text); overflow-wrap: anywhere; }
	.external-trigger-status { flex-shrink: 0; font-size: 12px; color: var(--chronicle-text-muted); }
	.external-trigger-status.attention, .external-trigger-signal-detail.is-error { color: var(--chronicle-danger-text); }
	.external-trigger-description { margin: 0; font-size: var(--type-body-sm); line-height: 1.5; color: var(--chronicle-text-muted); overflow-wrap: anywhere; }
	.external-trigger-signal-detail { margin: 0; font-size: 12px; line-height: 1.5; color: var(--chronicle-text-muted); overflow-wrap: anywhere; }

	.action-row button,
	.primary-button,
	.secondary-button,
	.action-field-group input,
	.action-field-group select {
		font: inherit;
	}

	.action-row button,
	.primary-button,
	.secondary-button {
		border-radius: 999px;
		border: 1px solid color-mix(in srgb, var(--chronicle-border-strong) 84%, white 16%);
		background: color-mix(in srgb, var(--chronicle-card-surface) 94%, white 6%);
		color: var(--chronicle-text);
		cursor: pointer;
	}

	.action-row button {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		gap: var(--space-2xs);
		min-height: 44px;
		padding: 8px var(--space-md);
		font-size: var(--type-body);
		font-weight: 640;
		line-height: 1.2;
		text-align: center;
	}

	.action-row button.active {
		border-color: color-mix(in srgb, var(--chronicle-accent) 26%, var(--chronicle-border-strong) 74%);
		background: color-mix(in srgb, white 92%, var(--chronicle-accent-soft) 8%);
	}

	.action-row button.is-primary-choice {
		border-color: color-mix(in srgb, var(--chronicle-accent) 36%, var(--chronicle-text) 64%);
		background: color-mix(in srgb, var(--chronicle-text) 88%, var(--chronicle-accent) 12%);
		color: var(--chronicle-text-on-accent);
	}

	.action-row button.is-primary-choice.active {
		background: color-mix(in srgb, var(--chronicle-text) 82%, var(--chronicle-accent) 18%);
	}

	.action-row button:hover,
	.secondary-button:hover,
	.primary-button:hover {
		transform: translateY(-1px);
	}

	.action-row button:disabled,
	.primary-button:disabled,
	.secondary-button:disabled {
		opacity: 0.62;
		cursor: default;
		transform: none;
	}

	.action-error {
		padding: var(--space-sm) var(--space-md);
		border-radius: var(--radius-md);
		border: 1px solid color-mix(in srgb, var(--chronicle-danger) 26%, var(--chronicle-border) 74%);
		background: color-mix(in srgb, white 92%, var(--chronicle-danger) 8%);
		color: var(--chronicle-danger-text);
	}

	.action-form {
		display: grid;
		gap: var(--space-md);
		padding: var(--space-md);
		border: 1px solid color-mix(in srgb, var(--chronicle-accent) 26%, var(--chronicle-border) 74%);
		border-radius: var(--radius-lg);
		background: color-mix(in srgb, white 94%, var(--chronicle-accent-soft) 6%);
	}

	.action-form-fields { display: grid; gap: var(--space-md); min-inline-size: 0; margin: 0; padding: 0; border: 0; }
	.split-settings { padding: 0; border: 0; background: transparent; }
	.split-settings .action-form-footer { gap: var(--space-xs); padding: 0; border: 0; flex-wrap: wrap; }
	.split-settings .model-override-list { margin: 0; }

	.action-form-header {
		display: flex;
		justify-content: space-between;
		gap: var(--space-md);
		align-items: start;
		padding-bottom: var(--space-sm);
		border-bottom: 1px solid color-mix(in srgb, var(--chronicle-accent) 16%, var(--chronicle-border) 84%);
	}

	.secondary-button,
	.primary-button {
		min-height: 44px;
		padding: 0 16px;
		font-size: 14px;
		font-weight: 620;
	}

	.action-form .primary-button {
		min-height: 48px;
		padding-inline: 22px;
		font-weight: 700;
	}

	.primary-button {
		border-color: color-mix(in srgb, var(--chronicle-accent) 28%, var(--chronicle-text) 72%);
		background: color-mix(in srgb, var(--chronicle-text) 86%, white 14%);
		color: var(--chronicle-card-surface);
	}

	.action-field-list {
		display: grid;
		gap: var(--space-sm);
	}

	.model-override-list {
		margin-bottom: var(--space-sm);
	}

	.schedule-choice-row {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
		gap: var(--space-xs);
	}

	.action-field-group {
		display: grid;
		gap: 6px;
	}

	.field-note {
		color: var(--chronicle-text-muted);
	}

	.field-error-note {
		color: var(--chronicle-danger, #b91c1c);
	}

	.field-warning {
		padding: 12px 14px;
		border-radius: 14px;
		border: 1px solid color-mix(in srgb, var(--chronicle-warning, #d97706) 24%, var(--chronicle-border) 76%);
		background: color-mix(in srgb, white 92%, var(--chronicle-warning, #d97706) 8%);
		font-size: 14px;
		line-height: 1.55;
		color: var(--chronicle-text);
	}

	.field-label {
		margin: 0;
		font-size: 14px;
		font-weight: 620;
		color: var(--chronicle-text);
	}

	.action-field-group input,
	.action-field-group select {
		padding: 12px 14px;
		border-radius: 14px;
		border: 1px solid color-mix(in srgb, var(--chronicle-border) 84%, white 16%);
		background: color-mix(in srgb, var(--chronicle-card-surface) 96%, white 4%);
		color: var(--chronicle-text);
		outline: none;
	}

	.action-field-group select:focus-visible { outline: 2px solid var(--chronicle-accent); outline-offset: 2px; }

	.action-form-footer {
		display: flex;
		gap: var(--space-xs);
		justify-content: flex-end;
		padding-top: var(--space-sm);
		border-top: 1px solid color-mix(in srgb, var(--chronicle-accent) 14%, var(--chronicle-border) 86%);
	}

	@media (max-width: 720px) {
		.external-trigger-heading { min-height: 44px; }
		.action-section:not(.is-embedded) {
			padding: 14px;
		}

		.action-row.has-split {
			gap: var(--space-xs);
		}

		.action-row.has-split button:not(.options-caret) {
			padding-inline: var(--space-sm);
		}

		.action-form {
			padding: var(--space-sm);
		}

		.action-form-footer {
			flex-wrap: wrap;
		}

		.action-form-footer button {
			flex: 1 1 auto;
			width: auto;
		}

		.action-header {
			flex-direction: column;
		}

		.action-header-controls,
		.action-form-footer,
		.primary-button,
		.secondary-button {
			width: 100%;
		}
	}
</style>
