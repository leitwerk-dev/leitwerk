<script lang="ts">
let {
	actionLabel,
	disabled,
	onclick,
	panelId,
	expanded,
	variant = "primary",
}: {
	actionLabel: string;
	disabled: boolean;
	onclick: () => void;
	panelId?: string;
	expanded?: boolean;
	variant?: "primary" | "secondary";
} = $props();
const label = $derived(`Options for ${actionLabel}`);
</script>

<button
	type="button" class="ui-button" data-variant={variant === "primary" ? "primary" : undefined} data-size="icon"
	id={panelId ? `${panelId}-toggle` : undefined}
	aria-label={label} title={label} aria-controls={panelId} aria-expanded={expanded}
	{disabled} {onclick}
>
	<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
		<path d="m6 9 6 6 6-6" />
	</svg>
</button>

<style>
	.ui-button[data-size="icon"] {
		border-radius: 0 999px 999px 0;
		border-inline-start-color: var(--chronicle-border);
	}
	.ui-button[data-size="icon"][data-variant="primary"] {
		border-inline-start-color: var(--chronicle-border-strong);
	}
	button[aria-expanded="true"] svg { transform: rotate(180deg); }
</style>
