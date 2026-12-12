<script lang="ts">
import type { Actor } from "@leitwerk-dev/domain";
import type {
	ProcessSidebarBucket,
	ProcessSidebarInstance,
	ProcessSidebarType,
} from "@leitwerk-dev/protocol/http-contracts";
import { type Snippet, tick, untrack } from "svelte";
import { derived } from "svelte/store";
import UserInformationDialog from "../components/UserInformationDialog.svelte";
import { logout } from "../lib/api.js";
import {
	formatLocalDateTime,
	formatLocalDateTime24Hour,
	formatRelativeTime,
	formatStatus,
	formatTurnId,
} from "../lib/format.js";
import { openKeyboardShortcutHelp } from "../lib/keyboard-shortcuts-help.js";
import {
	loadMoreProcessSidebarInstances,
	loadProcessSidebarSummary,
	refreshProcessSidebar,
	setProcessSidebarQuery,
	sidebarInstances,
	sidebarSummary,
} from "../lib/processes.svelte";
import {
	buildCreateProcessPath,
	buildFutureLaunchPath,
	buildHomePath,
	buildProcessesPath,
	buildProcessPath,
	buildSkillsPath,
	buildWatchersPath,
	followLink,
	type Route,
} from "../lib/router.svelte";
import { wsStore } from "../lib/ws.svelte";

interface Props {
	currentRoute: Route;
	authEnabled: boolean;
	userInformationAvailable?: boolean;
	actor: Actor;
	onLoggedOut?: () => void;
	navigationVisible?: boolean;
	onInstanceNavigation?: () => void;
}

const collapseBreakpointPx = 960;

let {
	currentRoute,
	authEnabled,
	userInformationAvailable = false,
	actor,
	onLoggedOut = () => window.location.assign("/"),
	navigationVisible = true,
	onInstanceNavigation,
}: Props = $props();

const homePath = buildHomePath();
const createProcessPath = buildCreateProcessPath();
const processesPath = buildProcessesPath();
const watchersPath = buildWatchersPath();
const skillsPath = buildSkillsPath();
const buckets = [
	{ id: "error", short: "Err", label: "Errors or blocked" },
	{ id: "waiting", short: "Wait", label: "Waiting" },
	{ id: "running", short: "Run", label: "Running or queued" },
	{ id: "future", short: "Fut", label: "Future scheduled" },
] as const;
const scheduleLabels = {
	action: "Scheduled action",
	start: "Scheduled start",
	cron: "Recurring cron",
};

let sidebarCollapsed = $state(false);
let collapseSupported = $state(window.innerWidth > collapseBreakpointPx);
const effectiveSidebarCollapsed = $derived(collapseSupported && sidebarCollapsed);
let openPopover = $state<"processes" | "user" | null>(null);
let selectedType = $state.raw<ProcessSidebarType | null>(null);
let typeSearch = $state("");
let search = $state("");
let bucket = $state<ProcessSidebarBucket | "">("");
let sidebar = $state<HTMLElement>();
let processTrigger = $state<HTMLButtonElement>();
let processPanel = $state<HTMLDivElement>();
let scrollPanel = $state<HTMLDivElement>();
let searchInput = $state<HTMLInputElement>();
let userTriggerRef = $state<HTMLButtonElement | null>(null);
let userPopoverRef = $state<HTMLDivElement | null>(null);
let userInformationOpen = $state(false);
let logoutPending = $state(false);
let logoutError = $state<string | null>(null);
const userName = $derived(authEnabled ? (actor.displayName ?? actor.id) : "Anonymous");
const typeNameCounts = $derived.by(() => {
	const counts = new Map<string, number>();
	for (const { displayName } of $sidebarSummary.types)
		counts.set(displayName, (counts.get(displayName) ?? 0) + 1);
	return counts;
});
const railTypes = $derived(
	$sidebarSummary.types.filter(({ displayName, processId }) =>
		`${displayName} ${processId}`
			.toLocaleLowerCase()
			.includes(typeSearch.trim().toLocaleLowerCase()),
	),
);
const connectionIssue = $derived.by(() => {
	if ($wsStore.status === "connecting" && $wsStore.reconnectCount > 0) {
		return "Trying to reconnect to the server…";
	}
	if (
		$wsStore.status === "disconnected" &&
		($wsStore.serverVersion !== null || $wsStore.reconnectCount > 0)
	) {
		return "Connection lost. We'll keep trying to reconnect.";
	}
	return null;
});

const reconnectCount = derived(wsStore, (state) => state.reconnectCount);
$effect(() => {
	$reconnectCount;
	void refreshProcessSidebar();
});

$effect(() => {
	// Changing routes, drawer visibility, or rail mode dismisses any open popover.
	JSON.stringify(currentRoute);
	navigationVisible;
	effectiveSidebarCollapsed;
	untrack(() => closePopover());
});

$effect(() => () => setProcessSidebarQuery(null));

$effect(() => {
	const panel = processPanel;
	const trigger = processTrigger;
	const shell = sidebar;
	if (!panel || !trigger || !shell || !collapseSupported) return;
	const position = () => {
		panel.style.setProperty("--panel-left", `${shell.getBoundingClientRect().right + 8}px`);
		panel.style.setProperty("--panel-anchor-top", `${trigger.getBoundingClientRect().top}px`);
		panel.style.setProperty("--panel-height", `${panel.getBoundingClientRect().height}px`);
	};
	position();
	const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(position);
	observer?.observe(panel);
	window.addEventListener("resize", position);
	window.addEventListener("scroll", position, true);
	return () => {
		observer?.disconnect();
		window.removeEventListener("resize", position);
		window.removeEventListener("scroll", position, true);
	};
});

$effect(() => {
	if (!openPopover) return;
	const handleDocumentClick = (event: MouseEvent) => {
		if (!(event.target instanceof Node)) return;
		const targets =
			openPopover === "processes"
				? [processPanel, processTrigger]
				: [userPopoverRef, userTriggerRef];
		if (!targets.some((element) => element?.contains(event.target as Node))) closePopover();
	};
	const handleEscape = (event: KeyboardEvent) => {
		if (
			event.key !== "Escape" ||
			event.defaultPrevented ||
			(event.target instanceof Element && event.target.closest("dialog[open]"))
		)
			return;
		event.preventDefault();
		event.stopPropagation();
		closePopover(true);
	};
	document.addEventListener("click", handleDocumentClick, true);
	document.addEventListener("keydown", handleEscape, true);
	return () => {
		document.removeEventListener("click", handleDocumentClick, true);
		document.removeEventListener("keydown", handleEscape, true);
	};
});

function updateCollapseSupport() {
	collapseSupported = window.innerWidth > collapseBreakpointPx;
	if (!collapseSupported) sidebarCollapsed = false;
}

function closePopover(restoreFocus = false) {
	const opener = openPopover === "processes" ? processTrigger : userTriggerRef;
	if (openPopover === "processes") setProcessSidebarQuery(null);
	openPopover = null;
	selectedType = null;
	processTrigger = undefined;
	if (restoreFocus) {
		if (opener?.isConnected) opener.focus();
		else sidebar?.querySelector<HTMLElement>('[data-action="view-all-processes"]')?.focus();
	}
}

function openTypes(trigger: HTMLButtonElement) {
	if (openPopover === "processes") {
		closePopover(true);
		return;
	}
	processTrigger = trigger;
	openPopover = "processes";
	typeSearch = "";
	focusSearch();
}

function openType(type: ProcessSidebarType, trigger: HTMLButtonElement, inPanel: boolean) {
	if (!inPanel) {
		if (openPopover === "processes" && selectedType?.processId === type.processId) {
			closePopover(true);
			return;
		}
		processTrigger = trigger;
		openPopover = "processes";
	}
	selectedType = type;
	search = "";
	bucket = "";
	updateQuery();
	focusSearch();
}

function updateQuery() {
	if (!selectedType) return;
	setProcessSidebarQuery({
		processId: selectedType.processId,
		query: search.trim(),
		bucket: bucket || undefined,
	});
	if (scrollPanel) scrollPanel.scrollTop = 0;
}

function focusSearch() {
	void tick().then(() => searchInput?.focus({ preventScroll: true }));
}

async function backToTypes() {
	const processId = selectedType?.processId;
	selectedType = null;
	setProcessSidebarQuery(null);
	await tick();
	const previous = Array.from(
		processPanel?.querySelectorAll<HTMLButtonElement>("[data-process-type]") ?? [],
	).find((button) => button.dataset.processType === processId);
	(previous ?? searchInput)?.focus();
}

function instancePath(item: ProcessSidebarInstance) {
	return item.kind === "process" || item.kind === "action"
		? buildProcessPath(item.targetId)
		: buildFutureLaunchPath(item.targetId);
}

function isSelected(item: ProcessSidebarInstance) {
	return item.kind === "process" || item.kind === "action"
		? currentRoute.page === "process-detail" && currentRoute.params.instanceId === item.targetId
		: currentRoute.page === "future-launch-detail" &&
				currentRoute.params.futureExecutionId === item.targetId;
}

function instanceStatus(item: ProcessSidebarInstance) {
	if (item.kind === "process")
		return item.status === "blocked" || item.status === "scheduled"
			? item.status
			: formatStatus(item.status);
	const kind = scheduleLabels[item.kind];
	return item.status === "blocked" ? `Blocked · ${kind}` : kind;
}

function openInstance(event: MouseEvent, href: string) {
	if (event.defaultPrevented) return;
	followLink(event, href);
	if (!event.defaultPrevented) return; // Keep native modified-click behavior.
	closePopover(true);
	onInstanceNavigation?.();
}

async function nextPage(event: MouseEvent & { currentTarget: HTMLButtonElement }) {
	const trigger = event.currentTarget;
	const hadFocus = document.activeElement === trigger;
	const processId = selectedType?.processId;
	const previousCount = $sidebarInstances.items.length;
	const loaded = await loadMoreProcessSidebarInstances();
	if (!loaded || !hadFocus) return;
	await tick();
	if (
		selectedType?.processId !== processId ||
		(document.activeElement !== trigger && document.activeElement !== document.body)
	)
		return;
	const rows = scrollPanel?.querySelectorAll<HTMLAnchorElement>(".instance-row");
	const destination = rows?.[previousCount] ?? (trigger.isConnected ? null : searchInput);
	destination?.focus();
}

async function toggleSidebar() {
	if (!collapseSupported) return;
	sidebarCollapsed = !sidebarCollapsed;
	await tick();
	sidebar?.querySelector<HTMLElement>('[data-action="toggle-sidebar"]')?.focus();
}

function toggleUserMenu() {
	const wasOpen = openPopover === "user";
	closePopover();
	if (!wasOpen) openPopover = "user";
	logoutError = null;
}

function showHelp() {
	closePopover();
	openKeyboardShortcutHelp();
}

async function logOut() {
	if (logoutPending) return;
	logoutPending = true;
	logoutError = null;
	try {
		await logout();
		onLoggedOut();
	} catch {
		logoutError = "Couldn't log out. Try again.";
	} finally {
		logoutPending = false;
	}
}
</script>

{#snippet sidebarToggle()}
	{@const rail = effectiveSidebarCollapsed}
	{@const label = rail ? "Open sidebar" : "Collapse sidebar"}
	<button
		type="button"
		class="rail-icon-control"
		class:sidebar-collapse-button={!rail}
		data-action="toggle-sidebar"
		data-pressable="true"
		aria-label={label}
		title={label}
		onclick={toggleSidebar}
	>
		<span class="rail-control-icon" aria-hidden="true">
			<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
				<rect x="3.5" y="4.5" width="17" height="15" rx="2"></rect>
				<path d="M8.5 4.5v15"></path>
				<path d="M14.5 12h4"></path>
				<path d={rail ? "M16.5 10l2 2-2 2" : "M16.5 10l-2 2 2 2"}></path>
			</svg>
		</span>
		{#if rail}<span class="rail-control-label">Open</span>{/if}
	</button>
{/snippet}

{#snippet primaryLink(page: Route["page"], href: string, label: string, action: string | null, icon: Snippet, railLabel = label, railTitle = label)}
	{@const rail = effectiveSidebarCollapsed}
	{@const active = currentRoute.page === page}
	<a
		href={href}
		class={rail ? "rail-icon-control" : "sidebar-nav-link"}
		data-action={action ?? undefined}
		data-pressable={action ? "true" : undefined}
		class:is-active={active}
		aria-current={active ? "page" : undefined}
		aria-label={rail ? railTitle : page === "dashboard" ? label : undefined}
		title={rail ? railTitle : page === "dashboard" ? label : undefined}
		onclick={(event) => followLink(event, href)}
	>
		<span class={rail ? "rail-control-icon" : "sidebar-nav-icon"} aria-hidden="true">{@render icon()}</span>
		<span class={rail ? "rail-control-label" : "sidebar-nav-label"}>{rail ? railLabel : label}</span>
	</a>
{/snippet}

{#snippet dashboardIcon()}
	<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
		<rect x="3.5" y="3.5" width="6.5" height="6.5" rx="1"></rect><rect x="14" y="3.5" width="6.5" height="6.5" rx="1"></rect>
		<rect x="3.5" y="14" width="6.5" height="6.5" rx="1"></rect><rect x="14" y="14" width="6.5" height="6.5" rx="1"></rect>
	</svg>
{/snippet}

{#snippet createProcessIcon()}
	{#if effectiveSidebarCollapsed}
		<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
			<circle cx="12" cy="12" r="8"></circle>
			<path d="M12 8v8"></path><path d="M8 12h8"></path>
		</svg>
	{:else}+{/if}
{/snippet}

{#snippet watchersIcon()}
	{#if effectiveSidebarCollapsed}
		<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
			<path d="M2.5 12s3.5-6 9.5-6 9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6z"></path>
			<circle cx="12" cy="12" r="2.5"></circle>
		</svg>
	{:else}◌{/if}
{/snippet}

{#snippet processesIcon()}
	{#if effectiveSidebarCollapsed}
		<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
			<path d="M5 5.5h14"></path><path d="M5 12h14"></path>
			<path d="M5 18.5h9"></path><path d="M17 17l2 2 2-2"></path>
		</svg>
	{:else}⌘{/if}
{/snippet}

{#snippet wikiIcon()}
	<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v15M12 5C9 3 5 3 2 4v15c3-1 7-1 10 1 3-2 7-2 10-1V4c-3-1-7-1-10 1Z"></path></svg>
{/snippet}

{#snippet skillsIcon()}
	<svg viewBox="0 0 20 20" fill="none">
		<path d="M4 5.5h12M4 10h12M4 14.5h8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" />
	</svg>
{/snippet}

{#snippet typeTable(types: ProcessSidebarType[], inPanel: boolean)}
	<div class="matrix-heading type-grid">
		<span>{inPanel ? "Process type" : "Processes"}</span>
		{#each buckets as column (column.id)}
			<abbr title={column.label} aria-label={column.label}>{column.short}</abbr>
		{/each}
	</div>
	{#each types as type (type.processId)}
		{@const duplicate = (typeNameCounts.get(type.displayName) ?? 0) > 1}
		{@const expanded = openPopover === "processes" && selectedType?.processId === type.processId}
		<button
			type="button"
			class="type-row type-grid"
			data-process-type={type.processId}
			data-pressable="true"
			aria-expanded={inPanel ? undefined : expanded}
			aria-haspopup={inPanel ? undefined : "dialog"}
			aria-controls={!inPanel && expanded ? "processes-popover" : undefined}
			aria-label={`${type.displayName}${duplicate ? ` (${type.processId})` : ""}: ${buckets.map(({id, label}) => `${type.counts[id]} ${label.toLowerCase()}`).join(", ")}`}
			title={type.displayName}
			onclick={(event) => openType(type, event.currentTarget, inPanel)}
		>
			<span class="type-name">{type.displayName}{#if duplicate}<small>{type.processId}</small>{/if}</span>
			{#each buckets as column (column.id)}
				<span class="matrix-count" class:zero={!type.counts[column.id]} data-bucket={column.id} aria-hidden="true">{type.counts[column.id] || "—"}</span>
			{/each}
		</button>
	{/each}
	{#if $sidebarSummary.error}
		<p class="group-error" role="status">{$sidebarSummary.error} <button class="small-action" type="button" onclick={loadProcessSidebarSummary}>Retry</button></p>
	{:else if $sidebarSummary.loading && types.length === 0}
		<p class="empty-state" role={inPanel ? "status" : undefined}>Loading process types…</p>
	{:else if types.length === 0}
		<p class="empty-state" role={inPanel ? "status" : undefined}>{inPanel && typeSearch.trim() ? "No matching process types." : "No current or scheduled processes."}</p>
	{/if}
{/snippet}

{#snippet instanceList()}
	{#each $sidebarInstances.items as item (`${item.kind}:${item.id}`)}
		{@const href = instancePath(item)}
		{@const selected = isSelected(item)}
		{@const turn = item.selectedTurnId ? formatTurnId(item.selectedTurnId) : null}
		<a
			href={href}
			class="instance-row"
			class:is-selected={selected}
			aria-current={selected ? "page" : undefined}
			data-pressable="true"
			title={item.title}
			onclick={(event) => openInstance(event, href)}
		>
			<span class="instance-heading">
				<span class="instance-title">{item.title}</span>
				{#if item.kind === "process"}
					<time class="instance-time" datetime={item.at} title={formatLocalDateTime(item.at)}>{formatRelativeTime(item.at)}</time>
				{/if}
			</span>
			<span class="instance-meta">
				<span>{instanceStatus(item)}</span>
				{#if turn}
					<span aria-hidden="true">·</span>
					<span class="turn" class:failed={item.status === "error"} class:waiting={item.status === "waiting"}>{turn}</span>
				{/if}
				{#if item.kind !== "process"}
					<span aria-hidden="true">·</span>
					<time class="instance-time" datetime={item.at}>{item.kind === "action" ? formatLocalDateTime24Hour(item.at) : formatLocalDateTime(item.at)}</time>
				{/if}
			</span>
		</a>
	{/each}
	{#if $sidebarInstances.error}
		<p class="group-error" role="status">{$sidebarInstances.error}</p>
	{:else if $sidebarInstances.loading && $sidebarInstances.items.length === 0}
		<p class="empty-state" role="status">Loading process instances…</p>
	{:else if $sidebarInstances.items.length === 0}
		<p class="empty-state" role="status">{search.trim() || bucket ? "No matching processes." : "No current or scheduled processes of this type."}</p>
	{/if}
	{#if $sidebarInstances.error || $sidebarInstances.nextOffset !== null}
		<button class="small-action load-more" type="button" aria-disabled={$sidebarInstances.loading} onclick={nextPage}>
			{$sidebarInstances.loading ? "Loading…" : $sidebarInstances.error ? "Retry" : "Load more"}
		</button>
	{/if}
{/snippet}

<svelte:window onresize={updateCollapseSupport} />

<aside
	class="sidebar"
	bind:this={sidebar}
	data-column="sidebar"
	data-sidebar-state={effectiveSidebarCollapsed ? "collapsed" : "expanded"}
>
	{#if effectiveSidebarCollapsed}
		<div class="collapsed-rail">
			{@render sidebarToggle()}

			{@render primaryLink("dashboard", homePath, "Dashboard", "view-dashboard", dashboardIcon)}
			{@render primaryLink("home", createProcessPath, "Start a process", "create-process", createProcessIcon, "New", "Start process")}
			{@render primaryLink("watchers", watchersPath, "Watchers", "view-watchers", watchersIcon, "Watch")}
			{@render primaryLink("wiki", "/wiki", "Solution wikis", null, wikiIcon, "Wikis")}
			{@render primaryLink("processes", processesPath, "All processes", "view-all-processes", processesIcon, "All")}

			<button
				type="button"
				class="rail-icon-control"
				class:is-active={currentRoute.page === "process-detail" || currentRoute.page === "future-launch-detail"}
				class:has-issue={Boolean(connectionIssue || $sidebarSummary.error)}
				data-action="sidebar-processes"
				data-pressable="true"
				aria-haspopup="dialog"
				aria-controls={openPopover === "processes" ? "processes-popover" : undefined}
				aria-expanded={openPopover === "processes"}
				aria-label="Processes"
				title={connectionIssue ? `Processes — ${connectionIssue}` : "Processes"}
				onclick={(event) => openTypes(event.currentTarget)}
			>
				<span class="rail-control-icon" aria-hidden="true">
					<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
						<rect x="4" y="4" width="16" height="16" rx="2" />
						<path d="M4 9.5h16M4 14.5h16M13 4v16" />
					</svg>
				</span>
				<span class="rail-control-label">Processes</span>
			</button>
		</div>
	{:else}
		<div class="expanded-sidebar-content">
			<div class="sidebar-header">
				<div class="sidebar-topbar">
					<a href={homePath} class="sidebar-brand" onclick={(event) => followLink(event, homePath)}>
						Leitwerk
					</a>
					{#if collapseSupported}
						{@render sidebarToggle()}
					{/if}
				</div>

				<nav class="sidebar-primary-nav" aria-label="Primary sidebar">
					{@render primaryLink("dashboard", homePath, "Dashboard", "view-dashboard", dashboardIcon)}
					{@render primaryLink("home", createProcessPath, "Start a process", "create-process", createProcessIcon)}
					{@render primaryLink("processes", processesPath, "All processes", "view-all-processes", processesIcon)}
					{@render primaryLink("wiki", "/wiki", "Solution wikis", null, wikiIcon)}
					<a href="/settings" class="sidebar-nav-link" data-action="view-settings" data-pressable="true" class:is-active={currentRoute.page === "settings"} aria-current={currentRoute.page === "settings" ? "page" : undefined} onclick={(event) => followLink(event, "/settings")}>
						<span class="sidebar-nav-icon" aria-hidden="true"><svg viewBox="0 0 20 20" fill="none"><path d="M4 5h12M4 10h12M4 15h12M7 3v4M13 8v4M8 13v4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" /></svg></span><span class="sidebar-nav-label">Settings</span>
					</a>
					{@render primaryLink("skills", skillsPath, "Skills", "view-skills", skillsIcon)}
					{@render primaryLink("watchers", watchersPath, "Watchers", "view-watchers", watchersIcon)}
				</nav>
			</div>

			<section class="sidebar-scroll" aria-label="Processes">
				{@render typeTable($sidebarSummary.types, false)}
			</section>
		</div>
		{#if connectionIssue}
			<p class="connection-status" role="status">{connectionIssue}</p>
		{/if}
	{/if}

	{#if openPopover === "processes"}
		<div
			id="processes-popover"
			class="processes-popover"
			class:type-overview={!selectedType}
			data-section="processes-popover"
			role="dialog"
			aria-labelledby="processes-popover-title"
			bind:this={processPanel}
		>
			<div class="popover-header">
				<div class="popover-title-line">
					{#if selectedType && effectiveSidebarCollapsed}
						<button class="small-action icon-action" type="button" aria-label="Back to process types" title="Back to process types" onclick={backToTypes}>←</button>
					{/if}
					<h2 id="processes-popover-title" title={selectedType?.displayName}>{selectedType?.displayName ?? "Processes"}</h2>
					<button class="small-action icon-action" type="button" aria-label="Close process popover" title="Close" onclick={() => closePopover(true)}>×</button>
				</div>
				<div class="popover-controls">
					{#if selectedType}
						<input type="search" aria-label="Search instances" placeholder="Search instances…" maxlength="200" autocomplete="off" bind:this={searchInput} bind:value={() => search, (value) => { search = value; updateQuery(); }} />
						<select aria-label="Filter by status" bind:value={() => bucket, (value) => { bucket = value; updateQuery(); }}>
							<option value="">All statuses</option>
							{#each buckets as status (status.id)}
								<option value={status.id}>{status.label}</option>
							{/each}
						</select>
					{:else}
						<input type="search" aria-label="Search process types" placeholder="Search process types…" autocomplete="off" bind:this={searchInput} bind:value={typeSearch} />
					{/if}
				</div>
				{#if connectionIssue}
					<p class="connection-status" role="status">{connectionIssue}</p>
				{/if}
			</div>
			<div class="popover-scroll" bind:this={scrollPanel}>
				{#if selectedType}
					{@render instanceList()}
				{:else}
					{@render typeTable(railTypes, true)}
				{/if}
			</div>
		</div>
	{/if}

	<div class="sidebar-footer" class:is-collapsed={effectiveSidebarCollapsed}>
			<button
				type="button"
				class="user-trigger"
				class:is-collapsed={effectiveSidebarCollapsed}
				data-action="user-menu"
				data-pressable="true"
				aria-haspopup="dialog"
				aria-controls="user-menu-popover"
				aria-expanded={openPopover === "user"}
				aria-label={`User menu for ${userName}`}
				title={userName}
				bind:this={userTriggerRef}
				onclick={toggleUserMenu}
			>
				<span class="footer-icon" aria-hidden="true">
					<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
						<circle cx="12" cy="8" r="3.25"></circle>
						<path d="M5.5 19c.7-3.4 3-5.25 6.5-5.25s5.8 1.85 6.5 5.25"></path>
					</svg>
				</span>
				{#if !effectiveSidebarCollapsed}<span class="user-name">{userName}</span>{/if}
			</button>

			{#if openPopover === "user"}
				<div
					id="user-menu-popover"
					class="user-popover"
					class:is-collapsed={effectiveSidebarCollapsed}
					data-section="user-menu-popover"
					role="dialog"
					aria-modal="false"
					aria-label={`User options for ${userName}`}
					bind:this={userPopoverRef}
				>
					{#if authEnabled && userInformationAvailable}
						<button type="button" class="user-popover-action" onclick={() => { closePopover(); userInformationOpen = true; }}>User information</button>
					{/if}
					<a class="user-popover-action" href="/account/api-tokens" onclick={(event) => { closePopover(); followLink(event, "/account/api-tokens"); }}>API tokens</a>
 <button type="button" class="user-popover-action" onclick={showHelp}>Show help</button>
 {#if authEnabled}
					<button
						type="button"
						class="user-popover-action"
						disabled={logoutPending}
						onclick={logOut}
					>
						{logoutPending ? "Logging out…" : "Log out"}
					</button>
					{#if logoutError}<p class="logout-error" role="alert">{logoutError}</p>{/if}
 {/if}
				</div>
			{/if}
	</div>
</aside>

{#if userInformationOpen}
	<UserInformationDialog onClose={() => { userInformationOpen = false; }} />
{/if}

<style>
	.sidebar {
		--sidebar-expanded-width: 260px;
		--sidebar-collapsed-width: 64px;
		display: flex;
		flex: 0 0 var(--sidebar-expanded-width);
		flex-direction: column;
		width: var(--sidebar-expanded-width);
		min-width: var(--sidebar-expanded-width);
		max-width: var(--sidebar-expanded-width);
		height: 100%;
		min-height: 0;
		padding: 16px var(--space-xs) 20px;
		border-right: 1px solid var(--chronicle-border);
		background: var(--chronicle-sidebar-surface);
		position: relative;
		overflow: visible;
	}

	.sidebar[data-sidebar-state="collapsed"] {
		flex-basis: var(--sidebar-collapsed-width);
		width: var(--sidebar-collapsed-width);
		min-width: var(--sidebar-collapsed-width);
		max-width: var(--sidebar-collapsed-width);
		padding: 16px 8px;
		overflow: visible;
		align-items: center;
	}

	.sidebar-header {
		display: grid;
		gap: 12px;
		margin-bottom: 18px;
	}

	.sidebar-topbar {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 12px;
	}

	.sidebar-brand {
		min-width: 0;
		color: var(--chronicle-text);
		font-family: var(--font-display);
		font-size: 1.3rem;
		font-weight: 700;
		letter-spacing: -0.02em;
		text-decoration: none;
	}

	.sidebar-brand:hover {
		color: color-mix(in srgb, var(--chronicle-text) 82%, var(--chronicle-accent) 18%);
	}

	.rail-icon-control {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		grid-template-rows: 20px auto;
		place-items: center;
		gap: 2px;
		width: 48px;
		min-height: 48px;
		padding: 5px 2px 4px;
		border: 1px solid transparent;
		border-radius: 12px;
		background: transparent;
		color: var(--chronicle-text-faint);
		text-decoration: none;
		cursor: pointer;
		position: relative;
	}

	.rail-icon-control:hover,
	.rail-icon-control.is-active,
	.rail-icon-control[aria-expanded="true"],
	.sidebar-nav-link:hover,
	.sidebar-nav-link.is-active,
	.user-trigger:hover,
	.user-trigger[aria-expanded="true"] {
		border-color: color-mix(in srgb, var(--chronicle-border) 72%, transparent 28%);
		background: color-mix(in srgb, var(--chronicle-card-surface) 78%, transparent 22%);
		color: var(--chronicle-text);
	}

	.rail-icon-control.is-active,
	.rail-icon-control[aria-expanded="true"] {
		border-color: color-mix(in srgb, var(--chronicle-accent) 24%, var(--chronicle-border) 76%);
		background: color-mix(in srgb, var(--chronicle-accent) 9%, var(--chronicle-card-surface) 91%);
	}

	.sidebar-collapse-button {
		grid-template-rows: 1fr;
	}

	.rail-control-icon,
	.rail-icon-control svg {
		width: 19px;
		height: 19px;
	}

	.rail-control-label {
		color: currentColor;
		font-size: 0.5625rem;
		font-weight: 650;
		line-height: 1;
		white-space: nowrap;
	}

	.rail-icon-control.has-issue::after {
		content: "";
		position: absolute;
		top: 5px;
		right: 6px;
		width: 6px;
		height: 6px;
		border-radius: 999px;
		background: var(--chronicle-danger);
		box-shadow: 0 0 0 1.5px var(--chronicle-sidebar-surface);
	}

	.sidebar-primary-nav {
		display: grid;
		gap: 4px;
	}

	.sidebar-nav-link {
		display: grid;
		grid-template-columns: 24px minmax(0, 1fr);
		gap: 10px;
		align-items: center;
		min-height: 38px;
		padding: 7px 9px;
		border: 1px solid transparent;
		border-radius: 12px;
		color: var(--chronicle-text-muted);
		text-decoration: none;
	}

	.sidebar-nav-link.is-active {
		background: color-mix(in srgb, var(--chronicle-accent) 9%, var(--chronicle-card-surface) 91%);
		border-color: color-mix(in srgb, var(--chronicle-accent) 25%, var(--chronicle-border) 75%);
	}

	.sidebar-nav-icon {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		width: 22px;
		height: 22px;
		border-radius: 7px;
		color: inherit;
		font-size: 0.92rem;
		font-weight: 750;
		line-height: 1;
	}

	.sidebar-nav-icon svg {
		width: 18px;
		height: 18px;
	}

	.sidebar-nav-label {
		min-width: 0;
		overflow: hidden;
		font-size: 0.9rem;
		font-weight: 620;
		line-height: 1.3;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.expanded-sidebar-content {
		display: flex;
		flex: 1;
		flex-direction: column;
		min-height: 0;
	}

	.sidebar-scroll {
		flex: 1;
		min-height: 0;
		overflow-y: auto;
		overscroll-behavior: contain;
	}

	.collapsed-rail {
		display: flex;
		flex: 1;
		width: 100%;
		min-height: 0;
		flex-direction: column;
		align-items: center;
		gap: 6px;
		overflow-y: auto;
		scrollbar-width: thin;
	}

	.sidebar-footer {
		position: relative;
		flex: 0 0 auto;
		margin-top: 12px;
		padding-top: 12px;
		border-top: 1px solid color-mix(in srgb, var(--chronicle-border) 72%, transparent 28%);
		z-index: 3;
	}

	.sidebar-footer.is-collapsed {
		width: 48px;
		padding-top: 8px;
	}

	.user-trigger {
		display: grid;
		grid-template-columns: 30px minmax(0, 1fr);
		align-items: center;
		gap: 9px;
		width: 100%;
		min-height: 42px;
		padding: 5px 8px;
		border: 1px solid transparent;
		border-radius: var(--radius-sm);
		background: transparent;
		color: var(--chronicle-text-muted);
		font-weight: 620;
		text-align: left;
		cursor: pointer;
	}

	.user-trigger.is-collapsed {
		display: grid;
		grid-template-columns: 1fr;
		place-items: center;
		width: 48px;
		height: 48px;
		padding: 0;
	}

	.footer-icon,
	.footer-icon svg {
		display: block;
		width: 20px;
		height: 20px;
	}

	.footer-icon {
		justify-self: center;
	}

	.user-name {
		min-width: 0;
		overflow: hidden;
		font-size: 0.875rem;
		line-height: 1.35;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.user-popover {
		position: absolute;
		left: 0;
		bottom: calc(100% + 8px);
		display: grid;
		gap: 4px;
		width: 100%;
		padding: 6px;
		border: 1px solid var(--chronicle-border);
		border-radius: 14px;
		background: var(--chronicle-card-surface);
		box-shadow: var(--chronicle-shadow-soft);
		z-index: 5;
	}

	.user-popover.is-collapsed {
		left: calc(100% + 12px);
		bottom: 0;
		width: 180px;
	}

	.user-popover-action {
 display: block;
 text-decoration: none;
		width: 100%;
		min-height: 38px;
		padding: 8px 10px;
		border: 0;
		border-radius: 10px;
		background: transparent;
		color: var(--chronicle-text);
		font-size: 0.875rem;
		font-weight: 620;
		text-align: left;
		cursor: pointer;
	}

	.user-popover-action:hover:not(:disabled) {
		background: var(--chronicle-panel-muted);
	}

	.user-popover-action:disabled {
		cursor: wait;
		opacity: 0.58;
	}

	.logout-error {
		margin: 4px 8px 6px;
		color: var(--chronicle-danger-text);
		font-size: var(--type-caption);
		line-height: 1.4;
	}

	.type-grid {
		display: grid;
		grid-template-columns: minmax(0, 1fr) repeat(4, 1.7rem);
		gap: 2px;
		align-items: center;
		padding-inline: 6px;
	}

	.matrix-heading {
		position: sticky;
		top: 0;
		z-index: 1;
		padding-block: 6px;
		border-inline: 1px solid transparent;
		background: var(--chronicle-sidebar-surface);
		color: var(--chronicle-text-muted);
		font-size: var(--type-caption);
		font-weight: 650;
	}

	.matrix-heading abbr,
	.matrix-count {
		text-align: right;
		text-decoration: none;
	}

	.type-row {
		width: 100%;
		min-height: 36px;
		padding-block: 5px;
		border: 1px solid transparent;
		border-radius: var(--radius-sm);
		background: transparent;
		color: var(--chronicle-text);
		font-size: var(--type-body-sm);
		text-align: left;
		cursor: pointer;
	}

	.type-name,
	.instance-title {
		min-width: 0;
		font-weight: 620;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.type-name small {
		display: block;
		overflow: hidden;
		text-overflow: ellipsis;
		color: var(--chronicle-text-muted);
	}

	.matrix-count {
		font-size: var(--type-caption);
		font-weight: 650;
		font-variant-numeric: tabular-nums;
	}

	.matrix-count[data-bucket="error"] { color: var(--chronicle-danger-text); }
	.matrix-count[data-bucket="waiting"] { color: var(--chronicle-attention); }
	.matrix-count[data-bucket="running"] { color: var(--chronicle-accent); }
	.matrix-count[data-bucket="future"] { color: var(--chronicle-success); }
	.matrix-count.zero { color: var(--chronicle-text-faint); font-weight: 400; }

	.processes-popover {
		--panel-edge: 8px;
		--panel-left: calc(var(--sidebar-expanded-width) + var(--panel-edge));
		position: fixed;
		z-index: 45;
		left: var(--panel-left);
		top: clamp(var(--panel-edge), var(--panel-anchor-top, var(--panel-edge)), calc(100dvh - var(--panel-height, 0px) - var(--panel-edge)));
		width: min(600px, calc(100vw - var(--panel-left) - var(--panel-edge)));
		max-height: calc(100dvh - 2 * var(--panel-edge));
		display: flex;
		flex-direction: column;
		overflow: hidden;
		border-radius: var(--radius-md);
		border: 1px solid var(--chronicle-border);
		background: var(--chronicle-card-surface);
		box-shadow: var(--chronicle-shadow);
	}

	.processes-popover.type-overview {
		width: min(350px, calc(100vw - var(--panel-left) - var(--panel-edge)));
	}

	.popover-header {
		display: grid;
		gap: 6px;
		padding: 8px 10px;
		border-bottom: 1px solid var(--chronicle-border);
	}

	.popover-title-line,
	.popover-controls,
	.instance-heading,
	.instance-meta {
		display: flex;
		align-items: baseline;
		gap: 6px;
	}

	.popover-title-line { align-items: center; }
	.popover-controls { align-items: stretch; }

	.popover-title-line h2 {
		flex: 1;
		min-width: 0;
		margin: 0;
		font-size: var(--type-body-lg);
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.popover-controls input,
	.popover-controls select,
	.small-action {
		min-width: 0;
		min-height: 34px;
		padding: 4px 8px;
		border: 1px solid var(--chronicle-border);
		border-radius: var(--radius-sm);
		background: var(--chronicle-card-surface);
		color: var(--chronicle-text);
		font-size: var(--type-body-sm);
	}

	.popover-controls input { flex: 1; }
	.popover-controls select { max-width: 53%; }
	.small-action { cursor: pointer; font-weight: 600; }
	.small-action:hover { background: var(--chronicle-panel-muted); }
	.small-action[aria-disabled="true"] { cursor: wait; }
	.icon-action { min-width: 32px; min-height: 30px; font-size: 1rem; }
	.load-more { margin: 4px 6px; }

	.popover-scroll {
		min-height: 0;
		overflow-y: auto;
		overscroll-behavior: contain;
		padding: 4px 6px;
	}

	.popover-scroll .matrix-heading { background: var(--chronicle-card-surface); }

	.instance-row {
		display: grid;
		align-content: center;
		gap: 2px;
		min-height: 44px;
		padding: 5px 8px;
		border: 1px solid transparent;
		border-radius: var(--radius-sm);
		color: var(--chronicle-text);
		font-size: var(--type-body);
		text-decoration: none;
	}

	.instance-row.is-selected,
	.instance-row:hover,
	.type-row[aria-expanded="true"],
	.type-row:hover {
		border-color: color-mix(in srgb, var(--chronicle-accent) 20%, var(--chronicle-border));
		background: color-mix(in srgb, var(--chronicle-accent) 7%, var(--chronicle-card-surface));
	}

	.type-row:focus-visible,
	.instance-row:focus-visible {
		outline: 2px solid var(--chronicle-accent);
		outline-offset: -2px;
	}

	.instance-title { flex: 1; }
	.instance-meta, .instance-time { color: var(--chronicle-text-muted); font-size: var(--type-caption); }
	.instance-meta { flex-wrap: wrap; column-gap: 5px; row-gap: 2px; }
	.instance-time { flex: none; font-variant-numeric: tabular-nums; }
	.turn { overflow-wrap: anywhere; }
	.turn.failed, .turn.waiting { padding-inline: 4px; border-radius: 4px; font-weight: 650; }
	.turn.failed { color: var(--chronicle-danger-text); background: var(--chronicle-danger-surface-soft); }
	.turn.waiting {
		color: color-mix(in srgb, var(--chronicle-attention) 73%, var(--chronicle-text));
		background: color-mix(in srgb, var(--chronicle-attention) 12%, var(--chronicle-card-surface));
	}

	.group-error, .empty-state, .connection-status {
		margin: 0;
		padding: 6px;
		font-size: var(--type-body-sm);
		line-height: 1.4;
		color: var(--chronicle-text-muted);
	}
	.group-error, .connection-status { color: var(--chronicle-danger-text); }

	@media (max-width: 960px) {
		.sidebar,
		.sidebar[data-sidebar-state="collapsed"] {
			flex: none;
			width: 100%;
			max-width: none;
			min-width: 0;
			height: 100%;
			padding: max(16px, env(safe-area-inset-top)) max(14px, env(safe-area-inset-right)) max(16px, env(safe-area-inset-bottom)) max(14px, env(safe-area-inset-left));
			border-right: 0;
			border-bottom: 0;
			overflow: hidden;
			align-items: stretch;
		}

		.sidebar-header {
			margin-bottom: 16px;
			padding-right: 48px;
		}

		.expanded-sidebar-content {
			display: block;
			overflow-y: auto;
			overscroll-behavior: contain;
		}

		.sidebar-scroll { overflow: visible; }

		.processes-popover {
			position: absolute;
			inset: calc(62px + env(safe-area-inset-top)) 8px auto;
			width: auto;
			max-height: calc(100% - 70px - env(safe-area-inset-top) - env(safe-area-inset-bottom));
		}

		.type-row,
		.popover-controls input,
		.popover-controls select,
		.small-action { min-height: 44px; }
		.popover-controls input, .popover-controls select { font-size: 1rem; }
		.icon-action { min-width: 44px; }
	}
</style>
