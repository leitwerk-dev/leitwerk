<script lang="ts">
import type { ProcessActionSummary } from "@leitwerk-dev/protocol";
import ChronicleEntryHeader from "./ChronicleEntryHeader.svelte";
import ChronicleFailureMessage from "./ChronicleFailureMessage.svelte";
import RecoveryActionButtons from "./RecoveryActionButtons.svelte";

interface Props {
	anchorId: string;
	isFocused: boolean;
	title: string;
	summary: string;
	guidance?: string;
	technicalDetail?: string | null;
	recoveryActions?: readonly ProcessActionSummary[];
	actionBusyId?: string | null;
	actionError?: string | null;
	onRetry?: () => Promise<void> | void;
	onAction?: (action: ProcessActionSummary) => void;
	busy?: boolean;
	error?: string | null;
}

let {
	anchorId,
	isFocused,
	title,
	summary,
	guidance = "This process stopped before it produced a recoverable failed turn. Inspect the latest state, then retry or restart it when you are ready.",
	technicalDetail = null,
	recoveryActions = [],
	actionBusyId = null,
	actionError = null,
	onRetry,
	onAction,
	busy = false,
	error = null,
}: Props = $props();

const controlsBusy = $derived(busy || actionBusyId !== null);
</script>

<section id={anchorId} class="process-error-section" class:is-focused={isFocused} data-anchor-id={anchorId} data-focused={isFocused ? "true" : "false"} data-section="current-process-error" tabindex="-1">
 <ChronicleEntryHeader {title} kind="system" failed />
 <ChronicleFailureMessage {summary} {technicalDetail} />
 <p class="process-error-guidance">{guidance}</p>
 {#if onRetry || recoveryActions.length > 0}
  <div class="process-error-actions" role="group" aria-label="Recovery actions">
   {#if onRetry}
    <button type="button" class="secondary-button" data-action="retry-waiting-condition" disabled={controlsBusy} onclick={() => onRetry?.()}>
     {busy ? "Retrying…" : "Retry condition"}
    </button>
   {/if}
   <RecoveryActionButtons
    actions={recoveryActions}
    disabled={controlsBusy}
    {actionBusyId}
    {onAction}
   />
  </div>
 {/if}
 {#if error}<p class="process-error-retry" role="alert">{error}</p>{/if}
 {#if actionError}<p class="process-error-retry" role="alert">{actionError}</p>{/if}
</section>

<style>
 .process-error-section { display: flex; flex-direction: column; gap: 12px; min-width: 0; padding: 14px; border: 1px solid color-mix(in srgb, var(--chronicle-danger) 50%, var(--chronicle-border)); border-radius: 10px; background: color-mix(in srgb, var(--chronicle-danger) 2%, var(--chronicle-card-surface)); scroll-margin-top: 28px; }
 .process-error-guidance { margin: 0; color: var(--chronicle-text-muted); font-size: var(--type-body-sm); line-height: 1.55; }
 .process-error-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
 .process-error-retry { margin: 0; color: var(--chronicle-danger); }
 @media (max-width: 540px) { .process-error-section { padding: 10px; } }
</style>
