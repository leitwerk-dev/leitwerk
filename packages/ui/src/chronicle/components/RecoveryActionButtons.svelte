<script lang="ts">
import type { ProcessActionSummary } from "@leitwerk-dev/protocol";

interface Props {
	actions: readonly ProcessActionSummary[];
	disabled?: boolean;
	actionBusyId?: string | null;
	onAction?: (action: ProcessActionSummary) => void;
}

let { actions, disabled = false, actionBusyId = null, onAction }: Props = $props();

let confirmingActionId = $state<string | null>(null);

$effect(() => {
	if (
		actionBusyId !== null ||
		(confirmingActionId !== null && !actions.some((action) => action.id === confirmingActionId))
	) {
		confirmingActionId = null;
	}
});

function handleActionClick(action: ProcessActionSummary) {
	if (action.destructive) {
		confirmingActionId = action.id;
		return;
	}
	onAction?.(action);
}

function confirmAction(action: ProcessActionSummary) {
	confirmingActionId = null;
	onAction?.(action);
}
</script>

{#each actions as action (action.id)}
	{#if confirmingActionId === action.id}
		<div class="destructive-confirm" role="group" aria-label={`Confirm ${action.label}`}>
			{#if action.description}
				<span class="confirm-description">{action.description}</span>
			{/if}
			<button
				type="button"
				class="recovery-pill is-destructive"
				data-action={`${action.id}-confirm`}
				data-pressable="true"
				disabled={disabled}
				onclick={() => confirmAction(action)}
			>
				{actionBusyId === action.id ? `${action.label}…` : `Confirm ${action.label}`}
			</button>
			<button
				type="button"
				class="recovery-pill"
				data-action={`${action.id}-cancel`}
				data-pressable="true"
				disabled={disabled}
				onclick={() => (confirmingActionId = null)}
			>
				Cancel
			</button>
		</div>
	{:else}
		<button
			type="button"
			class="recovery-pill"
			class:is-destructive={action.destructive}
			data-action={action.id}
			data-pressable="true"
			title={action.description ?? undefined}
			disabled={disabled}
			onclick={() => handleActionClick(action)}
		>
			{actionBusyId === action.id ? `${action.label}…` : action.label}
		</button>
	{/if}
{/each}

<style>
	.destructive-confirm {
		display: inline-flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 8px;
	}

	.confirm-description {
		font-size: var(--type-caption);
		color: var(--chronicle-text-muted);
	}

	.recovery-pill {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		gap: 16px;
		min-height: 44px;
		padding: 8px 20px;
		border: 1px solid var(--chronicle-border-strong);
		border-radius: 999px;
		background: var(--chronicle-card-surface);
		color: var(--chronicle-text);
		font: inherit;
		font-size: var(--type-body-sm);
		font-weight: 650;
		white-space: nowrap;
		cursor: pointer;
	}

	.recovery-pill:hover:not(:disabled) {
		background: var(--chronicle-panel-muted);
		border-color: var(--chronicle-text-muted);
	}

	.recovery-pill.is-destructive {
		color: var(--chronicle-danger-text);
		border-color: color-mix(in srgb, var(--chronicle-danger) 50%, var(--chronicle-border));
	}

	.recovery-pill:focus-visible {
		outline: 2px solid var(--chronicle-accent);
		outline-offset: 3px;
	}

	.recovery-pill:disabled {
		opacity: 0.6;
		cursor: default;
	}

	@media (max-width: 540px) {
		.recovery-pill {
			flex: 1;
			padding-inline: 12px;
			gap: 8px;
		}
	}
</style>
