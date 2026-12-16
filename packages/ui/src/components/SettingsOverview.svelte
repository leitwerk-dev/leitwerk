<script lang="ts">
import type {
	SettingChoice,
	SettingsOverviewResponse,
	SettingsScopeOverview,
	SettingsScopesResponse,
} from "@leitwerk-dev/protocol/http-contracts";
import { onMount, type Snippet, tick } from "svelte";
import { locationStore, navigate } from "../lib/router.svelte.js";
import { fetchSettingsOverview, onSettingsChanged } from "../lib/settings.js";
import ExternalLink from "./ExternalLink.svelte";

let {
	scopeType,
	overview,
	label,
	subjects,
	selected,
	panelOpen,
	refreshVersion = 0,
	onSelect,
	onClose,
	children,
	refresh,
}: {
	scopeType: string;
	overview?: SettingsScopeOverview;
	label: string;
	subjects: SettingsScopesResponse["subjects"];
	selected: string;
	panelOpen: boolean;
	refreshVersion?: number;
	onSelect: (id: string) => void;
	onClose: () => void;
	children?: Snippet;
	refresh?: Snippet;
} = $props();
let items = $state<SettingsOverviewResponse["items"]>([]);
let loading = $state(true);
let error = $state("");
let loadId = 0;
const params = $derived(new URL($locationStore, window.location.origin).searchParams);
const query = $derived(params.get("q") ?? "");
const filter = $derived(params.get("filter") ?? "all");
const project = $derived(params.get("project") ?? "");
const mapping = $derived(items.some((item) => item.mapping !== undefined));
const statusLabels = {
	all: "All",
	loading: "Loading…",
	unavailable: "Unavailable",
	error: "Needs attention",
	mapped: "Mapped",
	unmapped: "Unmapped",
	customized: "Customized",
	defaults: "Using defaults",
};
function status(summary?: SettingsOverviewResponse["items"][number]): keyof typeof statusLabels {
	if (!summary) return loading ? "loading" : "unavailable";
	if (summary.errors.length) return "error";
	if (!mapping) return summary.customized.length ? "customized" : "defaults";
	if (!summary.mapping) return "unavailable";
	return summary.mapping.length ? "mapped" : "unmapped";
}
const rows = $derived.by(() => {
	const summaries = new Map(items.map((item) => [item.subjectId, item]));
	const separator = overview?.labelSeparator;
	return [...subjects]
		.sort((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id))
		.map((subject) => {
			const summary = summaries.get(subject.id);
			const [parent, ...name] = separator ? subject.label.split(separator) : [subject.label];
			return {
				...subject,
				summary,
				status: status(summary),
				project: overview?.parentLabel && name.length ? parent : "",
				name: name.join(separator) || subject.label,
			};
		});
});
const selectedRow = $derived(rows.find((row) => row.id === selected));
const projects = $derived([...new Set(rows.map((row) => row.project).filter(Boolean))].sort());
const projectRows = $derived(rows.filter((row) => !project || row.project === project));
const counts = $derived.by(() => {
	const totals: Record<string, number> = { all: projectRows.length };
	for (const { status } of projectRows) totals[status] = (totals[status] ?? 0) + 1;
	return totals;
});
const filters = $derived<(keyof typeof statusLabels)[]>(
	mapping ? ["all", "mapped", "unmapped"] : ["all", "customized", "defaults"],
);
const matches = $derived.by(() => {
	const needle = query.trim().toLowerCase();
	return needle
		? projectRows.filter(({ label, summary }) =>
				[
					label,
					...(summary?.mapping?.map((choice) => choice.label) ?? []),
					...(summary?.customized ?? []),
				]
					.join(" ")
					.toLowerCase()
					.includes(needle),
			)
		: projectRows;
});
const visibleRows = $derived(matches.filter((row) => filter === "all" || row.status === filter));
const nextUnmapped = $derived(
	matches.find((row) => row.id !== selected && row.status === "unmapped"),
);
function update(key: string, value: string, replace = false) {
	const url = new URL($locationStore, window.location.origin);
	url.pathname = "/settings";
	url.searchParams.set("scope", selected);
	if (value && (key !== "filter" || value !== "all")) url.searchParams.set(key, value);
	else url.searchParams.delete(key);
	navigate(`${url.pathname}${url.search}`, { replace });
}
async function reload() {
	const id = ++loadId;
	error = "";
	try {
		const result = await fetchSettingsOverview(scopeType);
		if (id === loadId) items = result.items;
	} catch (caught) {
		if (id === loadId)
			error = caught instanceof Error ? caught.message : "Could not load settings overview";
	} finally {
		if (id === loadId) loading = false;
	}
}
$effect(() => {
	const type = scopeType;
	void refreshVersion;
	if (!type) return;
	loading = true;
	void reload();
});
onMount(() => {
	const unsubscribe = onSettingsChanged(() => {
		void reload();
	});
	return () => {
		loadId++;
		unsubscribe();
	};
});
function repositoryHref(choice: SettingChoice): string | undefined {
	try {
		const value = JSON.parse(choice.value);
		if (typeof value.origin !== "string" || typeof value.projectId !== "number") return;
		const url = new URL(value.origin);
		if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) return;
		url.pathname = `/projects/${value.projectId}`;
		url.search = "";
		url.hash = "";
		return url.toString();
	} catch {
		return;
	}
}
async function close() {
	onClose();
	await tick();
	(
		document.getElementById(`settings-row-${selected}`) ??
		document.getElementById("settings-search")
	)?.focus();
}
</script>

<div class="settings-overview" class:editing={panelOpen}>
<div class="overview-header"><div><h2>{label}</h2><p aria-live="polite">{#if loading}Loading overview…{:else if error}Overview unavailable{:else if mapping}{counts.mapped ?? 0} of {projectRows.length} {overview?.itemLabelPlural.toLowerCase() ?? "entries"} mapped · {counts.unmapped ?? 0} unmapped{:else}{projectRows.length} {label.toLowerCase()} · {counts.customized ?? 0} customized{/if}{#if counts.error} · {counts.error} need attention{/if}</p></div>{@render refresh?.()}</div>
{#if error}<div class="overview-error" role="alert">{error} <button type="button" onclick={reload}>Retry overview</button></div>{/if}
<div class="toolbar"><div class="search"><label for="settings-search">Search {overview?.itemLabelPlural.toLowerCase() ?? "entries"}</label><input id="settings-search" type="search" placeholder={mapping ? "Component or repository…" : "Repository or setting…"} value={query} oninput={(event) => update("q", event.currentTarget.value, true)} /></div>{#if projects.length}<div class="project"><label for="settings-project">{overview?.parentLabel ?? "Group"}</label><select id="settings-project" value={project} onchange={(event) => update("project", event.currentTarget.value)}><option value="">All {(overview?.parentLabel ?? "group").toLowerCase()}s</option>{#each projects as name}<option value={name}>{name}</option>{/each}</select></div>{/if}</div>
<div class="filters" role="group" aria-label="Filter settings">{#each filters as option}<button type="button" aria-pressed={filter === option} onclick={() => update("filter", option)}>{statusLabels[option]} <span>{counts[option] ?? 0}</span></button>{/each}</div>
<div class="overview-layout" class:panel-open={panelOpen}>
 <div class="inventory">
  <table><caption class="sr-only">{label} settings overview</caption><thead><tr><th scope="col">{overview?.itemLabel ?? "Name"}</th><th scope="col">Status</th><th scope="col">{mapping ? "Repositories" : "Settings"}</th></tr></thead><tbody>
  {#each visibleRows as row (row.id)}
   <tr class:selected={panelOpen && row.id === selected}>
    <th scope="row"><button type="button" id={`settings-row-${row.id}`} aria-expanded={panelOpen && row.id === selected} aria-controls={panelOpen ? "settings-editor" : undefined} onclick={() => onSelect(row.id)}>{row.name}</button>{#if row.project}<small>{row.project}</small>{/if}{#if !row.active}<small>Inactive scope</small>{/if}</th>
    <td><span class="status" class:mapped={row.status === "mapped"} class:attention={row.status === "error"}>{statusLabels[row.status]}</span></td>
    <td>
     {#if row.summary?.mapping?.length}
      {#each row.summary.mapping as choice}
       {@const href = repositoryHref(choice)}
       {@const repository = choice.label.split(" · ")[0]}
       <div class="repository" title={choice.label}>
        {#if href}<ExternalLink {href} label={repository} resourceType="project" />{:else}{repository}{/if}
       </div>
      {/each}
     {:else if row.summary?.errors.length}
      <span class="muted">Open to review</span>
     {:else if row.summary?.mapping !== undefined}
      <span class="muted">No repository selected</span>
     {:else if row.summary?.customized.length}
      <span>{row.summary.customized.join(", ")}</span>
     {:else}
      <span class="muted">{mapping ? "No repository selected" : "Inherited settings"}</span>
     {/if}
    </td>
   </tr>
  {/each}
  </tbody></table>
  {#if !visibleRows.length && !loading}<div class="empty"><h3>{query || filter !== "all" || project ? "No matching entries" : "No entries yet"}</h3><p>{query || filter !== "all" || project ? "Change your search or filters to see more entries." : "Refresh sources to discover settings scopes."}</p></div>{/if}
 </div>
 {#if panelOpen}<aside id="settings-editor" aria-label="Settings editor"><div class="editor-heading"><div><h3 tabindex="-1" id="settings-editor-heading">{selectedRow?.name ?? "Settings"}</h3><p>{selectedRow?.project || label}</p></div><button type="button" onclick={close}>Close</button></div>{#if mapping && nextUnmapped}<button class="next" type="button" onclick={() => onSelect(nextUnmapped.id)}>Next unmapped {overview?.itemLabel.toLowerCase() ?? "entry"}</button>{/if}{@render children?.()}</aside>{/if}
</div>

</div>

<style>
h2 { margin: 0; font-size: var(--type-title-sm); }
h3 { margin: 0; font-size: var(--type-body-lg); overflow-wrap: anywhere; }
p { margin: .5rem 0 0; color: var(--chronicle-text-muted); line-height: 1.5; }
.overview-header { display: flex; align-items: center; justify-content: space-between; gap: 1rem; margin: 1.75rem 0 1.25rem; }
.toolbar { display: flex; gap: 1rem; align-items: end; }
.search { flex: 1; }
.project { min-width: 140px; }
label { display: block; margin-bottom: .5rem; font-size: var(--type-body-sm); font-weight: 600; }
input, select, button { min-height: 44px; padding: .65rem .8rem; border: 1px solid var(--chronicle-border-strong); border-radius: var(--radius-sm); background: var(--chronicle-panel-surface); color: var(--chronicle-text); font: inherit; }
input, select { width: 100%; min-width: 0; }
button { cursor: pointer; }
button:hover { background: var(--chronicle-panel-muted); }
.filters { display: flex; flex-wrap: wrap; gap: .35rem; margin: 1rem 0; }
.filters button { border-color: transparent; background: transparent; font-size: var(--type-body-sm); }
.filters button[aria-pressed="true"] { background: var(--chronicle-accent-soft); color: var(--chronicle-accent); font-weight: 600; }
.filters span { margin-left: .5rem; font-variant-numeric: tabular-nums; }
.overview-layout { display: grid; grid-template-columns: minmax(0, 1fr); align-items: start; border-top: 1px solid var(--chronicle-border); }
.overview-layout.panel-open { grid-template-columns: minmax(0, 1fr) minmax(320px, .85fr); }
.inventory { min-width: 0; container-type: inline-size; }
table { width: 100%; border-collapse: collapse; text-align: left; table-layout: fixed; font-size: var(--type-body-sm); }
th, td { padding: .85rem .75rem; border-bottom: 1px solid var(--chronicle-border); vertical-align: top; overflow-wrap: anywhere; }
thead th { font-weight: 600; color: var(--chronicle-text-muted); background: var(--chronicle-panel-muted); }
th:first-child { width: 35%; }
th:nth-child(2) { width: 24%; }
tbody th { font-weight: 400; }
tbody th button { min-width: 44px; margin: -.5rem 0; padding: .5rem 0; border: 0; background: transparent; border-radius: 0; color: var(--chronicle-link); text-align: left; font-weight: 600; overflow-wrap: anywhere; }
tbody tr:hover { background: var(--chronicle-panel-muted); }
tr.selected { background: var(--chronicle-accent-soft); }
small { display: block; margin-top: .25rem; color: var(--chronicle-text-muted); }
.status { white-space: normal; color: var(--chronicle-text-muted); }
.status.mapped { color: var(--chronicle-success); }
.status.attention, .overview-error { color: var(--chronicle-danger); }
.repository :global(a) { display: block; min-height: 44px; align-content: center; }
.muted { color: var(--chronicle-text-muted); }
.repository + .repository { margin-top: .35rem; }
aside { position: sticky; top: 1rem; min-width: 0; max-height: calc(100dvh - 2rem); overflow-y: auto; padding: 1.25rem; border-left: 1px solid var(--chronicle-border); }
.editor-heading { display: flex; justify-content: space-between; align-items: start; gap: 1rem; }
.editor-heading p { font-size: var(--type-caption); }
.next { margin-top: 1rem; width: 100%; }
.empty { padding: 2rem 1rem; }
@media (max-width: 700px) { .editing .overview-header, .editing .toolbar, .editing .filters { display: none; } .toolbar { flex-direction: column; align-items: stretch; } .overview-header { align-items: start; } .overview-layout.panel-open { grid-template-columns: minmax(0, 1fr); } .panel-open .inventory { display: none; } aside { position: static; max-height: none; border-left: 0; padding: 1rem 0; } }
@container (max-width: 600px) {
	table, tbody { display: block; }
	thead { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
	tbody tr { display: grid; grid-template-columns: minmax(0, 1fr) fit-content(45%); gap: .45rem .75rem; align-items: baseline; padding: 1rem .25rem; border-bottom: 1px solid var(--chronicle-border); }
	tbody th:first-child, td { width: auto; min-width: 0; padding: 0; border: 0; }
	tbody td:last-child { grid-column: 1 / -1; }
	tbody th button { max-width: 100%; }
}
@container (max-width: 265px) {
	tbody tr { grid-template-columns: minmax(0, 1fr); }
}
</style>
