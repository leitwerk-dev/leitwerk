<script lang="ts">
import type { UiLauncherSummary } from "@leitwerk-dev/protocol/http-contracts";
import LauncherReadinessNotice from "../components/LauncherReadinessNotice.svelte";
import ProcessFlowDiagram from "./ProcessFlowDiagram.svelte";

interface Props {
	launcher: UiLauncherSummary;
	hasDraft?: boolean;
	tabindexValue?: number;
	onSelect: (launcherId: string) => void;
	onKeydown?: (event: KeyboardEvent) => void;
}

let { launcher, hasDraft = false, tabindexValue = 0, onSelect, onKeydown }: Props = $props();

const title = $derived(launcher.card.title ?? launcher.label);
const description = $derived(launcher.card.description ?? launcher.description);
</script>

<button
	type="button"
	class="process-card"
	data-process-card-id={launcher.id}
	data-launcher-id={launcher.id}
	data-pressable="true"
	tabindex={tabindexValue}
	onclick={() => onSelect(launcher.id)}
	onkeydown={onKeydown}
>
	<span class="card-main">
		<span class="card-title">{title}</span>
		{#if hasDraft}<span class="draft">Resume draft</span>{/if}
		<span class="card-description">{description}</span>
		{#if launcher.readiness && launcher.readiness.status !== "ready"}
			<LauncherReadinessNotice readiness={launcher.readiness} />
		{/if}
	</span>
	<span class="card-flow" aria-hidden="true">
		<ProcessFlowDiagram {launcher} compact={true} />
	</span>
</button>

<style>
	.process-card {
		display: grid;
		grid-template-rows: auto 1fr;
		gap: var(--space-md);
		width: 100%;
		height: 100%;
		min-height: 184px;
		padding: 18px;
		border: 1px solid color-mix(in srgb, var(--chronicle-border) 78%, transparent 22%);
		border-radius: 14px;
		background: var(--chronicle-card-surface);
		color: inherit;
		font: inherit;
		text-align: left;
		cursor: pointer;
		transition:
			transform 140ms ease,
			border-color 140ms ease,
			box-shadow 140ms ease;
	}

	.process-card:hover,
	.process-card:focus-visible {
		background: var(--chronicle-panel-muted);
		border-color: var(--chronicle-accent);
	}

	.process-card:focus-visible {
		outline: 2px solid var(--chronicle-accent);
		outline-offset: 3px;
	}

	.draft { color: var(--chronicle-accent); font-size: var(--type-body-sm); font-weight: 650; }

	.card-main {
		display: grid;
		gap: var(--space-sm);
	}

	.card-title {
		font-family: var(--font-display);
		font-size: var(--type-title-sm);
		font-weight: 680;
		line-height: 1.08;
		color: var(--chronicle-text);
	}

	.card-description {
		font-size: var(--type-body);
		line-height: 1.45;
		color: color-mix(in srgb, var(--chronicle-text-muted) 90%, var(--chronicle-text) 10%);
	}

	.card-flow {
		align-self: end;
		min-width: 0;
	}

</style>
