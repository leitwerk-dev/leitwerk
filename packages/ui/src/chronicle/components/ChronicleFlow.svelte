<script lang="ts">
import type { ProcessQuestionRequest } from "@leitwerk-dev/domain";
import type { ProcessDetailData } from "../../lib/api.js";
import type { ProcessDetailActions } from "../../pages/process-detail/process-detail-actions.svelte.js";
import type { ChronicleNavigation } from "../../pages/process-detail/process-detail-view-model.js";
import type { ChronicleProjection, ChronicleTimelineItem } from "../lib/chronicle-projection.js";
import {
	CHRONICLE_ACTION_SECTION_ANCHOR_ID,
	CHRONICLE_PROCESS_ERROR_SECTION_ANCHOR_ID,
} from "../lib/chronicle-selectable-items.js";
import type { ChronicleTicketArtifact } from "../lib/chronicle-view-model.js";
import { groupRetryChains } from "../lib/retry-groups.js";
import ActionConfirmation from "./ActionConfirmation.svelte";
import ChronicleActionSection from "./ChronicleActionSection.svelte";
import ChronicleLeafOutcomePlaceholder from "./ChronicleLeafOutcomePlaceholder.svelte";
import ChronicleLeafOutcomeSection from "./ChronicleLeafOutcomeSection.svelte";
import ChronicleLiveTail from "./ChronicleLiveTail.svelte";
import ChronicleOperatorInputSection from "./ChronicleOperatorInputSection.svelte";
import ChronicleProcessErrorSection from "./ChronicleProcessErrorSection.svelte";
import ChroniclePromptSection from "./ChroniclePromptSection.svelte";
import ChronicleRecoverySection from "./ChronicleRecoverySection.svelte";
import ChronicleScheduledActionSection from "./ChronicleScheduledActionSection.svelte";
import ChronicleStartupHistory from "./ChronicleStartupHistory.svelte";
import ChronicleStartupRecoverySection from "./ChronicleStartupRecoverySection.svelte";
import ChronicleToolApproval from "./ChronicleToolApproval.svelte";
import ChronicleTurnCluster from "./ChronicleTurnCluster.svelte";

interface Props {
	instanceId: string;
	detail: ProcessDetailData;
	actionsController: ProcessDetailActions;
	projection: ChronicleProjection;
	activeAnchorId: string | null;
	navigation: ChronicleNavigation;
	focusRunOptions?: boolean;
	onOpenReasoningDetails: (turnRecordId: string, itemId?: string) => void;
	onDraftTicket: (artifact: ChronicleTicketArtifact) => void;
}

let {
	instanceId,
	detail,
	actionsController,
	projection,
	activeAnchorId,
	navigation,
	focusRunOptions = false,
	onOpenReasoningDetails,
	onDraftTicket,
}: Props = $props();

const { modelConfiguration, selectedTurn, recovery = null, processError = null } = $derived(detail);
const startupRecovery = $derived(detail.startup?.recovery ?? null);
const scheduledAction = $derived(
	detail.scheduledAction && actionsController.editingScheduledActionId !== detail.scheduledAction.id
		? detail.scheduledAction
		: null,
);
const recoveryProfiles = $derived(
	modelConfiguration.profilesByTurn?.[selectedTurn?.turnId ?? ""] ??
		modelConfiguration.availableProfiles,
);
const recoveryTurn = $derived(
	modelConfiguration.turns.find((turn) => turn.turnId === selectedTurn?.turnId),
);
const inheritedRecoveryModel = $derived(recoveryTurn?.effectiveModelProfileId ?? null);
const recoveryModel = $derived(
	recoveryTurn?.fixedModelProfileId ??
		(modelConfiguration.effectiveSelectedTurn?.source === "action_override" ||
		modelConfiguration.effectiveSelectedTurn?.source === "launch_override"
			? modelConfiguration.effectiveSelectedTurn.modelProfileId
			: inheritedRecoveryModel),
);

const retryGroups = $derived(
	groupRetryChains(projection.timelineItems, (item) =>
		item.kind === "turn_cluster" || item.kind === "live_tail"
			? {
					id: item.turnRecordId,
					turnId: item.turnId,
					parentTurnRecordId: item.parentTurnRecordId,
					failed: item.kind === "turn_cluster" && Boolean(item.failure),
					itemKey: item.iteration?.itemKey,
				}
			: null,
	),
);
const latestTimelineItem = $derived.by(() => projection.timelineItems.at(-1) ?? null);
const latestResultItem = $derived(
	projection.timelineItems.findLast(
		(item) =>
			item.kind === "leaf_outcome" ||
			(item.kind === "turn_cluster" &&
				item.sections.some((section) => section.kind === "turn_result")),
	),
);
const questionRequestsByTurn = $derived.by(() => {
	const byTurn = new Map<string, ProcessQuestionRequest[]>();
	for (const request of detail.questionRequests ?? []) {
		const requests = byTurn.get(request.turnRecordId);
		if (requests) requests.push(request);
		else byTurn.set(request.turnRecordId, [request]);
	}
	return byTurn;
});

function chronicleItemKey(item: ChronicleTimelineItem, index: number): string {
	switch (item.kind) {
		case "prompt":
			return `prompt-${item.anchorId}`;
		case "turn_cluster":
			return `turn-${item.turnRecordId}`;
		case "operator_input":
			return `input-${item.inputId}`;
		case "leaf_outcome":
			return `leaf-${item.snapshotId}`;
		case "live_tail":
			return `live-${item.turnRecordId}`;
		case "leaf_outcome_placeholder":
			return `leaf-placeholder-${item.latestTurnTitle ?? index}`;
		default:
			return `${item.kind}-${index}`;
	}
}

const hasEmbeddedRecovery = $derived(
	Boolean(
		recovery &&
			projection.timelineItems.some(
				(item) => item.kind === "turn_cluster" && item.turnRecordId === recovery.turnRecordId,
			),
	),
);
const { hasTrailingProcessSection, waitingTurnRecordId, externalTriggers } = $derived(navigation);
const shouldRenderInlineTrailingProcessSection = $derived(
	hasTrailingProcessSection &&
		waitingTurnRecordId === null &&
		recovery === null &&
		startupRecovery === null &&
		projection.timelineItems.length > 0,
);
const shouldRenderTrailingAfterFlow = $derived(
	hasTrailingProcessSection &&
		waitingTurnRecordId === null &&
		!hasEmbeddedRecovery &&
		(recovery !== null || startupRecovery !== null || projection.timelineItems.length === 0),
);

function shouldRenderActionSection(item: ChronicleTimelineItem): boolean {
	return shouldRenderInlineTrailingProcessSection && item === latestTimelineItem;
}
</script>

{#snippet recoverySection(embedded: boolean)}
	{#if recovery}
		{#key `${recovery.turnRecordId}:${recovery.defaultContinuePrompt}`}
			<ChronicleRecoverySection
                {embedded}
				anchorId={CHRONICLE_ACTION_SECTION_ANCHOR_ID}
				{instanceId}
				isFocused={activeAnchorId === CHRONICLE_ACTION_SECTION_ANCHOR_ID}
				title={recovery.title}
				summary={recovery.summary}
				guidance={recovery.guidance}
				technicalDetail={recovery.technicalDetail}
				turnRecordId={recovery.turnRecordId}
				canContinue={recovery.canContinue}
				resumePersistence={recovery.resumePersistence}
				supportsModelOverride={recovery.supportsModelOverride}
				continueBusy={actionsController.continueBusyTurnRecordId === recovery.turnRecordId}
				continueError={
					actionsController.continueError?.turnRecordId === recovery.turnRecordId
						? actionsController.continueError.message
						: null
				}
				continuePrompt={recovery.defaultContinuePrompt}
				retryBusy={actionsController.retryBusy}
				retryError={actionsController.retryError}
				recoveryActions={actionsController.availableActions}
				actionBusyId={actionsController.actionBusyId}
				actionError={actionsController.actionError}
				modelProfiles={recoveryProfiles}
				defaultModelProfileId={recoveryModel}
                inheritedModelProfileId={inheritedRecoveryModel}
				onContinue={(prompt, modelProfileId, providerOptions) =>
					actionsController.continueFailedTurn(
						recovery.turnRecordId,
						prompt,
						modelProfileId,
						providerOptions,
					)}
				onRetry={actionsController.retryFailedTurn}
				onAction={(action) => actionsController.submitActionDecision(action)}
			/>
		{/key}
	{/if}
{/snippet}

{#snippet embeddedRecovery()}
	{@render recoverySection(true)}
{/snippet}

{#snippet embeddedWaiting()}
	{@render trailingProcessSection(true)}
{/snippet}

{#snippet trailingProcessSection(embedded: boolean = false)}
	{#if scheduledAction}
		<ChronicleScheduledActionSection
			anchorId={CHRONICLE_ACTION_SECTION_ANCHOR_ID}
			isFocused={activeAnchorId === CHRONICLE_ACTION_SECTION_ANCHOR_ID}
			{scheduledAction}
			busy={actionsController.scheduledActionBusy}
			error={actionsController.scheduledActionError}
			onEdit={actionsController.editScheduledAction}
			onCancel={actionsController.cancelScheduledAction}
		/>
	{:else if recovery}
		{@render recoverySection(false)}
	{:else if startupRecovery}
		<ChronicleStartupRecoverySection
			{instanceId}
			recovery={startupRecovery}
			modelProfiles={recoveryProfiles}
			defaultModelProfileId={recoveryModel}
            inheritedModelProfileId={inheritedRecoveryModel}
			busy={actionsController.startupRetryBusy}
			error={actionsController.startupRetryError}
			recoveryActions={actionsController.availableActions}
			actionBusyId={actionsController.actionBusyId}
			actionError={actionsController.actionError}
			onRetry={actionsController.retryStartup}
			onAction={(action) => actionsController.submitActionDecision(action)}
		/>
	{:else if processError}
		<ChronicleProcessErrorSection
			anchorId={CHRONICLE_PROCESS_ERROR_SECTION_ANCHOR_ID}
			isFocused={activeAnchorId === CHRONICLE_PROCESS_ERROR_SECTION_ANCHOR_ID}
			title={processError.title}
			summary={processError.summary}
			guidance={processError.guidance}
			technicalDetail={processError.technicalDetail}
			recoveryActions={actionsController.availableActions}
			actionBusyId={actionsController.actionBusyId}
			actionError={actionsController.actionError}
			onRetry={processError.canRetry ? () => actionsController.retryFailedTurn() : undefined}
			onAction={(action) => actionsController.submitActionDecision(action)}
			busy={actionsController.retryBusy}
			error={actionsController.retryError}
		/>
	{:else}
		<ChronicleActionSection
			{embedded}
			anchorId={CHRONICLE_ACTION_SECTION_ANCHOR_ID}
			isFocused={activeAnchorId === CHRONICLE_ACTION_SECTION_ANCHOR_ID}
			actionSectionController={actionsController}
			projects={detail.launchConfiguration.projects}
			{externalTriggers}
			externalTriggerSignals={detail.timeline.externalTriggerSignals ?? []}
			{selectedTurn}
			{modelConfiguration}
			{focusRunOptions}
		/>
	{/if}
{/snippet}

{#snippet timelineItem(item: ChronicleTimelineItem, retryTotal: number)}
		{#if item.kind === "prompt"}
			<ChroniclePromptSection prompt={item} isFocused={activeAnchorId === item.anchorId} />
		{:else if item.kind === "turn_cluster"}
			<ChronicleTurnCluster
				cluster={retryTotal > 1 ? { ...item, title: `${item.title} · ${item.failure ? "Failed" : "Completed"} after ${retryTotal} attempts` } : item}
                recoveryContent={recovery?.turnRecordId === item.turnRecordId ? embeddedRecovery : undefined}
				waitingContent={waitingTurnRecordId === item.turnRecordId ? embeddedWaiting : undefined}
				isFocused={activeAnchorId === item.anchorId || (waitingTurnRecordId === item.turnRecordId && activeAnchorId === CHRONICLE_ACTION_SECTION_ANCHOR_ID)}
				compressHistory={item !== latestResultItem}
				questionRequests={questionRequestsByTurn.get(item.turnRecordId)}
				onOpenReasoningDetails={onOpenReasoningDetails}
				onDraftTicket={onDraftTicket}
			/>
		{:else if item.kind === "operator_input"}
			<ChronicleOperatorInputSection section={item} />
		{:else if item.kind === "leaf_outcome"}
			<ChronicleLeafOutcomeSection
				section={item}
				isFocused={activeAnchorId === item.anchorId}
				compressHistory={item !== latestResultItem}
				onDraftTicket={onDraftTicket}
			/>
		{:else if item.kind === "leaf_outcome_placeholder"}
			<ChronicleLeafOutcomePlaceholder latestTurnTitle={item.latestTurnTitle} />
		{:else if item.kind === "live_tail"}
			<ChronicleLiveTail
				liveTail={item}
				questionRequests={questionRequestsByTurn.get(item.turnRecordId)}
				isFocused={activeAnchorId === item.anchorId}
				onOpenReasoningDetails={onOpenReasoningDetails}
				onAbortTurn={item.turnType === "llm" ? actionsController.abortRunningTurn : null}
				abortBusy={actionsController.abortTurnBusy}
				abortError={actionsController.abortTurnError}
			/>
		{/if}

		{#if shouldRenderActionSection(item)}
			{@render trailingProcessSection()}
		{/if}
{/snippet}

<div class="chronicle-flow" class:has-terminal-summary={projection.terminalRailItem !== null} data-section="chronicle-flow">
	{#if detail.automaticRecovery}
		{@const retry = detail.automaticRecovery}
		<p role="status">Recovering {retry.operation} · Attempt {retry.attempt} of {retry.limit}{#if retry.nextAt} · Scheduled for {new Date(retry.nextAt).toLocaleTimeString()}{/if}</p>
	{:else if detail.recoveryExpiresAt}
		<p role="status">Saved work is eligible for cleanup after {new Date(detail.recoveryExpiresAt).toLocaleString()}.</p>
	{/if}
	{#if detail.startup}<ChronicleStartupHistory startup={detail.startup} />{/if}
	{#if actionsController.actionConfirmation && (recovery || startupRecovery || processError)}
		<ActionConfirmation confirmation={actionsController.actionConfirmation} />
	{/if}
	{#each retryGroups as group, groupIndex (chronicleItemKey(group[0], groupIndex))}
		{#if group.length > 1 && group[0].kind === "turn_cluster"}
			<details data-section="retry-history">
				<summary>{group.length - 1} earlier {group.length === 2 ? "attempt" : "attempts"}</summary>
				{#each group.slice(0, -1) as historical, index (chronicleItemKey(historical, index))}
					<p>Attempt {index + 1} of {group.length} · Failed</p>
					{@render timelineItem(historical, 1)}
				{/each}
			</details>
			{@render timelineItem(group[group.length - 1], group.length)}
		{:else}
			{@render timelineItem(group[0], 1)}
		{/if}
	{/each}

	{#each (detail.toolApprovalRequests ?? []).filter((request) => request.status === "open") as request (request.id)}
		<ChronicleToolApproval {request} />
	{/each}

	{#if shouldRenderTrailingAfterFlow}
		{@render trailingProcessSection()}
	{/if}
</div>

<style>
	.chronicle-flow {
		display: flex;
		flex-direction: column;
		justify-content: flex-start;
		min-height: 100%;
		gap: 14px;
		padding-bottom: var(--space-xl);
	}

	.chronicle-flow.has-terminal-summary {
		min-height: 0;
		padding-bottom: 0;
	}
</style>
