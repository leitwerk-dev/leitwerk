<script lang="ts">
import {
	emptyQuestionDrafts,
	type ProcessQuestionRequest,
	type QuestionAnswerDraft,
} from "@leitwerk-dev/domain";
import { type Snippet, tick, untrack } from "svelte";
import { submitQuestionAnswers } from "../../lib/api.js";

interface Props {
	request: ProcessQuestionRequest;
	mode?: "interactive" | "trace";
	secondaryAction?: Snippet;
}

let { request, mode = "interactive", secondaryAction }: Props = $props();
let draft = $state(untrack(() => emptyQuestionDrafts(request.questions)));
let otherOpen = $state(untrack(() => draft.map((answer) => answer.freeText.trim() !== "")));
let contextOpen = $state(untrack(() => draft.map((answer) => answer.comment.trim() !== "")));
let submitError = $state<string | null>(null);
let submitting = $state(false);

const unanswered = $derived(
	draft.map((answer) => answer.selectedOptionIds.length === 0 && answer.freeText.trim() === ""),
);
const canSubmit = $derived(
	request.status === "open" && !submitting && unanswered.every((value) => !value),
);

function updateDraft(index: number, patch: Partial<QuestionAnswerDraft>) {
	draft[index] = { ...draft[index], ...patch };
}

function toggleOption(questionIndex: number, optionId: string, checked: boolean) {
	const question = request.questions[questionIndex];
	const answer = draft[questionIndex];
	if (question.selection === "single") {
		if (checked) {
			otherOpen[questionIndex] = false;
			updateDraft(questionIndex, { selectedOptionIds: [optionId], freeText: "" });
		} else {
			updateDraft(questionIndex, { selectedOptionIds: [] });
		}
		return;
	}
	const selectedOptionIds = checked
		? [...new Set([...answer.selectedOptionIds, optionId])]
		: answer.selectedOptionIds.filter((id) => id !== optionId);
	updateDraft(questionIndex, { selectedOptionIds });
}

async function toggleOther(questionIndex: number, checked: boolean) {
	const question = request.questions[questionIndex];
	otherOpen[questionIndex] = checked;
	if (question.selection === "single") {
		if (checked) {
			updateDraft(questionIndex, { selectedOptionIds: [] });
		} else {
			updateDraft(questionIndex, { freeText: "" });
		}
	} else if (!checked) {
		updateDraft(questionIndex, { freeText: "" });
	}
	if (checked) {
		await tick();
		const textarea = document.getElementById(
			`question-other-${request.id}-${question.id}`,
		) as HTMLTextAreaElement | null;
		textarea?.focus();
	}
}

async function submit() {
	submitError = null;
	if (!canSubmit) return;
	submitting = true;
	try {
		request = await submitQuestionAnswers({
			instanceId: request.instanceId,
			requestId: request.id,
			draft,
		});
	} catch (error) {
		submitError = error instanceof Error ? error.message : "Answers could not be sent. Try again.";
	} finally {
		submitting = false;
	}
}
</script>

<section class="question-request" id={`${mode === "trace" ? "question-trace" : "question-request"}-${request.id}`} data-question-request-id={request.id}>
	<div class="question-heading">
		<h4>{request.status === "open" ? "Waiting for your answers" : request.status === "answered" ? "Questions answered" : "Question request interrupted"}</h4>
		<p>{request.status === "open" ? "The active turn will continue here after you send the complete set." : "These questions are saved with this turn."}</p>
	</div>

	{#if request.status === "open" && mode === "interactive"}
	<form onsubmit={(event) => { event.preventDefault(); void submit(); }} novalidate>
		{#each request.questions as question, questionIndex (question.id)}
			{@const helpId = `question-help-${request.id}-${question.id}`}
			<fieldset data-question-index={questionIndex} data-unanswered={unanswered[questionIndex]} aria-describedby={helpId}>
				<legend>
					{#if request.questions.length > 1}<span>{questionIndex + 1}.</span>{/if}
					{question.question}
				</legend>
				<p id={helpId} class="selection-help">
					{question.selection === "single" ? "Choose one option or write another answer." : "Choose one or more options, or write another answer."}
				</p>
				{#if question.options.length > 0}
					<div class="options">
						{#each question.options as option (option.id)}
							<label class="option-row">
								<input
									type={question.selection === "single" ? "radio" : "checkbox"}
									name={`question-${request.id}-${question.id}`}
									checked={draft[questionIndex].selectedOptionIds.includes(option.id)}
									disabled={submitting}
									onchange={(event) => toggleOption(questionIndex, option.id, event.currentTarget.checked)}
								/>
								<span class="option-copy">
									<strong>{option.label}</strong>
									{#if option.details}<span>{option.details}</span>{/if}
								</span>
							</label>
						{/each}
						<div class="option-row option-other" class:is-selected={otherOpen[questionIndex]}>
							<label class="option-other-toggle">
								<input
									type={question.selection === "single" ? "radio" : "checkbox"}
									name={`question-${request.id}-${question.id}`}
									checked={otherOpen[questionIndex]}
									disabled={submitting}
									onchange={(event) => void toggleOther(questionIndex, event.currentTarget.checked)}
								/>
								<span class="option-copy">
									<strong>Other</strong>
									<span>Write another answer</span>
								</span>
							</label>
							{#if otherOpen[questionIndex]}
								<textarea
									id={`question-other-${request.id}-${question.id}`}
									class="option-other-input"
									rows="2"
									aria-label="Write another answer"
									placeholder="Write your answer…"
									value={draft[questionIndex].freeText}
									disabled={submitting}
									oninput={(event) => updateDraft(questionIndex, { freeText: event.currentTarget.value })}
								></textarea>
							{/if}
						</div>
					</div>
				{:else}
					<label class="text-field">
						<span>Write another answer</span>
						<textarea
							rows="2"
							value={draft[questionIndex].freeText}
							disabled={submitting}
							oninput={(event) => updateDraft(questionIndex, { freeText: event.currentTarget.value })}
						></textarea>
					</label>
				{/if}
				<details class="context-disclosure" bind:open={contextOpen[questionIndex]}>
					<summary>+ Add context <small>Optional</small></summary>
					<textarea
						rows="2"
						aria-label="Add context"
						value={draft[questionIndex].comment}
						disabled={submitting}
						oninput={(event) => updateDraft(questionIndex, { comment: event.currentTarget.value })}
					></textarea>
				</details>
			</fieldset>
		{/each}

		{#if submitError}<p class="submit-error" role="alert">{submitError}</p>{/if}
		<div class="submit-row">
			<div class="submit-primary">
				<button class="submit-button" type="submit" disabled={!canSubmit}>
					{submitting ? "Sending answers…" : "Send answers"}
				</button>
				{#if !canSubmit && !submitting}<p>Answer every question to continue.</p>{/if}
			</div>
			{#if secondaryAction}
				<div class="submit-secondary">{@render secondaryAction()}</div>
			{/if}
		</div>
	</form>
	{:else if request.status === "open"}
		<div class="trace-question-summary" role="status">
			<p>Waiting for an answer in the chronicle.</p>
			{#each request.questions as question (question.id)}
				<div>
					<strong>{question.question}</strong>
					{#if question.options.length > 0}
						<p>{question.options.map((option) => option.label).join(" · ")}</p>
					{/if}
				</div>
			{/each}
		</div>
	{:else}
		<div class="answer-summary" role="status">
			<p>{request.status === "answered" ? "Answers sent." : "This request can no longer be answered."}</p>
			{#each request.questions as question, index (question.id)}
				<div>
					<strong>{question.question}</strong>
					<p>{request.answers?.[index] ?? "Not answered"}</p>
				</div>
			{/each}
		</div>
		{#if secondaryAction}
			<div class="submit-secondary">{@render secondaryAction()}</div>
		{/if}
	{/if}
</section>

<style>
	.question-request { display: flex; flex-direction: column; gap: 18px; padding-top: 4px; }
	.question-heading { display: grid; gap: 4px; }
	.question-heading h4 { margin: 0 0 4px; font: 700 var(--type-title-sm)/1.25 var(--font-display); color: var(--chronicle-text); }
	.question-heading p, .submit-row p, .selection-help { margin: 0; max-width: 62ch; color: var(--chronicle-text-muted); font-size: var(--type-body); line-height: 1.5; }
	.submit-error { margin: 0; padding: 11px 12px; border: 1px solid var(--chronicle-danger-border); border-radius: 14px; background: var(--chronicle-danger-surface-soft); color: var(--chronicle-danger-text); font-size: var(--type-body); }
	form { display: flex; flex-direction: column; gap: 22px; }
	fieldset { min-width: 0; margin: 0; padding: 0 0 22px; border: 0; border-bottom: 1px solid var(--chronicle-border); }
	legend { padding: 0; color: var(--chronicle-text); font-size: var(--type-body); font-weight: 700; line-height: 1.45; }
	legend span { display: inline-block; min-width: 24px; color: var(--chronicle-accent); }
	.selection-help { margin-top: 5px; }
	.options { display: grid; gap: 8px; margin-top: 12px; }
	.option-row { display: grid; grid-template-columns: 22px 1fr; gap: 10px; min-height: 44px; align-items: start; padding: 10px 12px; border: 1px solid var(--chronicle-border); border-radius: 14px; background: var(--chronicle-card-surface); cursor: pointer; }
	.option-row.option-other { grid-template-columns: 1fr; cursor: default; }
	.option-other-toggle { display: grid; grid-template-columns: 22px 1fr; gap: 10px; align-items: start; cursor: pointer; }
	.option-other-input { margin-top: 2px; }
	.option-row:hover { border-color: color-mix(in srgb, var(--chronicle-accent) 42%, var(--chronicle-border)); }
	.option-row:has(input:checked) { border-color: color-mix(in srgb, var(--chronicle-accent) 55%, var(--chronicle-border)); background: color-mix(in srgb, white 88%, var(--chronicle-accent-soft) 12%); }
	.option-row input { width: 18px; height: 18px; margin: 2px 0 0; accent-color: var(--chronicle-accent); }
	.option-copy { display: flex; flex-direction: column; gap: 2px; line-height: 1.4; color: var(--chronicle-text); }
	.option-copy strong { font-size: var(--type-body); font-weight: 650; }
	.option-copy > span { font-size: var(--type-body); color: var(--chronicle-text-muted); }
	.text-field { display: flex; flex-direction: column; gap: 6px; margin-top: 12px; color: var(--chronicle-text); font-size: var(--type-body); font-weight: 650; }
	.context-disclosure { margin-top: 12px; }
	.context-disclosure summary { display: inline-flex; align-items: baseline; gap: 6px; min-height: 36px; padding: 6px 0; list-style: none; color: var(--chronicle-text-muted); font-size: var(--type-body-sm); font-weight: 560; cursor: pointer; }
	.context-disclosure summary::-webkit-details-marker { display: none; }
	.context-disclosure summary:hover { color: var(--chronicle-text); }
	.context-disclosure summary:focus-visible { outline: 2px solid var(--chronicle-accent); outline-offset: 2px; border-radius: 4px; }
	.context-disclosure summary small { color: var(--chronicle-text-faint); font-size: var(--type-caption); font-weight: 450; }
	.context-disclosure textarea { margin-top: var(--space-2xs); }
	textarea { width: 100%; box-sizing: border-box; resize: vertical; min-height: 52px; padding: 10px 12px; border: 1px solid var(--chronicle-border); border-radius: 14px; background: var(--chronicle-card-surface); color: var(--chronicle-text); font: inherit; line-height: 1.45; }
	textarea:focus-visible, input:focus-visible, button:focus-visible { outline: 2px solid var(--chronicle-accent); outline-offset: 2px; }
	.answer-summary, .trace-question-summary { display: grid; gap: 14px; color: var(--chronicle-text); }
	.answer-summary > p, .answer-summary div p, .trace-question-summary > p, .trace-question-summary div p { margin: 0; white-space: pre-wrap; font-size: var(--type-body); line-height: 1.5; color: var(--chronicle-text-muted); }
	.answer-summary div, .trace-question-summary div { display: grid; gap: 4px; }
	.submit-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
	.submit-primary { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
	.submit-secondary { margin-left: auto; display: flex; align-items: center; }
	.submit-button { min-height: 44px; padding: 0 18px; border: 1px solid transparent; border-radius: 999px; background: var(--chronicle-text); color: white; font: inherit; font-weight: 700; cursor: pointer; }
	.submit-button:disabled { cursor: default; border-color: var(--chronicle-border); background: var(--chronicle-panel-muted); color: var(--chronicle-text-faint); opacity: 1; }
	@media (max-width: 640px) {
		.submit-button { width: 100%; }
		.question-request, form { gap: var(--space-sm); }
		fieldset { padding-bottom: var(--space-sm); }
		.option-row { padding: var(--space-xs); }
		.text-field { margin-top: var(--space-xs); gap: var(--space-2xs); }
		.context-disclosure summary { min-height: 44px; }
		.submit-row { flex-direction: column; align-items: stretch; gap: var(--space-2xs); }
		.submit-primary { width: 100%; gap: var(--space-2xs); }
		.submit-secondary { margin-left: 0; width: 100%; }
		.submit-secondary :global(button) { width: 100%; }
		textarea { field-sizing: content; min-height: 48px; max-height: 10rem; padding-block: 6px; font-size: 1rem; }
	}
</style>
