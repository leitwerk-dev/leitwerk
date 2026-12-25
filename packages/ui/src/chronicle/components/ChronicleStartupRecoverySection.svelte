<script lang="ts">
import type {
	ModelProfileOptionSummary,
	ProcessActionSummary,
	StartupRecoverySummary,
} from "@leitwerk-dev/protocol";
import { recoveryModelSelection } from "../lib/recovery-model.js";
import ChronicleEntryHeader from "./ChronicleEntryHeader.svelte";
import ChronicleFailureMessage from "./ChronicleFailureMessage.svelte";
import RecoveryModelControl from "./RecoveryModelControl.svelte";

interface Props {
	recovery: StartupRecoverySummary;
	instanceId: string;
	modelProfiles?: readonly ModelProfileOptionSummary[];
	defaultModelProfileId?: string | null;
	inheritedModelProfileId?: string | null;
	busy?: boolean;
	error?: string | null;
	recoveryActions?: readonly ProcessActionSummary[];
	actionBusyId?: string | null;
	actionError?: string | null;
	onRetry: (
		startRecordId: string,
		nextTurnModelProfileId?: string | null,
		providerOptions?: Readonly<Record<string, string>>,
	) => void;
	onAction?: (action: ProcessActionSummary) => void;
}

let {
	recovery,
	instanceId,
	modelProfiles = [],
	defaultModelProfileId = null,
	inheritedModelProfileId = null,
	busy = false,
	error = null,
	recoveryActions = [],
	actionBusyId = null,
	actionError = null,
	onRetry,
	onAction,
}: Props = $props();

const controlsBusy = $derived(busy || actionBusyId !== null);

let modelProfileDraft = $state<string | null | undefined>(undefined);
let providerOptionsDraft = $state<Record<string, string> | undefined>(undefined);
const selectedModelUsable = $derived(
	recoveryModelSelection(
		modelProfiles,
		modelProfileDraft,
		defaultModelProfileId,
		inheritedModelProfileId,
	).usable,
);
</script>

<section class="startup-recovery" data-section="startup-recovery" tabindex="-1">
	<ChronicleEntryHeader title={recovery.title} kind="system" failed />
	<ChronicleFailureMessage summary={recovery.summary} technicalDetail={recovery.technicalDetail} />
	{#if recovery.guidance}<p class="guidance">{recovery.guidance}</p>{/if}
	{#if recovery.automaticRetry}
		<p class="guidance" data-field="startup-retry-policy">
			{recovery.automaticRetry.reason} Starts: {recovery.automaticRetry.starts}/{recovery.automaticRetry.maxStarts}.
			{#if recovery.automaticRetry.nextRetryAt}
				Next automatic retry: <time datetime={recovery.automaticRetry.nextRetryAt}>{new Date(recovery.automaticRetry.nextRetryAt).toLocaleTimeString()}</time>.
			{/if}
		</p>
	{/if}
	<RecoveryModelControl
		{instanceId}
		{modelProfiles}
		defaultModelProfileId={defaultModelProfileId ?? null}
    {inheritedModelProfileId}
		disabled={busy}
		selectId={`startup-model-${recovery.startRecordId}`}
		selectLabel="Model"
		selectDataField="startup-recovery-model"
		onModelChange={(profileId) => {
			modelProfileDraft = profileId;
		}}
		onProviderOptionsChange={(values) => (providerOptionsDraft = values ? { ...values } : undefined)}
	/>
	<div class="startup-recovery-actions" role="group" aria-label="Recovery actions">
		<button
			type="button"
			data-action="retry-startup"
			data-start-record-id={recovery.startRecordId}
			disabled={controlsBusy || !selectedModelUsable || (recovery.action === "choose_model" && !(modelProfileDraft ?? inheritedModelProfileId ?? defaultModelProfileId))}
			onclick={() =>
				onRetry(recovery.startRecordId, modelProfileDraft, providerOptionsDraft)}
		>
			{busy
				? "Retrying…"
				: recovery.action === "choose_model"
					? "Choose model and retry startup"
					: "Retry startup"}
		</button>
		{#each recoveryActions as action (action.id)}
			<button
				type="button"
				class="recovery-pill"
				class:is-destructive={action.destructive}
				data-action={action.id}
				data-pressable="true"
				title={action.description ?? undefined}
				disabled={controlsBusy}
				onclick={() => onAction?.(action)}
			>
				{actionBusyId === action.id ? `${action.label}…` : action.label}
			</button>
		{/each}
	</div>
	{#if error}<p class="error" role="alert">{error}</p>{/if}
	{#if actionError}<p class="error" role="alert">{actionError}</p>{/if}
</section>

<style>
	.startup-recovery {
		display: flex;
		flex-direction: column;
		gap: 10px;
		padding: 14px;
		border: 1px solid color-mix(in srgb, var(--chronicle-danger) 34%, var(--chronicle-border));
		border-radius: 10px;
		background: color-mix(in srgb, var(--chronicle-danger) 2%, var(--chronicle-card-surface));
	}

	p {
		margin: 0;
	}

	.guidance {
		font-size: var(--type-body-sm);
		line-height: 1.55;
		color: var(--chronicle-text-muted);
	}

	.startup-recovery-actions {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 10px;
	}

	button {
		border: 1px solid var(--chronicle-border);
		border-radius: 10px;
		padding: 10px 12px;
		background: var(--chronicle-card-surface);
		color: inherit;
		font-weight: 700;
		cursor: pointer;
	}

	.recovery-pill {
		min-height: 44px;
		padding: 8px 20px;
		border: 1px solid var(--chronicle-border-strong);
		border-radius: 999px;
		font-size: var(--type-body-sm);
		font-weight: 650;
		white-space: nowrap;
	}

	.recovery-pill:hover:not(:disabled) {
		background: var(--chronicle-panel-muted);
		border-color: var(--chronicle-text-muted);
	}

	.recovery-pill.is-destructive {
		color: var(--chronicle-danger-text);
		border-color: color-mix(in srgb, var(--chronicle-danger) 50%, var(--chronicle-border));
	}

	button:disabled {
		cursor: not-allowed;
		opacity: 0.58;
	}


	.error {
		color: var(--chronicle-danger);
	}
</style>
