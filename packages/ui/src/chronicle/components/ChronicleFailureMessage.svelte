<script lang="ts">
let { summary, technicalDetail = null }: { summary: string; technicalDetail?: string | null } =
	$props();

const heartbeat = $derived(
	/worker heartbeat stale for \S+ after (\d+)ms/i.exec(technicalDetail || summary),
);
const message = $derived(
	heartbeat
		? `Worker stopped responding. No heartbeat was received for ${Number(heartbeat[1]) / 1000} seconds.`
		: summary.split(/\n\s*\n|\n/)[0].slice(0, 280),
);
const detail = $derived(technicalDetail || (heartbeat || message !== summary ? summary : null));
</script>

<div class="failure-message" data-section="failure-message">
	<svg class="failure-icon" width="30" height="30" viewBox="0 0 30 30" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><circle cx="15" cy="15" r="13" /><path d="m11 11 8 8m0-8-8 8" /></svg>
	<div class="failure-copy">
		<h4>Failed</h4>
		<p>{message}</p>
		{#if detail}
			<details class="failure-detail">
				<summary>
					Technical details
					<svg class="detail-chevron" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>
				</summary>
				<pre>{detail}</pre>
			</details>
		{/if}
	</div>
</div>

<style>
	.failure-message { display: grid; grid-template-columns: 30px minmax(0, 1fr); align-items: start; gap: 12px; padding: 14px; border: 0; border-radius: 8px; background: color-mix(in srgb, var(--chronicle-danger) 5%, var(--chronicle-card-surface)); }
	.failure-icon { color: var(--chronicle-danger); }
	.failure-copy { min-width: 0; }
	h4 { margin: 0 0 4px; color: var(--chronicle-danger-text); font-size: var(--type-body-lg); line-height: 1.4; font-weight: 650; }
	p { margin: 0; max-width: 62ch; color: var(--chronicle-text); font-size: var(--type-body-sm); line-height: 1.6; overflow-wrap: anywhere; text-wrap: pretty; }
	.failure-detail { margin-top: 12px; color: var(--chronicle-text-muted); font-size: var(--type-caption); }
	summary { display: inline-flex; align-items: center; gap: 6px; width: fit-content; cursor: pointer; font-weight: 600; list-style: none; }
	summary::-webkit-details-marker { display: none; }
	.detail-chevron { flex-shrink: 0; transition: transform var(--duration-fast) var(--ease-out-quart); }
	.failure-detail[open] .detail-chevron { transform: rotate(180deg); }
	summary:focus-visible { outline: 2px solid var(--chronicle-accent); outline-offset: 3px; border-radius: 4px; }
	pre { margin: 8px 0 0; padding: 10px; border-radius: 6px; background: var(--chronicle-panel-muted); color: var(--chronicle-text); font-family: var(--font-mono, monospace); font-size: var(--type-caption); line-height: 1.5; white-space: pre-wrap; overflow-wrap: anywhere; }
	@media (max-width: 540px) { .failure-message { grid-template-columns: 24px minmax(0, 1fr); padding: 10px; gap: 8px; } .failure-icon { width: 24px; height: 24px; } }
</style>
