<script lang="ts">
import { tick, untrack } from "svelte";
import PageHeader from "../components/PageHeader.svelte";
import ProcessActionsMenu from "../components/ProcessActionsMenu.svelte";
import { getBrowserStorage } from "../lib/browser-storage.js";
import { formatLocalDateTime24Hour, getProcessTerminalIcon } from "../lib/format.js";
import { isPlainShortcut, isTextEntryTarget } from "../lib/keyboard.js";
import {
	buildProcessBrowserItems,
	EMPTY_PROCESS_BROWSER_STATUS_COUNTS,
	hasActiveFilters,
	initialProcessBrowserView,
	PROCESS_BROWSER_PAGE_SIZE,
	type ProcessBrowserItem,
	type ProcessBrowserSort,
	type ProcessBrowserSortKey,
	type ProcessBrowserStatusFilter,
	writeProcessBrowserView,
} from "../lib/process-browser.js";
import {
	captureBrowserPosition,
	clearBrowserVisit,
	readBrowserVisit,
	restoreBrowserPosition,
	saveBrowserVisit,
} from "../lib/process-browser-position.js";
import { processListRowKey } from "../lib/process-lists.js";
import {
	browseItems,
	browseState,
	cancelProcessBrowse,
	loadProcessBrowse,
} from "../lib/processes.svelte";
import { buildProcessesPath, followLink, navigate, shouldFollowLink } from "../lib/router.svelte";
import { wsStore } from "../lib/ws.svelte";

type StatusFilterOption = { value: ProcessBrowserStatusFilter; label: string };
const statusFilters: StatusFilterOption[] = [
	{ value: "all", label: "All" },
	{ value: "needs_attention", label: "Needs attention" },
	{ value: "waiting_on_others", label: "Waiting on others" },
	{ value: "running", label: "Running" },
	{ value: "scheduled", label: "Scheduled" },
	{ value: "completed", label: "Completed" },
	{ value: "aborted", label: "Aborted" },
];
const browserViewStorage = getBrowserStorage();
let { initialStatus }: { initialStatus?: string } = $props();
const visit = readBrowserVisit();
const initialView =
	visit?.view ??
	initialProcessBrowserView(
		browserViewStorage,
		untrack(() => initialStatus),
	);

let searchInputRef = $state<HTMLInputElement | null>(null);
let table = $state<HTMLDivElement>();
let query = $state(visit?.query ?? "");
let statusFilter = $state<ProcessBrowserStatusFilter>(initialView.status);
let processTypeFilter = $state(initialView.processType);
let sort = $state<ProcessBrowserSort>(initialView.sort);

const processTypeOptions = $derived($browseState.facets?.processTypes ?? []);
const filters = $derived({ status: statusFilter, query, processType: processTypeFilter });
const statusCounts = $derived(
	$browseState.facets?.statusCounts ?? EMPTY_PROCESS_BROWSER_STATUS_COUNTS,
);
const hasMore = $derived(Boolean($browseState.pagination?.hasMore));
const totalResultCount = $derived(
	($browseState.pagination?.processTotal ?? 0) +
		($browseState.pagination?.futureExecutionTotal ?? 0),
);
const hasActiveFilter = $derived(hasActiveFilters(filters));

const request = $derived({
	limit: PROCESS_BROWSER_PAGE_SIZE,
	...filters,
	sortKey: sort.key,
	sortDirection: sort.direction,
});

const loadedRequest = $derived($browseState.request);
const cached = untrack(() => loadedRequest);
const loadedKey = $derived(JSON.stringify(loadedRequest));
// Another history entry can cache a shorter window of the same search.
// Wait for revalidation before falling back to a neighboring row.
const restoreCache =
	visit &&
	untrack(() => loadedKey === JSON.stringify(request) && $browseItems.length === visit.count);
const allItems = $derived.by(() => {
	const fromCache = cached && loadedRequest === cached;
	if (fromCache && !restoreCache) return [];
	const items = buildProcessBrowserItems($browseItems);
	if (fromCache && visit && !items.some((item) => processListRowKey(item) === visit.position.key))
		return [];
	return items;
});
let restoreCount = visit?.count;
let returnPosition = visit?.position;
let previousKey = untrack(() => loadedKey);

$effect.pre(() => {
	const items = allItems;
	const changedQuery = loadedKey !== previousKey;
	previousKey = loadedKey;
	if (!items.length) return;
	const currentTable = untrack(() => table);
	const anchor =
		returnPosition ?? (!changedQuery && currentTable && captureBrowserPosition(currentTable));
	returnPosition = undefined;
	if (!anchor && !changedQuery) return;
	void tick().then(() => {
		if (!table?.isConnected || items !== allItems) return;
		if (anchor) restoreBrowserPosition(table, anchor);
		else table.scrollTop = 0;
	});
});

$effect(() => {
	writeProcessBrowserView(browserViewStorage, {
		status: statusFilter,
		processType: processTypeFilter,
		sort,
	});
});

$effect(() => {
	const next = request;
	const count = restoreCount;
	if (visit && !count) {
		clearBrowserVisit();
		returnPosition = undefined;
	}
	restoreCount = undefined;
	const timer = setTimeout(
		() => {
			if (count) void loadProcessBrowse(next, { restoreCount: count });
			else void loadProcessBrowse(next);
		},
		!count && next.query.trim() ? 180 : 0,
	);
	return () => {
		clearTimeout(timer);
		cancelProcessBrowse();
	};
});

let reconnects = untrack(() => $wsStore.reconnectCount);
$effect(() => {
	if ($wsStore.reconnectCount === reconnects) return;
	reconnects = $wsStore.reconnectCount;
	untrack(refreshProcesses);
});

function openRow(event: MouseEvent, href: string) {
	if (table && shouldFollowLink(event)) {
		const position = captureBrowserPosition(table, event.currentTarget as HTMLAnchorElement);
		// During search debounce the visible rows still belong to the previous query.
		if (position) saveBrowserVisit(loadedRequest ?? request, allItems.length, position);
	}
	followLink(event, href);
}

function sortButtonLabel(key: ProcessBrowserSortKey, label: string): string {
	if (sort.key !== key) {
		return `Sort by ${label}`;
	}
	const next = sort.direction === "asc" ? "descending" : "ascending";
	const current = sort.direction === "asc" ? "ascending" : "descending";
	return `${label}, sorted ${current}. Activate to sort ${next}.`;
}

function toggleSort(key: ProcessBrowserSortKey) {
	if (sort.key === key) {
		sort = { key, direction: sort.direction === "asc" ? "desc" : "asc" };
	} else {
		// New column starts ascending for names, descending for status/time where
		// the most relevant rows belong at the top.
		sort = { key, direction: key === "title" ? "asc" : "desc" };
	}
}

function updateQuery(event: Event) {
	query = (event.currentTarget as HTMLInputElement).value;
}

function clearQueueLink() {
	if (initialStatus) navigate(buildProcessesPath(), { replace: true });
}

function setStatusFilter(next: ProcessBrowserStatusFilter) {
	clearQueueLink();
	statusFilter = next;
}

function updateProcessType(event: Event) {
	clearQueueLink();
	processTypeFilter = (event.currentTarget as HTMLSelectElement).value;
}

function clearFilters() {
	clearQueueLink();
	query = "";
	statusFilter = "all";
	processTypeFilter = "";
	searchInputRef?.focus();
}

function refreshProcesses() {
	void loadProcessBrowse(request);
}

function statusMark(item: ProcessBrowserItem): string {
	if (item.needsRecovery) return "!";
	switch (item.statusFilter) {
		case "running":
			return "R";
		case "scheduled":
			return "S";
		case "waiting_on_others":
			return "W";
		case "needs_attention":
			return item.attention?.kind === "question" ? "?" : "→";
		case "completed":
			return getProcessTerminalIcon("completed");
		case "aborted":
			return getProcessTerminalIcon("aborted");
		default:
			return "?";
	}
}

function timestampLabel(item: ProcessBrowserItem): string {
	const formatted = formatLocalDateTime24Hour(item.timelineAt);
	if (item.kind === "future") {
		if (!item.needsRecovery) return `Runs ${formatted}`;
		return statusFilter === "needs_attention"
			? `Blocked ${formatted}`
			: `Scheduled for ${formatted}`;
	}
	if (item.statusFilter === "completed" || item.statusFilter === "aborted") {
		return `Closed ${formatted}`;
	}
	return `Updated ${formatted}`;
}

function rowSummary(item: ProcessBrowserItem, timestamp: string): string {
	const prompt = item.initialPrompt ? ` Initial prompt: ${item.initialPrompt}` : "";
	return `${item.title}. ${item.statusDetail}. ${timestamp}.${prompt}`;
}

function handleWindowKeydown(event: KeyboardEvent) {
	if (event.defaultPrevented || !isPlainShortcut(event) || event.key !== "/") {
		return;
	}
	if (isTextEntryTarget(event.target)) {
		return;
	}
	event.preventDefault();
	searchInputRef?.focus();
	searchInputRef?.select();
}
</script>

<svelte:window onkeydown={handleWindowKeydown} />

{#snippet sortHeader(key: ProcessBrowserSortKey, label: string)}
	<button
		type="button"
		class="column-sort"
		class:is-active={sort.key === key}
		data-sort-key={key}
		aria-label={sortButtonLabel(key, label)}
		onclick={() => toggleSort(key)}
	>
		<span>{label}</span>
		<span class="sort-arrow" aria-hidden="true">
			{#if sort.key === key}{sort.direction === "asc" ? "↑" : "↓"}{:else}↕{/if}
		</span>
	</button>
{/snippet}

<section class="processes-page" data-section="all-processes-page">
	<PageHeader title="All processes" />

	<div class="browser-panel" data-section="process-browser">
		<div class="browser-toolbar" data-section="process-browse-controls">
			<label class="search-field">
				<span class="sr-only">Search</span>
				<input
					bind:this={searchInputRef}
					type="search"
					value={query}
					placeholder="Search by title or prompt"
					aria-label="Search processes by title or prompt"
					oninput={updateQuery}
				/>
			</label>

			<label class="type-filter">
				<span class="sr-only">Process type</span>
				<select value={processTypeFilter} onchange={updateProcessType} data-filter="process-type">
					<option value="">All process types</option>
					{#if $browseState.facets && processTypeFilter && !processTypeOptions.some((option) => option.value === processTypeFilter)}
						<option value={processTypeFilter}>{processTypeFilter} (unavailable)</option>
					{/if}
					{#each processTypeOptions as option (option.value)}
						<option value={option.value}>{option.label} ({option.count})</option>
					{/each}
				</select>
			</label>

			<p class="result-count" aria-live="polite">
				<span>{totalResultCount}</span>
				{totalResultCount === 1 ? "record" : "records"}
			</p>

			{#if hasActiveFilter}
				<button type="button" class="ui-button reset-view-button" data-pressable="true" onclick={clearFilters}>
					Clear filters
				</button>
			{/if}

			<button
				type="button"
				class="ui-button refresh-button"
				data-action="refresh-processes"
				data-pressable="true"
				disabled={$browseState.loading}
				onclick={refreshProcesses}
			>
				{$browseState.loading ? "Refreshing…" : "Refresh"}
			</button>
		</div>

		<div class="filter-row" role="group" aria-label="Process status filters">
			{#each statusFilters as filter (filter.value)}
				<button
					type="button"
					class="filter-chip"
					class:is-active={statusFilter === filter.value}
					data-filter-status={filter.value}
					data-pressable="true"
					aria-pressed={statusFilter === filter.value}
					onclick={() => setStatusFilter(filter.value)}
				>
					<span>{filter.label}</span>
					<span class="chip-count">{statusCounts[filter.value]}</span>
				</button>
			{/each}
		</div>

		{#if $browseState.error}
			<div class="state-banner" role="status" data-state="process-list-error">
				<p>Process list couldn’t refresh. Existing results may be out of date.</p>
				<button type="button" class="ui-button" data-pressable="true" onclick={refreshProcesses}>Try again</button>
			</div>
		{/if}

		<div class="process-table-shell">
			<div class="process-table-heading">
				{@render sortHeader("status", "Status")}
				{@render sortHeader("title", "Process")}
				<span class="prompt-heading">Initial prompt</span>
				{@render sortHeader("timeline", "Timeline")}
				<span class="actions-heading">Actions</span>
			</div>

			{#if $browseState.loading && allItems.length === 0}
				<div class="skeleton-list" data-state="processes-loading" role="status">
					{#each Array(6) as _, index (index)}
						<div class="skeleton-row"></div>
					{/each}
				</div>
			{:else if allItems.length === 0 && hasActiveFilter}
				<div class="empty-state" data-state="processes-no-results">
					<h2>No processes match these filters</h2>
					<p>Change the search or filters to see more process records.</p>
					<button type="button" class="ui-button clear-button" data-pressable="true" onclick={clearFilters}>
						Clear search and filters
					</button>
				</div>
			{:else if allItems.length === 0}
				<div class="empty-state" data-state="processes-empty">
					<h2>No process records yet</h2>
					<p>Started and scheduled processes will appear here.</p>
				</div>
			{:else}
				<div bind:this={table} class="process-table" data-section="process-browser-results">
					{#each allItems as item (processListRowKey(item))}
						{@const href = item.href}
						{@const timestamp = timestampLabel(item)}
						<article
							class="process-browser-row"
							data-process-browser-row={processListRowKey(item)}
							data-item-id={item.id}
							data-item-kind={item.kind}
							data-status-filter={item.statusFilter}
						>
							<a
								{href}
								class="row-main"
								data-pressable="true"
								aria-label={rowSummary(item, timestamp)}
								onclick={(event) => openRow(event, href)}
							>
								<span
									class={`status-mark ${item.statusFilter}`}
									class:needs-recovery={item.needsRecovery}
									aria-hidden="true"
								>
									{statusMark(item)}
								</span>

								<span class="row-process">
									<span class="row-title">{item.title}</span>
									<span class="row-meta">
										{item.statusDetail} · {item.processDisplayName}
									</span>
								</span>

								<span class="prompt-cell">
									{#if item.initialPrompt}
										{item.initialPrompt}
									{:else}
										<span class="muted">No initial prompt captured</span>
									{/if}
								</span>

								<span class="time-cell">{timestamp}</span>
							</a>

							<div class="row-actions" data-process-actions-for={item.id}>
								{#if item.kind === "process"}
									<ProcessActionsMenu
										instanceId={item.id}
										lifecycleStatus={item.lifecycleStatus}
										processLabel={item.title}
										onDeleted={refreshProcesses}
										presentation="list"
									/>
								{/if}
							</div>
						</article>
					{/each}
				</div>
			{/if}
		</div>

		{#if hasMore}
			<div class="pagination-row">
				<button
					type="button"
					class="ui-button show-more-button"
					data-pressable="true"
					disabled={loadedRequest !== request || $browseState.loading || !!$browseState.error}
					onclick={() => void loadProcessBrowse(request, { append: true })}
				>
					Show more
				</button>
			</div>
		{/if}
	</div>
</section>

<style>
	.processes-page {
		display: flex;
		flex-direction: column;
		gap: var(--space-md);
		width: 100%;
		min-height: 0;
		height: 100%;
		padding: var(--space-2xs) 2px;
		box-sizing: border-box;
		color: var(--chronicle-text);
		container: process-list / inline-size;
	}

	.sr-only {
		position: absolute;
		width: 1px;
		height: 1px;
		padding: 0;
		margin: -1px;
		overflow: hidden;
		clip: rect(0, 0, 0, 0);
		white-space: nowrap;
		border: 0;
	}

	.browser-panel {
		display: flex;
		flex: 1 1 auto;
		flex-direction: column;
		min-height: 0;
		border: 1px solid var(--chronicle-border);
		border-radius: 12px;
		background: var(--chronicle-panel-surface);
		--columns: 64px minmax(0, 1.25fr) minmax(0, 1fr) minmax(154px, 0.65fr);
		--menu: 64px;
		--gutter: var(--space-sm);
	}

	.browser-toolbar {
		display: grid;
		grid-template-columns: minmax(0, 1fr) minmax(160px, 230px) repeat(3, auto);
		align-items: center;
		gap: var(--space-xs);
		padding: var(--space-sm);
		border-bottom: 1px solid var(--chronicle-border);
		border-radius: 12px 12px 0 0;
		background: var(--chronicle-card-surface);
	}

	.result-count {
		margin: 0;
		display: inline-flex;
		align-items: baseline;
		gap: 6px;
		font-size: var(--type-caption);
		font-weight: 500;
		color: var(--chronicle-text-muted);
		white-space: nowrap;
		justify-self: start;
	}

	.result-count span {
		font-size: var(--type-body);
		line-height: 1.5;
		color: var(--chronicle-text);
		font-weight: 650;
		font-variant-numeric: tabular-nums;
	}

	.search-field,
	.type-filter {
		min-width: 0;
	}

	.search-field input,
	.type-filter select {
		width: 100%;
		min-height: 44px;
		border: 1px solid var(--chronicle-border-strong);
		border-radius: 10px;
		background: var(--chronicle-card-surface);
		color: var(--chronicle-text);
		font-size: var(--type-body);
	}

	.search-field input {
		padding: 0 14px;
	}

	.type-filter select {
		padding: 0 38px 0 12px;
	}

	.search-field input:focus,
	.type-filter select:focus {
		border-color: color-mix(in srgb, var(--chronicle-accent) 48%, var(--chronicle-border) 52%);
		box-shadow: 0 0 0 3px color-mix(in srgb, var(--chronicle-accent) 16%, transparent 84%);
	}

	.filter-row {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 6px;
		padding: var(--space-xs) var(--space-sm);
		border-bottom: 1px solid var(--chronicle-border);
		background: var(--chronicle-card-surface);
	}

	.filter-chip,
	.column-sort {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		min-height: 44px;
		color: var(--chronicle-text-muted);
		background: transparent;
		font-size: var(--type-body-sm);
		cursor: pointer;
	}

	.filter-chip {
		padding: 0 9px;
		border-radius: 9px;
		border: 1px solid transparent;
		font-weight: 600;
	}

	.filter-chip:hover {
		background: var(--chronicle-panel-muted);
	}

	.filter-chip.is-active {
		border-color: color-mix(in srgb, var(--chronicle-accent) 45%, white);
		background: var(--chronicle-accent-soft);
		color: var(--chronicle-text);
	}

	.chip-count {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		min-width: 1.4em;
		height: 22px;
		padding: 0 4px;
		border-radius: 7px;
		background: var(--chronicle-panel-muted);
		font-size: var(--type-caption);
		font-weight: 600;
		font-variant-numeric: tabular-nums;
		color: var(--chronicle-text-faint);
	}

	.filter-chip.is-active .chip-count {
		background: var(--chronicle-accent);
		color: var(--chronicle-text-on-accent);
	}

	.state-banner {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: var(--space-md);
		margin: var(--space-md);
		padding: 12px 14px;
		border: 1px solid var(--chronicle-danger-border);
		border-radius: var(--radius-lg);
		background: var(--chronicle-danger-surface-soft);
		color: var(--chronicle-danger-text);
	}

	.state-banner p {
		margin: 0;
		font-size: var(--type-body-sm);
		font-weight: 700;
	}

	.process-table-shell {
		display: flex;
		flex: 1 1 auto;
		min-height: 0;
		flex-direction: column;
	}

	.process-table-heading {
		display: grid;
		grid-template-columns: var(--columns) var(--menu);
		gap: var(--gutter);
		padding: 4px var(--gutter);
		border-bottom: 1px solid var(--chronicle-border);
		background: var(--chronicle-panel-muted);
	}

	.column-sort {
		padding: 0 8px;
		margin: 0 -8px;
		border: 0;
		border-radius: 8px;
		font-weight: 620;
	}

	.column-sort:hover {
		background: color-mix(in srgb, var(--chronicle-panel-muted) 60%, var(--chronicle-accent) 12%);
		color: var(--chronicle-text);
	}

	.column-sort.is-active {
		color: var(--chronicle-accent);
	}

	.sort-arrow {
		font-size: 12px;
		line-height: 1;
		opacity: 0.55;
	}

	.column-sort.is-active .sort-arrow {
		opacity: 1;
	}

	.prompt-heading,
	.actions-heading {
		display: inline-flex;
		align-items: center;
		font-size: var(--type-body-sm);
		font-weight: 620;
		color: var(--chronicle-text-muted);
	}

	.process-table,
	.skeleton-list {
		overflow-y: auto;
		min-height: 0;
	}

	.process-browser-row {
		display: grid;
		grid-template-columns: minmax(0, 1fr) calc(var(--menu) + var(--gutter));
		align-items: stretch;
		border-bottom: 1px solid color-mix(in srgb, var(--chronicle-border) 78%, transparent 22%);
		background: var(--chronicle-card-surface);
	}

	.process-browser-row:last-child {
		border-bottom: 0;
	}

	.process-browser-row:hover {
		background: color-mix(in srgb, var(--chronicle-card-surface) 88%, var(--chronicle-accent) 12%);
	}

	.row-main {
		display: grid;
		grid-template-columns: var(--columns);
		gap: var(--gutter);
		align-items: center;
		min-width: 0;
		padding: 13px var(--gutter);
		color: inherit;
		text-decoration: none;
		overflow-wrap: anywhere;
	}

	.row-main:focus-visible {
		outline-offset: -3px;
	}

	.actions-heading {
		justify-self: center;
	}

	.status-mark {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		width: 30px;
		height: 30px;
		border-radius: 8px;
		background: var(--chronicle-text-faint);
		color: var(--chronicle-text-on-accent);
		font-size: var(--type-body);
		font-weight: 700;
		justify-self: start;
		box-shadow: inset 0 0 0 1px rgba(15, 23, 42, 0.12);
	}

	.status-mark.running {
		background: color-mix(in srgb, var(--chronicle-accent) 12%, white 88%);
		color: var(--chronicle-accent);
		box-shadow: inset 0 0 0 2px var(--chronicle-accent);
	}

	.status-mark.waiting_on_others {
		background: var(--chronicle-panel-muted);
		color: var(--chronicle-text-muted);
		box-shadow: inset 0 0 0 1px var(--chronicle-border-strong);
	}

	.status-mark.scheduled {
		background: var(--chronicle-attention);
	}

	.status-mark.needs_attention {
		background: color-mix(in srgb, var(--chronicle-attention) 12%, white 88%);
		color: color-mix(in srgb, var(--chronicle-attention) 76%, var(--chronicle-text) 24%);
		box-shadow: inset 0 0 0 2px color-mix(in srgb, var(--chronicle-attention) 76%, var(--chronicle-text) 24%);
	}

	.status-mark.needs-recovery {
		background: var(--chronicle-danger-surface);
		color: var(--chronicle-danger-text);
		box-shadow: inset 0 0 0 2px var(--chronicle-danger);
	}

	.status-mark.completed {
		background: var(--chronicle-success);
	}

	.status-mark.aborted {
		background: var(--chronicle-text-faint);
	}

	.row-process,
	.prompt-cell,
	.time-cell {
		overflow-wrap: anywhere;
		min-width: 0;
	}

	.row-process {
		display: grid;
		gap: 4px;
	}

	.row-title {
		font-size: var(--type-body-lg);
		font-weight: 660;
		line-height: 1.35;
		color: var(--chronicle-text);
		display: -webkit-box;
		-webkit-line-clamp: 2;
		-webkit-box-orient: vertical;
		overflow: hidden;
	}

	.row-meta,
	.time-cell {
		font-size: var(--type-body-sm);
		font-weight: 450;
		line-height: 1.45;
		color: var(--chronicle-text-muted);
	}

	.prompt-cell {
		font-size: var(--type-body-sm);
		line-height: 1.45;
		color: var(--chronicle-text-muted);
		display: -webkit-box;
		-webkit-line-clamp: 2;
		-webkit-box-orient: vertical;
		overflow: hidden;
	}

	.muted {
		color: var(--chronicle-text-faint);
	}

	.time-cell {
		font-variant-numeric: tabular-nums;
	}

	.row-actions {
		display: flex;
		align-items: center;
		justify-content: center;
		min-width: 0;
		padding: 0 var(--gutter) 0 0;
	}

	.empty-state {
		display: grid;
		place-items: center;
		align-content: center;
		gap: var(--space-sm);
		min-height: 280px;
		padding: var(--space-xl);
		text-align: center;
	}

	.empty-state h2,
	.empty-state p {
		margin: 0;
	}

	.empty-state h2 {
		font-family: var(--font-display);
		font-size: var(--type-title-lg);
		line-height: 1.1;
	}

	.empty-state p {
		max-width: 48ch;
		color: var(--chronicle-text-muted);
	}

	.skeleton-list {
		display: grid;
		gap: 0;
	}

	.skeleton-row {
		height: 74px;
		border-bottom: 1px solid color-mix(in srgb, var(--chronicle-border) 68%, transparent 32%);
		background:
			linear-gradient(
				90deg,
				transparent,
				color-mix(in srgb, var(--chronicle-panel-muted) 70%, white 30%),
				transparent
			),
			color-mix(in srgb, var(--chronicle-card-surface) 92%, var(--chronicle-panel-muted) 8%);
		background-size: 220% 100%;
		animation: skeleton-sweep 1.3s var(--ease-out-quart) infinite;
	}

	@keyframes skeleton-sweep {
		from {
			background-position: 120% 0;
		}

		to {
			background-position: -120% 0;
		}
	}

	.pagination-row {
		display: flex;
		justify-content: center;
		padding: var(--space-md);
		border-top: 1px solid color-mix(in srgb, var(--chronicle-border) 82%, white 18%);
	}

	@media (prefers-reduced-motion: reduce) {
		.skeleton-row {
			animation: none;
		}
	}

	@container process-list (max-width: 840px) {
		.browser-panel {
			--columns: 58px minmax(0, 1.2fr) minmax(0, 1fr) 128px;
			--menu: 50px;
		}

		.browser-toolbar {
			grid-template-columns: minmax(0, 1.3fr) minmax(0, 1fr) repeat(3, auto);
		}

		.browser-toolbar .ui-button {
			padding-inline: 10px;
		}
	}

	@container process-list (max-width: 670px) {
		.browser-toolbar {
			grid-template-columns: minmax(0, 1fr) auto auto;
		}

		.search-field,
		.type-filter {
			grid-column: 1 / -1;
		}

		.search-field input,
		.type-filter select {
			font-size: 1rem;
		}

		.search-field input::placeholder {
			font-size: var(--type-body-sm);
		}

		.browser-toolbar:not(:has(.reset-view-button)) .result-count {
			grid-column: 1 / 3;
		}

		.browser-toolbar .ui-button {
			width: auto;
		}

		.filter-row {
			padding: 6px;
			gap: 2px;
		}

		.filter-chip {
			padding: 0 3px;
			gap: 3px;
		}

		.filter-chip .chip-count {
			padding: 0 2px;
			min-width: 1.25em;
		}

		.process-table-heading {
			display: flex;
			flex-wrap: wrap;
			justify-content: space-between;
			padding-block: 1px;
		}

		.column-sort {
			gap: 3px;
		}

		.prompt-heading,
		.actions-heading {
			display: none;
		}

		.process-browser-row {
			grid-template-columns: minmax(0, 1fr) 50px;
		}

		.row-main {
			grid-template-columns: 30px minmax(0, 1fr);
			gap: 6px 10px;
			padding: 12px 4px 12px 10px;
		}

		.status-mark {
			align-self: start;
		}

		.prompt-cell,
		.time-cell {
			grid-column: 2;
		}

		.row-actions {
			align-items: start;
			padding: 6px 6px 0 0;
		}

		.process-browser-row[data-item-kind="future"] {
			grid-template-columns: minmax(0, 1fr);
		}

		.process-browser-row[data-item-kind="future"] .row-actions {
			display: none;
		}

		.state-banner {
			align-items: stretch;
			flex-direction: column;
		}
	}

	@container process-list (max-width: 330px) {
		.browser-toolbar:has(.reset-view-button) {
			grid-template-columns: 1fr auto;
		}

		.browser-toolbar:has(.reset-view-button) .result-count {
			grid-column: 1 / -1;
		}

		.reset-view-button {
			justify-self: start;
		}
	}

	@media (max-width: 720px) {
		.processes-page {
			height: auto;
			gap: var(--space-sm);
		}
	}
</style>
