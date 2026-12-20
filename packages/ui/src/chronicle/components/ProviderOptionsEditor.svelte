<script lang="ts">
import type { ModelProviderOptionsResponseBody } from "@leitwerk-dev/protocol";
import { fetchModelProviderOptions } from "../../lib/api.js";
import { LatestRequest } from "../../lib/latest-request.svelte.js";

interface Props {
	instanceId: string;
	modelProfileId: string | null;
	disabled?: boolean;
	onChange: (values: Readonly<Record<string, string>> | undefined) => void;
}

let { instanceId, modelProfileId, disabled = false, onChange }: Props = $props();

let catalog = $state.raw<ModelProviderOptionsResponseBody | null>(null);
let values = $state<Record<string, string>>({});
let details: HTMLDetailsElement | undefined = $state();
const request = new LatestRequest("Couldn't load provider options");

function load(profileId: string) {
	void request.run(async (isCurrent) => {
		const result = await fetchModelProviderOptions(instanceId, profileId);
		if (!isCurrent() || modelProfileId !== profileId) return;
		catalog = result;
		const defaults: Record<string, string> = {};
		for (const { id, defaultValue } of result.fields)
			if (defaultValue !== null) defaults[id] = defaultValue;
		values = defaults;
	});
}

function setValue(fieldId: string, value: string, required: boolean) {
	const next = { ...values };
	if (value === "" && !required) delete next[fieldId];
	else next[fieldId] = value;
	values = next;
	onChange({ ...next });
}

function handleToggle() {
	if (details?.open && modelProfileId && !catalog) load(modelProfileId);
}

$effect(() => {
	const profileId = modelProfileId;
	catalog = null;
	values = {};
	onChange(undefined);
	if (profileId && details?.open) load(profileId);
	return () => request.invalidate();
});
</script>

{#if modelProfileId}
	<details bind:this={details} class="provider-options" data-section="provider-options" ontoggle={handleToggle}>
		<summary>Advanced provider options</summary>
		{#if request.loading}
			<p class="muted">Loading current provider options…</p>
		{:else if request.error}
			<p class="error" role="alert">{request.error}</p>
		{:else if catalog && catalog.fields.length === 0}
			<p class="muted">This provider has no per-start options.</p>
		{:else if catalog}
			{#if catalog.choicesUnavailableReason}
				<p class="muted">{catalog.choicesUnavailableReason}. You can still enter a value.</p>
			{/if}
			<div class="fields">
				{#each catalog.fields as field (field.id)}
					<label>
						<span>{field.label}{field.required ? " (required)" : ""}</span>
						<input
							list={field.choices.length > 0 ? `provider-options-${catalog.modelProfileId}-${field.id}` : undefined}
							value={values[field.id] ?? ""}
							required={field.required}
							minlength={field.minLength ?? undefined}
							maxlength={field.maxLength ?? undefined}
							{disabled}
							oninput={(event) =>
								setValue(field.id, event.currentTarget.value, field.required)}
						/>
						{#if field.choices.length > 0}
							<datalist id={`provider-options-${catalog.modelProfileId}-${field.id}`}>
								{#each field.choices as choice (choice.value)}
									<option value={choice.value}>{choice.label}</option>
								{/each}
							</datalist>
						{/if}
					</label>
				{/each}
			</div>
			<p class="muted">Suggestions are advisory; another structurally valid value is allowed.</p>
		{/if}
	</details>
{/if}

<style>
	.provider-options {
		width: 100%;
		border: 1px solid var(--chronicle-border);
		border-radius: 10px;
		padding: 10px 12px;
	}

	summary {
		cursor: pointer;
		font-weight: 700;
	}

	.fields {
		display: grid;
		gap: 10px;
		margin-top: 12px;
	}

	label {
		display: grid;
		gap: 6px;
	}

	input {
		border: 1px solid var(--chronicle-border);
		border-radius: var(--radius-sm);
		padding: 9px 10px;
		background: var(--chronicle-card-surface);
		color: inherit;
	}

	.muted,
	.error {
		margin: 10px 0 0;
		font-size: var(--type-body-sm);
	}

	.muted {
		color: var(--chronicle-text-muted);
	}

	.error {
		color: var(--chronicle-danger);
	}
</style>
