<script lang="ts">
import type { UiLauncherSummary } from "@leitwerk-dev/protocol/http-contracts";
import PageHeader from "../components/PageHeader.svelte";
import ProcessCard from "./ProcessCard.svelte";

interface Props {
	launchers: UiLauncherSummary[];
	draftIds?: ReadonlySet<string>;
	loading?: boolean;
	error?: string | null;
	unavailableLauncherId?: string | null;
	onRetry: () => void;
	onSelect: (launcherId: string) => void;
}

let {
	launchers: catalog,
	draftIds,
	loading = false,
	error = null,
	unavailableLauncherId = null,
	onRetry,
	onSelect,
}: Props = $props();

let activeLauncherId = $state<string | null>(null);
let query = $state("");
const launchers = $derived.by(() => {
	const terms = query.toLowerCase().trim().split(/\s+/);
	if (!terms[0]) return catalog;
	return catalog.filter((launcher) => {
		const text = [
			launcher.label,
			launcher.description,
			launcher.card.title,
			launcher.card.description,
			...launcher.launchConfigSchema.fields.map((field) => field.checkbox?.label ?? field.label),
			...(launcher.processFlow?.nodes.map((node) => node.description) ?? []),
		]
			.join(" ")
			.toLowerCase();
		return terms.every((term) => text.includes(term));
	});
});

function handleSearchKeydown(event: KeyboardEvent) {
	if (event.isComposing || !launchers.length) return;
	if (event.key === "ArrowDown") {
		event.preventDefault();
		focusIndex(0);
	} else if (event.key === "Enter" && launchers.length === 1) {
		event.preventDefault();
		onSelect(launchers[0].id);
	}
}

$effect(() => {
	if (launchers.length === 0) {
		activeLauncherId = null;
		return;
	}
	if (!activeLauncherId || !launchers.some((launcher) => launcher.id === activeLauncherId)) {
		activeLauncherId = launchers[0]?.id ?? null;
	}
});

function focusCard(launcherId: string) {
	queueMicrotask(() => {
		const card = Array.from(document.querySelectorAll<HTMLElement>("[data-process-card-id]")).find(
			(candidate) => candidate.dataset.processCardId === launcherId,
		);
		card?.focus();
	});
}

/**
 * Number of columns the responsive grid is currently showing. Read from the
 * rendered `grid-template-columns` track list so vertical arrow movement steps
 * by a full row regardless of how many columns the viewport fits.
 */
function getColumnCount(): number {
	const grid = document.querySelector<HTMLElement>('[data-section="launcher-list"]');
	if (!grid) {
		return 1;
	}
	const tracks = getComputedStyle(grid)
		.gridTemplateColumns.split(" ")
		.filter((track) => track.trim().length > 0);
	return Math.max(1, tracks.length);
}

function focusIndex(index: number) {
	if (launchers.length === 0) {
		return;
	}
	const clamped = Math.max(0, Math.min(launchers.length - 1, index));
	const nextLauncherId = launchers[clamped]?.id;
	if (!nextLauncherId) {
		return;
	}
	activeLauncherId = nextLauncherId;
	focusCard(nextLauncherId);
}

function currentIndex(): number {
	const index = launchers.findIndex((launcher) => launcher.id === activeLauncherId);
	return index >= 0 ? index : 0;
}

function handleGalleryKeydown(event: KeyboardEvent) {
	if (event.defaultPrevented || launchers.length === 0) {
		return;
	}
	switch (event.key) {
		case "ArrowRight":
			event.preventDefault();
			focusIndex(currentIndex() + 1);
			return;
		case "ArrowLeft":
			event.preventDefault();
			focusIndex(currentIndex() - 1);
			return;
		case "ArrowDown":
			event.preventDefault();
			focusIndex(currentIndex() + getColumnCount());
			return;
		case "ArrowUp":
			event.preventDefault();
			focusIndex(currentIndex() - getColumnCount());
			return;
		case "Home":
			event.preventDefault();
			focusIndex(0);
			return;
		case "End":
			event.preventDefault();
			focusIndex(launchers.length - 1);
	}
}
</script>

<section class="process-gallery" data-section="process-gallery" aria-labelledby="process-gallery-title">
	<PageHeader
		title="Start a process"
		titleId="process-gallery-title"
		subtitle="Choose a process type to configure a run."
	/>

	{#if unavailableLauncherId}
		<div class="notice" role="status" data-state="launcher-unavailable">
			That process isn't available. Choose another process type to continue.
		</div>
	{/if}

	{#if loading && catalog.length === 0}
		<div class="gallery-state">Loading the process types you can launch…</div>
	{:else if error && catalog.length === 0}
		<div class="gallery-state gallery-error">
			<div>
				<p class="state-title">We couldn't load the available process types.</p>
				<p>{error}</p>
			</div>
			<button type="button" class="secondary-button" data-pressable="true" onclick={onRetry}>
				Retry
			</button>
		</div>
	{:else if catalog.length === 0}
		<div class="gallery-state">
			<p class="state-title">No process types are available yet.</p>
			<p>Check your configured extensions or start the server components that expose launchers.</p>
		</div>
	{:else}
		{#if error}
			<p class="gallery-refresh-error" role="status">
				We couldn't refresh the launcher list — showing the last process list we loaded.
			</p>
		{/if}
		<div class="type-search">
			<input id="process-type-search" type="search" aria-label="Search process types"
				placeholder="Search by task, repository or outcome" bind:value={query}
				onkeydown={handleSearchKeydown} />
			<span role="status">{launchers.length} of {catalog.length} process types</span>
		</div>
		<ul class="card-grid" data-section="launcher-list">
			{#each launchers as launcher (launcher.id)}
				<li>
					<ProcessCard
						{launcher}
						hasDraft={draftIds?.has(launcher.id)}
						tabindexValue={launcher.id === activeLauncherId ? 0 : -1}
						onKeydown={handleGalleryKeydown}
						onSelect={(launcherId) => {
							activeLauncherId = launcherId;
							onSelect(launcherId);
						}}
					/>
				</li>
			{:else}
				<li class="gallery-state">No matching process types. <button class="secondary-button" type="button" onclick={() => {
					query = "";
					document.getElementById("process-type-search")?.focus();
				}}>Clear search</button></li>
			{/each}
		</ul>
	{/if}
</section>

<style>
	.process-gallery {
		display: flex;
		flex-direction: column;
		gap: var(--space-md);
		min-height: 0;
		padding: var(--space-2xs) 2px var(--space-xl);
	}

	.type-search {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 8px 16px;
		color: var(--chronicle-text-muted);
		font-size: var(--type-body-sm);
	}
	.type-search input {
		flex: 1 1 22rem;
		min-width: 0;
		max-width: 36rem;
		min-height: 44px;
		padding: 8px 12px;
		border: 1px solid var(--chronicle-border-strong);
		border-radius: 10px;
		color: var(--chronicle-text);
		background: var(--chronicle-card-surface);
		font: inherit;
		font-size: 1rem;
	}

	.gallery-state p {
		margin: 0;
		font-size: 1rem;
		line-height: 1.62;
		color: var(--chronicle-text-muted);
	}

	.card-grid {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(min(100%, 300px), 1fr));
		gap: var(--space-md);
		padding: 0;
		margin: 0;
		list-style: none;
	}

	.card-grid li {
		min-width: 0;
	}

	.notice,
	.gallery-state,
	.gallery-refresh-error {
		padding: 16px 18px;
		border: 1px solid color-mix(in srgb, var(--chronicle-border) 86%, white 14%);
		border-radius: 18px;
		background: var(--chronicle-panel-muted);
	}

	.notice {
		border-color: color-mix(in srgb, var(--chronicle-accent) 28%, var(--chronicle-border) 72%);
		background: color-mix(in srgb, var(--chronicle-accent) 8%, var(--chronicle-panel-muted) 92%);
		color: var(--chronicle-text);
	}

	.gallery-error,
	.gallery-refresh-error {
		background: color-mix(in srgb, white 92%, var(--chronicle-danger) 8%);
		border-color: color-mix(in srgb, var(--chronicle-danger) 32%, var(--chronicle-border) 68%);
	}

	.gallery-error {
		display: grid;
		gap: 12px;
	}

	.gallery-refresh-error {
		margin: 0;
		font-size: 0.875rem;
		line-height: 1.55;
		color: var(--chronicle-danger-text);
	}

	.state-title {
		margin: 0 0 4px;
		font-size: 0.95rem;
		line-height: 1.35;
		font-weight: 620;
		color: var(--chronicle-text);
	}

	.secondary-button {
		align-self: flex-start;
		min-height: 44px;
		padding: 0 16px;
		border-radius: 999px;
		border: 1px solid color-mix(in srgb, var(--chronicle-border-strong) 84%, white 16%);
		background: color-mix(in srgb, var(--chronicle-card-surface) 94%, white 6%);
		color: var(--chronicle-text);
		cursor: pointer;
	}

	.secondary-button:hover {
		transform: translateY(-1px);
		border-color: color-mix(in srgb, var(--chronicle-accent) 24%, var(--chronicle-border-strong) 76%);
	}
</style>
