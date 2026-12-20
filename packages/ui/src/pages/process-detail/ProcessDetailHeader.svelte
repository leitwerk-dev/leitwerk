<script lang="ts">
import { asUnknownRecord, type ProcessLifecycleStatus } from "@leitwerk-dev/domain";
import ExternalLink from "../../components/ExternalLink.svelte";
import PageHeader from "../../components/PageHeader.svelte";
import ProcessActionsMenu from "../../components/ProcessActionsMenu.svelte";
import type { ProcessDetailData } from "../../lib/api.js";
import { formatDefinition, formatStatus, requestExcerpt } from "../../lib/format.js";
import { followLink } from "../../lib/router.svelte.js";

interface Props {
	instanceId: string;
	titleId: string;
	detail: ProcessDetailData | null;
	isProcessInfoOpen: boolean;
	onToggleProcessInfo: () => void;
	onDeleted: () => void;
}

let { instanceId, titleId, detail, isProcessInfoOpen, onToggleProcessInfo, onDeleted }: Props =
	$props();

const header = $derived.by(() => {
	if (!detail) {
		return { title: `Process ${instanceId}`, processDisplayName: null };
	}
	const title =
		detail.process.title ??
		detail.process.externalId ??
		requestExcerpt(detail.timeline.prompt.text) ??
		detail.process.id;
	const processDisplayName =
		detail.processDisplayName?.trim() || formatDefinition(detail.process.processId);
	return {
		title,
		processDisplayName: title === processDisplayName ? null : processDisplayName,
		externalUrl: detail.process.externalUrl,
	};
});

const hasOpenQuestion = $derived(
	detail?.questionRequests?.some((request) => request.status === "open") ?? false,
);

const status = $derived.by(() => {
	const lifecycleStatus = detail?.process.lifecycleStatus ?? null;
	if (lifecycleStatus === "active" && hasOpenQuestion) {
		return {
			status: "waiting" as const,
			label: "Waiting for answers",
			mark: "!",
		};
	}
	return lifecycleStatus
		? {
				status: lifecycleStatus,
				label: formatStatus(lifecycleStatus),
				mark: processStatusMark(lifecycleStatus),
			}
		: null;
});

const wikiTopicId = $derived(asUnknownRecord(detail?.process.metadata?.wiki)?.topicId);

function processStatusMark(status: ProcessLifecycleStatus): string {
	if (status === "completed") {
		return "✓";
	}
	if (status === "aborted") {
		return "✕";
	}
	return status === "error" || status === "waiting" ? "!" : "●";
}
</script>

<PageHeader title={header.title} {titleId} compactOnMobile={true}>
	{#snippet titleContent()}
		{#if header.externalUrl}
			<ExternalLink
				href={header.externalUrl}
				label={header.title}
				resourceType="issue"
			/>
		{:else}
			<span>{header.title}</span>
		{/if}
	{/snippet}
	{#snippet titleSubline()}
		{#if header.processDisplayName}
			<p class="page-header-process-name">{header.processDisplayName}</p>
		{/if}
	{/snippet}

	{#snippet actions()}
		{#if typeof wikiTopicId === "string"}
			<a class="ui-button" href={`/wiki/${encodeURIComponent(wikiTopicId)}`} onclick={(event) => followLink(event, `/wiki/${encodeURIComponent(wikiTopicId)}`)}>Solution wiki</a>
		{/if}
		{#if status}
			<span
				class="process-header-status"
				data-process-status={status.status}
				data-section="process-header-status"
				aria-label={`Process state: ${status.label}`}
			>
				<span class="process-header-status-mark" aria-hidden="true">
					{#if status.mark === "●"}
						<span class="process-header-status-dot"></span>
					{:else}
						{status.mark}
					{/if}
				</span>
				{status.label}
			</span>
		{/if}
		<div class="desktop-process-controls">
			<button
				type="button"
				class="ui-button page-header-button process-info-trigger"
				data-pressable="true"
				onclick={onToggleProcessInfo}
				aria-expanded={isProcessInfoOpen}
				aria-controls="inspector-heading"
				disabled={!detail}
			>
				Inspect process
			</button>
			<ProcessActionsMenu
				{instanceId}
				lifecycleStatus={detail?.process.lifecycleStatus ?? null}
				disabled={!detail}
				hasSessionFile={detail?.session.signature !== null}
				sessionTransfer={detail?.sessionTransfer ?? null}
				processLabel={header.title}
				{onDeleted}
			/>
		</div>
	{/snippet}
</PageHeader>

<style>

	.process-header-status {
		--process-header-status-tone: var(--chronicle-accent);
		display: inline-flex;
		align-items: center;
		gap: 7px;
		padding: 0 var(--space-xs);
		color: color-mix(in srgb, var(--process-header-status-tone) 76%, var(--chronicle-text) 24%);
		font-size: var(--type-body-sm);
		font-weight: 720;
		line-height: 1;
		white-space: nowrap;
	}

	.process-header-status[data-process-status="completed"] {
		--process-header-status-tone: var(--chronicle-success);
	}

	.process-header-status[data-process-status="aborted"] {
		--process-header-status-tone: var(--chronicle-aborted, #8a6044);
	}

	.process-header-status[data-process-status="error"] {
		--process-header-status-tone: var(--chronicle-danger);
	}

	.process-header-status[data-process-status="waiting"] {
		--process-header-status-tone: var(--chronicle-attention);
	}

	.process-header-status[data-process-status="discovered"] {
		--process-header-status-tone: var(--chronicle-text-faint);
	}

	.process-header-status-mark {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		width: 18px;
		height: 18px;
		border-radius: 999px;
		background: color-mix(in srgb, var(--process-header-status-tone) 12%, white 88%);
		font-family: var(--font-mono);
		font-size: 11px;
		font-weight: 900;
		line-height: 1;
	}

	.process-header-status-dot {
		width: 6px;
		height: 6px;
		border-radius: 999px;
		background: currentColor;
	}

	.page-header-process-name {
		margin: 0;
		font-size: var(--type-body-sm);
		line-height: 1.35;
		font-weight: 500;
		color: var(--chronicle-text-muted);
	}

	.desktop-process-controls {
		display: flex;
		align-items: center;
		gap: var(--space-xs);
	}

	@media (max-width: 720px) {
		.desktop-process-controls,
		.page-header-process-name {
			display: none;
		}

		.process-header-status {
			gap: 5px;
			padding: 0;
			font-size: var(--type-caption);
		}

		.process-header-status-mark {
			width: 16px;
			height: 16px;
			font-size: var(--type-label);
		}
	}
</style>
