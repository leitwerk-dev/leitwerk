<script lang="ts">
import { type ActionConfirmation, actionConfirmationTitle } from "../lib/action-bindings.js";

let { confirmation }: { confirmation: ActionConfirmation } = $props();
</script>

<div class="confirmation" data-section="action-confirmation">
	<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="m8 12 3 3 5-6"/></svg>
	<div>
		<strong>{actionConfirmationTitle(confirmation)}</strong>
		{#if confirmation.warning}<p>{confirmation.warning}</p>{/if}
	</div>
</div>

<style>
	.confirmation {
		display: flex;
		align-items: flex-start;
		gap: var(--space-sm);
		padding: var(--space-sm) var(--space-md);
		border: 1px solid color-mix(in srgb, var(--chronicle-success) 28%, var(--chronicle-border));
		border-radius: 10px;
		background: var(--chronicle-success-surface);
		color: color-mix(in srgb, var(--chronicle-success) 82%, var(--chronicle-text) 18%);
		font-size: var(--type-body-sm);
		line-height: 1.5;
	}

	svg { flex-shrink: 0; }
	p { margin: 0; overflow-wrap: anywhere; }
</style>
