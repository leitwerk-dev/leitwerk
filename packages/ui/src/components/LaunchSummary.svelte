<script lang="ts">
interface Props {
	items: readonly { fieldId: string; label: string; value: string; attention?: boolean }[];
	onEdit: (fieldId: string) => void;
}

let { items, onEdit }: Props = $props();
</script>

<section aria-label="Launch summary" class="launch-summary">
	<h2>Launch summary</h2>
	<dl>
		{#each items as item (item.fieldId)}
			<div class:attention={item.attention}>
				<dt>
					<button type="button" aria-label={`Edit ${item.label}`} onclick={() => onEdit(item.fieldId)}>
						{item.label}
						<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
							stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
							<path d="M13.5 6.5l4 4M4 20l5-1 12-12a2.83 2.83 0 00-4-4L5 15z" />
						</svg>
					</button>
				</dt>
				<dd>
					{#if item.value.length > 200}
						{item.value.slice(0, 130)}… <details><summary>Read full text</summary>{item.value}</details>
					{:else}
						{item.value}
					{/if}
				</dd>
			</div>
		{/each}
	</dl>
</section>

<style>
	h2, dl, dd { margin: 0; }
	h2 { font-size: 1.06rem; font-weight: 690; }
	dl { display: grid; gap: 6px; margin-top: 10px; }
	dl > div { min-width: 0; }
	button {
		display: inline-flex;
		align-items: center;
		min-width: 44px;
		min-height: 44px;
		gap: 6px;
		padding: 0;
		text-align: left;
		color: var(--chronicle-text-muted);
		background: transparent;
		border: none;
		font: inherit;
		font-weight: 600;
		font-size: var(--type-body-sm);
		cursor: pointer;
	}
	svg { flex-shrink: 0; }
	button:hover, button:focus-visible { color: var(--chronicle-accent); text-decoration: underline; }
	dd {
		font-size: var(--type-body);
		line-height: 1.42;
		color: var(--chronicle-text);
		white-space: pre-line;
		overflow-wrap: anywhere;
	}
	.attention dd { color: var(--chronicle-attention); font-weight: 600; }
	summary { min-height: 44px; line-height: 44px; cursor: pointer; font-size: var(--type-body-sm); color: var(--chronicle-accent); }
</style>
