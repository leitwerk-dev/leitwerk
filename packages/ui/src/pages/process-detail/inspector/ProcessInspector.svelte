<script lang="ts">
import { MediaQuery } from "svelte/reactivity";
import ChronicleUsageStats from "../../../chronicle/components/ChronicleUsageStats.svelte";
import type { ProcessDetailData } from "../../../lib/api.js";
import { formatLocalDateTime24Hour } from "../../../lib/format.js";
import {
	buildInspectorPath,
	type InspectorRoute,
	type InspectorTarget,
	inspectorExecutionSections,
	inspectorProcessSections,
} from "../../../lib/router-logic.js";
import { createToolRendererIndex } from "../../../lib/tool-call-rendering.js";
import { wsStore } from "../../../lib/ws.svelte.js";
import ExecutionDetails from "./ExecutionDetails.svelte";
import { createInspectionData } from "./inspection-data.svelte.js";
import type { ChronicleTarget } from "./inspector-navigation.js";
import ProcessReference from "./ProcessReference.svelte";

interface Props {
	instanceId: string;
	target: NonNullable<InspectorRoute>;
	detail: ProcessDetailData | null;
	error: string | null;
	onNavigate: (target: InspectorTarget) => void;
	onReturn: () => void;
	onChronicle: (target: ChronicleTarget) => void;
	onShowSummary?: () => void;
	onReady?: () => boolean | void;
}
let {
	instanceId,
	target,
	detail,
	error,
	onNavigate,
	onReturn,
	onChronicle,
	onShowSummary,
	onReady = () => {},
}: Props = $props();
const refreshKey = $derived(
	detail
		? JSON.stringify([
				detail.timeline.turns.find(
					(turn) => target.scope === "execution" && turn.id === target.turnRecordId,
				)?.status ?? null,
				detail.session.signature ?? null,
			])
		: null,
);
const reconnectCount = $derived($wsStore.reconnectCount);
const data = createInspectionData({
	get instanceId() {
		return instanceId;
	},
	get target() {
		return target;
	},
	get refreshKey() {
		return refreshKey;
	},
	get reconnectCount() {
		return reconnectCount;
	},
	ready() {
		onReady();
	},
});
const wide =
	typeof window.matchMedia === "function"
		? new MediaQuery("(min-width: 721px) and (min-height: 561px)")
		: { current: true };
const execution = $derived(data.summary?.execution);
const hasAncestorBreadcrumb = $derived(
	target.scope === "step" || (target.scope === "execution" && Boolean(execution)),
);
const step = $derived(
	detail?.processFlow.nodes.find(
		(node) => node.turnId === (target.scope === "step" ? target.turnId : execution?.turnId),
	),
);
const source = $derived(
	data.summary?.origin.conversation.state === "recorded"
		? data.summary.origin.conversation.value
		: null,
);
const renderers = $derived(createToolRendererIndex(detail?.toolRenderers ?? []));
const sections = $derived(
	target.scope === "execution"
		? inspectorExecutionSections.map(([section, label]) => ({
				label,
				target: { scope: target.scope, turnRecordId: target.turnRecordId, section },
			}))
		: inspectorProcessSections.map(([section, label]) => ({
				label,
				target: { scope: "process" as const, section },
			})),
);
</script>

<!-- Process inspector: Operate. Preserve Public Sans, white/gray surfaces and operational blue.
     Identity and context stay above a single evidence reading pane. Explicit links select scope.
     The chronicle retains actions and drafts while hidden. Finish: review and document the built surface. -->
<section class="inspector" aria-labelledby="inspector-heading" data-section="process-inspector">
  <header class="inspector-header">
    <div class="inspector-navigation">
      <p class="breadcrumbs"><button class="breadcrumb" onclick={() => hasAncestorBreadcrumb ? onNavigate({scope:"process", section:"overview"}) : onReturn()}>{detail?.process.title ?? detail?.processDisplayName ?? instanceId}</button>{#if target.scope === "execution" && execution}<span aria-hidden="true"> / </span><button class="breadcrumb" onclick={() => onNavigate({scope:"step", turnId:execution.turnId})}>{step?.description ?? execution.turnId}</button><span aria-hidden="true"> / </span>Execution{:else if target.scope === "step"}<span aria-hidden="true"> / </span>Workflow step{/if}</p>
      <button class="ui-button return-button" data-action="return-to-process" onclick={onReturn}>Return to process</button>
    </div>
    <div class="identity-row"><h1 id="inspector-heading" tabindex="-1">{target.scope === "execution" ? `${step?.description ?? execution?.turnId ?? "Execution"}${execution ? ` · Attempt ${execution.attemptNumber}` : ""}` : target.scope === "step" ? step?.description ?? target.turnId : "Process inspector"}</h1>
    {#if target.scope === "execution"}<div class="execution-nav"><button class="ui-button" aria-label="Previous execution" disabled={!data.summary?.previousTurnRecordId} onclick={() => data.summary?.previousTurnRecordId && onNavigate({scope:"execution", turnRecordId:data.summary.previousTurnRecordId, section:target.section})}>Previous</button><button class="ui-button" aria-label="Next execution" disabled={!data.summary?.nextTurnRecordId} onclick={() => data.summary?.nextTurnRecordId && onNavigate({scope:"execution", turnRecordId:data.summary.nextTurnRecordId, section:target.section})}>Next</button></div>{/if}</div>
    {#if target.scope === "execution"}
      <details class="execution-meta" open={wide.current}>
      <summary>Execution details</summary>
      <p class="execution-facts"><code>{target.turnRecordId}</code>{#if execution}<span>{execution.turnType} · {execution.status}</span><time datetime={execution.startedAt}>{formatLocalDateTime24Hour(execution.startedAt)}</time>{#if execution.endedAt}<span>{Math.max(0, Math.round((Date.parse(execution.endedAt) - Date.parse(execution.startedAt))/1000))}s</span>{/if}{/if}
      {#if data.summary?.model.state === "recorded"}<span>{data.summary.model.value.provider} / {data.summary.model.value.id}</span>{/if}
      {#if data.summary?.usage}<ChronicleUsageStats usage={data.summary.usage} />{/if}</p>
      <div class="context-summary"><p>{data.summary?.origin.summary ?? data.summaryError ?? "Loading context origin…"}</p><div>{#if source?.turnRecordId}<button class="breadcrumb" onclick={() => onNavigate({scope:"execution", turnRecordId:source.turnRecordId ?? "", section:"trace", entryId:source.entryId, boundaryFor:target.turnRecordId})}>Open source boundary</button>{/if}<button class="breadcrumb" onclick={() => onNavigate({scope:"process", section:"context-map", turnRecordId:target.turnRecordId})}>View in context map</button></div></div>
      </details>
    {/if}
  </header>
    <nav aria-label="Inspector sections">
      {#each sections as {target: next, label} (next.section)}
        <a href={buildInspectorPath(instanceId, next)} aria-current={"section" in target && target.section === next.section ? "page" : undefined} onclick={(event) => {if (!event.metaKey && !event.ctrlKey) {event.preventDefault(); onNavigate(next);}}}>{label}</a>
      {/each}
    </nav>
  <div class="inspector-scroll" data-role="inspector-scroll" role="region" tabindex="0" aria-label="Inspector evidence">
    {#if error && detail}<p role="status">Couldn't refresh process details: {error}. Showing the last loaded details.</p>{/if}
    {#if target.scope === "invalid"}<p role="status">{target.reason}</p>
    {:else if target.scope === "execution"}
      <ExecutionDetails {target} {data} toolRendererIndex={renderers} questions={detail?.questionRequests.filter(request => request.turnRecordId === target.turnRecordId) ?? []} {onNavigate} onChronicle={() => onChronicle({turnRecordId:target.turnRecordId})} {onReady} />
    {:else if !detail}<p role="status">{error ?? "Loading process…"}</p>
    {:else}<ProcessReference {detail} {target} {onNavigate} {onChronicle} {onShowSummary} {onReady} />{/if}
  </div>
</section>

<style>
.breadcrumb {border:0; padding:0; background:transparent; color:var(--chronicle-accent); font:inherit; cursor:pointer; text-decoration:underline; text-underline-offset:3px;}
.identity-row {display:flex; justify-content:space-between; align-items:start; gap:var(--space-md); flex-wrap:wrap;} .execution-nav {display:flex; gap:var(--space-xs);}
.execution-facts {display:flex; align-items:center; flex-wrap:wrap; gap:var(--space-xs) var(--space-md); margin:0 0 var(--space-xs); font-size:var(--type-caption); color:var(--chronicle-text-muted); font-variant-numeric:tabular-nums;}
.context-summary {display:flex; gap:var(--space-sm) var(--space-md); align-items:baseline; justify-content:space-between; flex-wrap:wrap; padding:var(--space-sm) var(--space-md); background:var(--chronicle-panel-muted); border-radius:var(--radius-sm); font-size:var(--type-body-sm); margin-top:var(--space-sm);} .context-summary p {margin:0; overflow-wrap:anywhere;} .context-summary > div {display:flex; gap:var(--space-md); flex-wrap:wrap;}
.inspector {display:flex; flex-direction:column; height:100%; min-height:0; min-width:0; background:var(--chronicle-card-surface); color:var(--chronicle-text);}
.inspector-header {
  flex: none;
  max-height: 46%;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: var(--space-sm) var(--space-xl) 0;
  overflow-wrap: anywhere;
}
.execution-meta > summary {
  color: var(--chronicle-accent);
  width: fit-content;
  padding: var(--space-xs) 0;
  cursor: pointer;
  font-size: var(--type-body-sm);
  font-weight: 600;
}
.inspector-navigation {display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:var(--space-xs) var(--space-md); margin-bottom:var(--space-xs);}
.return-button {flex:none; margin-left:auto;}
.breadcrumbs {display:flex; align-items:baseline; flex-wrap:wrap; min-width:0; gap:var(--space-xs); margin:0; font-size:var(--type-body-sm); color:var(--chronicle-text-muted); overflow-wrap:anywhere;}
.breadcrumbs .breadcrumb {min-height:44px; text-align:left;}
h1 {margin:0; font-size:var(--type-title-md); font-weight:650; line-height:1.4; overflow-wrap:anywhere;}
nav {
  display: flex;
  gap: var(--space-lg);
  flex: none;
  overflow-x: auto;
  padding-inline: var(--space-xl);
  border-bottom: 1px solid var(--chronicle-border);
}
nav a {white-space:nowrap; color:var(--chronicle-text-muted); text-decoration:none; padding:var(--space-sm) 0; border-bottom:2px solid transparent; font-size:var(--type-body-sm); font-weight:600;}
nav a[aria-current] {color:var(--chronicle-accent); border-bottom-color:var(--chronicle-accent);}
nav a:hover {color:var(--chronicle-text);}
nav a:focus-visible { outline-offset: -2px; }
.inspector-scroll {flex:1; min-height:0; min-width:0; overflow:auto; padding:var(--space-lg) var(--space-xl) var(--space-xl); overscroll-behavior:contain; scrollbar-gutter:stable;}
@media(max-width:960px) {.inspector {height:calc(100dvh - 84px - env(safe-area-inset-top));}}
@media (max-width: 720px), (max-height: 560px) {
  .inspector-header { padding: 6px var(--space-xs) 0; }
  .inspector-navigation { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: var(--space-xs); }
  .breadcrumbs { gap: 2px 6px; line-height: 1.4; }
  .breadcrumbs .breadcrumb {
    min-height: 32px;
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .ui-button { padding-inline: 10px; }
  .identity-row { gap: var(--space-2xs) 10px; }
  h1 { font-size: var(--type-title-sm); }
  .execution-facts { gap: var(--space-2xs) var(--space-sm); }
  .context-summary { padding: var(--space-xs) 10px; gap: 5px; }
  nav { padding-inline: var(--space-xs); gap: var(--space-sm); }
  nav a { min-height: 44px; display: flex; align-items: center; }
  .inspector-scroll { padding: var(--space-sm) var(--space-xs); }
}
</style>
