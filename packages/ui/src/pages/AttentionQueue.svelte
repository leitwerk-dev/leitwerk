<script lang="ts">
import type { ProcessBrowseResponseBody } from "@leitwerk-dev/protocol/http-contracts";
import type { DashboardLoadState } from "../lib/dashboard-refresh.js";
import { formatLocalDateTime24Hour, formatRelativeTime, formatStatus } from "../lib/format.js";
import { buildProcessBrowserItems, type ProcessBrowserItem } from "../lib/process-browser.js";
import {
	buildFutureLaunchPath,
	buildProcessesPath,
	buildProcessPath,
	followLink,
} from "../lib/router.svelte.js";

let {
	snapshot,
	retry,
}: { snapshot: DashboardLoadState<ProcessBrowseResponseBody>; retry: () => void } = $props();
const counts = $derived(snapshot.data?.facets.statusCounts);
const items = $derived(buildProcessBrowserItems(snapshot.data?.items ?? []));
const attentionPath = buildProcessesPath("needs_attention");
const waitingPath = buildProcessesPath("waiting_on_others");
const allPath = buildProcessesPath("all");

function destination(item: ProcessBrowserItem) {
	return item.kind === "future" && item.futureExecutionId
		? buildFutureLaunchPath(item.futureExecutionId)
		: buildProcessPath(item.instanceId ?? item.id);
}
</script>

<section class="queue" aria-labelledby="needs-attention">
	<header>
		<h2 id="needs-attention">Needs attention {#if counts}<span>{counts.needs_attention}</span>{/if}</h2>
		<nav aria-label="Process lists">
			<a href={waitingPath} onclick={(event) => followLink(event, waitingPath)}>Waiting on others {#if counts}<span>{counts.waiting_on_others}</span>{/if}</a>
			<a href={allPath} onclick={(event) => followLink(event, allPath)}>All processes {#if counts}<span>{counts.all}</span>{/if}</a>
		</nav>
	</header>

	{#if snapshot.error}
		<p role="alert">{snapshot.error} {snapshot.data ? "Showing the last loaded list." : ""}
			<button class="ui-button" type="button" onclick={retry}>Retry list</button>
		</p>
	{/if}
	{#if items.length}
		<ul>
			{#each items as item (item.id)}
				{@const href = destination(item)}
				{@const recovery = item.kind === "future" || item.attention?.kind === "blocked_action" || item.lifecycleStatus === "error"}
				<li>
					<a class="entry" {href} onclick={(event) => followLink(event,href)}>
						<span class="reason" class:recovery>
							<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor"
								stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
								{#if recovery}
									<path d="M10.3 4a2 2 0 0 1 3.4 0l8 14a2 2 0 0 1-1.7 3H4a2 2 0 0 1-1.7-3zM12 9v4m0 4h.01" />
								{:else if item.attention?.kind === "question"}
									<path d="M7 18l-4 3V6a3 3 0 0 1 3-3h12a3 3 0 0 1 3 3v9a3 3 0 0 1-3 3zM10 8a2 2 0 1 1 3 1.7c-.8.5-1 1-1 1.8m0 3h.01" />
								{:else}
									<path d="M9 5H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-3M9 3h6v4H9zM8 14l2.5 2.5L16 11" />
								{/if}
							</svg>
							{item.attention?.label ?? "Unblock start"}
						</span>
						<span class="identity">
							<strong>{item.title}</strong>
							<span>{item.processDisplayName} · {item.lifecycleStatus ? formatStatus(item.lifecycleStatus) : "Blocked start"}</span>
						</span>
						{#if item.sortAt}
							<time datetime={item.sortAt} title={formatLocalDateTime24Hour(item.sortAt)}>
								{item.kind === "future" ? `Due ${formatLocalDateTime24Hour(item.sortAt)}` : formatRelativeTime(item.sortAt)}
							</time>
						{/if}
						<svg class="chevron" aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none"
							stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 6 6 6-6 6"/></svg>
					</a>
				</li>
			{/each}
		</ul>
		{#if snapshot.data?.pagination.hasMore}
			<a class="more" href={attentionPath} onclick={(event) => followLink(event,attentionPath)}>
				View all {snapshot.data.pagination.total} needing attention
			</a>
		{/if}
	{:else if !snapshot.error}
		<p role="status">{snapshot.data ? "No open decisions, errors or blocked schedules." : "Checking for open decisions…"}</p>
	{/if}
</section>

<style>
	.queue {
		container-type: inline-size;
		min-width: 0;
		border: 1px solid var(--chronicle-border);
		border-radius: 14px;
		background: var(--chronicle-card-surface);
	}
	header, nav, nav a, .reason {
		display: flex;
		align-items: center;
	}
	header {
		justify-content: space-between;
		flex-wrap: wrap;
		gap: 0 var(--space-sm);
		padding: 10px var(--space-lg);
	}
	h2 {
		font-size: var(--type-title-sm);
		font-weight: 650;
		margin: 0;
	}
	h2 span, nav span { margin-left: .35em; font-weight: 500; font-variant-numeric: tabular-nums; color: var(--chronicle-text-muted); }
	nav { flex-wrap: wrap; gap: 0 var(--space-lg); }
	nav a, .more {
		min-height: 38px;
		font-size: var(--type-body-sm);
		font-weight: 600;
		color: var(--chronicle-accent);
		text-decoration: none;
	}
	nav a:hover, .more:hover, .entry:hover strong { text-decoration: underline; text-underline-offset: 3px; }
	ul { list-style: none; margin: 0; padding: 0; }
	li, p, .more { border-top: 1px solid var(--chronicle-border); }
	p, .more { margin: 0; padding: var(--space-md) var(--space-lg); display: block; }
	.entry {
		display: grid;
		grid-template-columns: minmax(150px,22%) minmax(0,1fr) minmax(68px,auto) 18px;
		align-items: center;
		gap: var(--space-md);
		padding: 12px var(--space-lg);
		line-height: 1.4;
		color: inherit;
		text-decoration: none;
		overflow-wrap: anywhere;
	}
	li:last-child .entry { border-radius: 0 0 14px 14px; }
	.entry:hover, .entry:focus-visible { background: var(--chronicle-accent-soft); }
	.reason { color: var(--chronicle-attention); font-weight: 600; gap: 10px; }
	.reason svg { flex: none; }
	.reason.recovery { color: var(--chronicle-danger-text); }
	.identity { min-width: 0; display: grid; gap: 2px; }
	strong { font-weight: 620; }
	.identity span, time, p, .chevron { color: var(--chronicle-text-muted); font-size: var(--type-body-sm); }
	[role="alert"] { color: var(--chronicle-danger-text); }
	time { text-align: right; font-variant-numeric: tabular-nums; }
	.more { text-align: center; }
	@container (max-width: 640px) {
		header, .entry, p { padding: 12px 14px; }
		nav { gap: 0 14px; }
		.entry { grid-template-columns: minmax(0,1fr) auto; gap: 6px 10px; }
		.reason { font-size: var(--type-body-sm); gap: 6px; }
		.identity { grid-column: 1 / -1; }
		time { grid-column: 2; grid-row: 1; max-width: 110px; }
		.chevron { display: none; }
	}
</style>
