<script lang="ts">
import type {
	WatcherCheckSummary,
	WatcherStatus,
	WatcherSummary,
} from "@leitwerk-dev/protocol/http-contracts";
import { onMount } from "svelte";
import PageHeader from "../components/PageHeader.svelte";
import { fetchWatchers } from "../lib/api.js";
import { formatDefinition, formatRelativeTime } from "../lib/format.js";

const statuses: Record<WatcherStatus, string> = {
	healthy: "Healthy",
	checking: "Checking",
	failing: "Failing",
	overdue: "Overdue",
	pending: "Pending",
	disabled: "Disabled",
};
const statusOrder = Object.keys(statuses) as WatcherStatus[];
let watchers = $state<WatcherSummary[]>([]);
let loaded = $state(false);
let error = $state(false);
let filter = $state<WatcherStatus | null>(null);
let expanded = $state<string | null>(null);
let now = $state(Date.now());

const counts = $derived.by(() => {
	const totals = { healthy: 0, checking: 0, failing: 0, overdue: 0, pending: 0, disabled: 0 };
	for (const watcher of watchers) totals[watcher.status]++;
	return totals;
});

const groups = $derived.by(() => {
	const result = new Map<string, { label: string; watchers: WatcherSummary[] }>();
	for (const watcher of watchers) {
		if (filter !== null && watcher.status !== filter) continue;
		let group = result.get(watcher.processId);
		if (!group) {
			group = { label: watcher.processDisplayName, watchers: [] };
			result.set(watcher.processId, group);
		}
		group.watchers.push(watcher);
	}
	return [...result];
});

const watcherKey = (watcher: WatcherSummary) =>
	JSON.stringify([watcher.processId, watcher.watcherId]);

function lastResult(check: WatcherCheckSummary | undefined): string {
	if (!check) return "No completed checks";
	if (check.error !== null) return check.error;
	if (check.matched === null) return "Success · matches unavailable";
	if (check.matched === 0) return "No matches";
	return `${check.matched} matching ${check.matched === 1 ? "item" : "items"}`;
}

onMount(() => {
	let running = false;
	let stopped = false;
	async function refresh() {
		if (running) return;
		running = true;
		try {
			const snapshot = await fetchWatchers();
			if (!stopped) {
				watchers = snapshot;
				now = Date.now();
				loaded = true;
				error = false;
			}
		} catch {
			if (!stopped) error = true;
		} finally {
			running = false;
		}
	}
	void refresh();
	const refreshTimer = setInterval(() => void refresh(), 5_000);
	const clock = setInterval(() => {
		now = Date.now();
	}, 1_000);
	return () => {
		stopped = true;
		clearInterval(refreshTimer);
		clearInterval(clock);
	};
});
</script>

{#snippet timestamp(iso: string | null)}
	{#if iso}<time datetime={iso} title={iso}>{formatRelativeTime(iso, { now, detailed: true })}</time>{:else}Never{/if}
{/snippet}

<section class="watchers-page" data-page="watchers" aria-labelledby="watchers-title">
	<PageHeader title="Watchers" titleId="watchers-title">
		{#snippet actions()}
			<div class="health-summary" role="group" aria-label="Filter by watcher status">
				{#each statusOrder as status (status)}
					{#if counts[status] > 0 || filter === status}
						<button type="button" class="health status-filter" data-status={status} aria-pressed={filter === status}
							onclick={() => { filter = filter === status ? null : status; }}>
							{counts[status] > 0 ? `${counts[status]} ${statuses[status].toLowerCase()}` : `Clear ${statuses[status].toLowerCase()} filter`}
						</button>
					{/if}
				{/each}
			</div>
		{/snippet}
	</PageHeader>

	{#if error}
		<p class="notice" role="status">
			{loaded ? "Could not update watchers. Showing the last available data." : "Could not load watchers. Retrying automatically."}
		</p>
	{/if}

	{#if !loaded}
		{#if !error}<p class="empty" role="status">Loading watchers…</p>{/if}
	{:else if groups.length === 0}
		<p class="empty" role="status">
			{filter ? `No ${statuses[filter].toLowerCase()} watchers match this filter.` : "No watchers are currently registered."}
		</p>
	{:else}
		<div class="columns column-labels" aria-hidden="true">
			<span>Process / Watcher</span><span>Last check</span><span>Status</span>
		</div>
		{#each groups as [processId, group] (processId)}
			<div class="process-group">
				<h2>{group.label}</h2>
				{#each group.watchers as watcher (watcherKey(watcher))}
					{@const key = watcherKey(watcher)}
					{@const open = expanded === key}
					{@const panelId = `watcher-details-${encodeURIComponent(key)}`}
					{@const latest = watcher.recentChecks[0]}
					<div class="watcher">
						<button class="columns watcher-row" type="button" aria-expanded={open} aria-controls={open ? panelId : undefined}
							onclick={() => { expanded = open ? null : key; }}>
							<span class="watcher-copy">
								<span class="watcher-name" title={watcher.label}>{watcher.label}</span>
								<span class="criteria" title={watcher.targetSummary}>{watcher.targetSummary}</span>
								{#if watcher.status === "failing" && latest?.error}
									<span class="watcher-warning" data-status="failing" title={latest.error}>{latest.error}</span>
								{/if}
							</span>
							<span class="last-check">
								<span><span class="check-label">Last check{" "}</span>{@render timestamp(watcher.lastCheckAt)}</span>
								{#if watcher.lastCheckAt && watcher.pollInterval}<span class="interval">Every {watcher.pollInterval}</span>{/if}
							</span>
							<span class="health" data-status={watcher.status}>{statuses[watcher.status]}</span>
							<svg class="chevron" width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="m4 6 4 4 4-4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>
						</button>

						{#if open}
							<div class="watcher-details" id={panelId}>
								<div class="detail-columns">
									<section>
										<h3>Configuration</h3>
										<dl>
											<div><dt>Source</dt><dd>{watcher.sourceLabel}</dd></div>
											{#each watcher.details as detail}
												<div><dt>{detail.label}</dt><dd>{#if detail.format === "code"}<code>{detail.value}</code>{:else}{detail.value}{/if}</dd></div>
											{/each}
											<div><dt>Launch model</dt><dd>{watcher.launchModel.defaultModelProfileId ?? "Process default"}</dd></div>
											{#each watcher.launchModel.turnConfigs as turn (turn.turnId)}
												<div><dt>{formatDefinition(turn.turnId)} model</dt><dd>{turn.modelProfileId ?? "Process default"}</dd></div>
											{/each}
										</dl>
									</section>
									<section>
										<h3>Poll</h3>
										<dl>
											<div><dt>Poll interval</dt><dd>{watcher.pollInterval ?? "Not reported"}</dd></div>
											<div><dt>Last result</dt><dd data-status={latest?.error ? "failing" : undefined}>{lastResult(latest)}</dd></div>
											{#if latest?.error}
												<div><dt>Last successful check</dt><dd>{@render timestamp(watcher.lastSuccessfulCheckAt)}</dd></div>
											{/if}
											<div><dt>Last process started</dt><dd>{@render timestamp(watcher.lastProcessStartedAt)}</dd></div>
										</dl>
									</section>
								</div>
								<section class="recent-checks" aria-labelledby={`${panelId}-checks`}>
									<h3 id={`${panelId}-checks`}>Recent checks</h3>
									{#if watcher.recentChecks.length === 0}
										<p class="empty">No checks have completed yet.</p>
									{:else}
										<table aria-labelledby={`${panelId}-checks`}>
											<thead><tr><th scope="col">Time</th><th scope="col">Result</th><th scope="col">Matched</th><th scope="col">Started</th><th scope="col">Duration</th></tr></thead>
											<tbody>
												{#each watcher.recentChecks as check}
													<tr>
														<td>{@render timestamp(check.startedAt)}</td>
														<td><span class="health" data-status={check.error === null ? "healthy" : "failing"} title={check.error ?? undefined}>{check.error === null ? "Success" : "Failed"}</span></td>
														<td>{check.matched ?? "—"}</td><td>{check.started ?? "—"}</td>
														<td>{check.durationMs === null ? "—" : check.durationMs < 1000 ? `${check.durationMs} ms` : `${(check.durationMs / 1000).toFixed(1)} s`}</td>
													</tr>
												{/each}
											</tbody>
										</table>
									{/if}
								</section>
							</div>
						{/if}
					</div>
				{/each}
			</div>
		{/each}
	{/if}
</section>

<style>
	.watchers-page {
		--watcher-columns: minmax(0, 1fr) 8rem 6.5rem 1rem;
		min-width: 0;
		padding: var(--space-2xs) 2px var(--space-xl);
		font-size: var(--type-body-sm);
	}

	.health-summary { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 4px 8px; }
	.health { display: inline-flex; align-items: baseline; gap: 6px; color: var(--health-color, var(--chronicle-text-muted)); }
	.health::before { content: ""; width: 7px; height: 7px; flex: 0 0 7px; align-self: center; border-radius: 50%; background: currentColor; }
	[data-status="healthy"] { --health-color: var(--chronicle-success); }
	[data-status="checking"] { --health-color: var(--chronicle-accent); }
	[data-status="failing"] { --health-color: var(--chronicle-danger-text); }
	[data-status="overdue"] { --health-color: var(--chronicle-attention); }
	[data-status="pending"] { --health-color: var(--chronicle-text-muted); }
	[data-status="disabled"] { --health-color: var(--chronicle-text-faint); }
	.status-filter { padding: 5px 8px; border: 1px solid transparent; border-radius: 6px; background: transparent; font-weight: 650; cursor: pointer; }
	.status-filter:hover { background: var(--chronicle-panel-muted); }
	.status-filter[aria-pressed="true"] { background: var(--chronicle-panel-muted); border-color: currentColor; }

	.columns { display: grid; grid-template-columns: var(--watcher-columns); align-items: center; gap: var(--space-xs); padding-inline: var(--space-sm); }
	.column-labels { color: var(--chronicle-text-muted); padding-block: 10px 8px; }
	.process-group + .process-group { margin-top: var(--space-md); }
	h2, h3 { margin: 0; font-weight: 650; }
	h2 { font-size: var(--type-body); padding: 7px var(--space-sm); background: var(--chronicle-panel-muted); border-radius: 6px; overflow-wrap: anywhere; }
	.watcher + .watcher { border-top: 1px solid var(--chronicle-border); }
	.watcher-row { color: var(--chronicle-text); font: inherit; width: 100%; text-align: left; background: transparent; border: 0; padding-block: 9px; cursor: pointer; }
	.watcher-row:hover { background: var(--chronicle-card-surface-strong); }
	button:focus-visible { outline: 2px solid var(--chronicle-accent); outline-offset: -2px; }
	.watcher-copy { display: grid; gap: 2px; overflow-wrap: anywhere; }
	.watcher-name { font-size: var(--type-body); font-weight: 650; }
	.criteria, .chevron { color: var(--chronicle-text-muted); }
	.watcher-warning, dd[data-status] { color: var(--health-color); }
	.watcher-row[aria-expanded="true"] .chevron { transform: rotate(180deg); }
	.last-check { display: grid; gap: 2px; overflow-wrap: anywhere; }
	.interval { color: var(--chronicle-text-muted); }
	@media (min-width: 601px) {
		.check-label { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
	}
	.last-check, td { font-variant-numeric: tabular-nums; }

	.watcher-details { padding: var(--space-sm) var(--space-md); border: 1px solid var(--chronicle-border); border-radius: 8px; background: var(--chronicle-panel-muted); }
	.detail-columns { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--space-xl); }
	h3 { font-size: var(--type-body); }
	.detail-columns h3 { border-bottom: 1px solid var(--chronicle-border); padding-bottom: 5px; }
	dl { margin: 6px 0 0; display: grid; gap: 4px; }
	dl div { display: grid; grid-template-columns: minmax(0, 42%) minmax(0, 1fr); gap: var(--space-xs); }
	dt, .empty, th { color: var(--chronicle-text-muted); }
	dt, dd { overflow-wrap: anywhere; }
	dd { margin: 0; }
	.recent-checks { border-top: 1px solid var(--chronicle-border); padding-top: var(--space-xs); margin-top: var(--space-sm); }
	table { width: 100%; border-collapse: collapse; margin-top: 4px; text-align: left; }
	th, td { padding: 5px var(--space-xs); }
	th { font-weight: 500; }
	td { border-top: 1px solid var(--chronicle-border); }
	th:nth-child(n+3), td:nth-child(n+3) { text-align: right; }
	.empty, .notice { margin: var(--space-sm) 0; }
	.notice { color: var(--chronicle-danger-text); }

	@media (min-width: 901px) {
		.watcher-copy > span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	}
	@media (max-width: 900px) {
		.watchers-page { --watcher-columns: minmax(0, 1fr) 6.25rem 5.5rem 1rem; }
		.detail-columns { gap: var(--space-md); }
	}
	@media (max-width: 600px) {
		.column-labels { display: none; }
		.watcher-row { grid-template-columns: minmax(0, 1fr) auto 1rem; padding: 14px 6px; gap: 6px 10px; align-items: baseline; }
		.watcher-copy { display: contents; }
		.watcher-name { grid-column: 1; }
		.watcher-row .health { grid-column: 2; grid-row: 1; }
		.chevron { grid-column: 3; grid-row: 1; align-self: center; }
		.criteria, .watcher-warning, .last-check { grid-column: 1 / -1; }
		.last-check { display: flex; flex-wrap: wrap; gap: 4px 12px; }
		.interval { margin-left: auto; }
		.health-summary { justify-content: flex-start; }
		.detail-columns { grid-template-columns: minmax(0, 1fr); }
		.watcher-details { padding-inline: var(--space-xs); }
		th, td { padding-inline: 3px; }
	}
</style>
