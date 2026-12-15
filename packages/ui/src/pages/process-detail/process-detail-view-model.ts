import type { ProcessActionSummary } from "@leitwerk-dev/protocol/http-contracts";
import type { ChronicleProjection } from "../../chronicle/lib/chronicle-projection.js";
import {
	buildChronicleSelectableItems,
	CHRONICLE_ACTION_SECTION_ANCHOR_ID,
	CHRONICLE_PROCESS_ERROR_SECTION_ANCHOR_ID,
	type ChroniclePendingRailItem,
	resolveChronicleTurnRecordIdForAnchor,
} from "../../chronicle/lib/chronicle-selectable-items.js";
import { describeActionPreview } from "../../chronicle/lib/chronicle-view-model.js";
import type { ProcessDetailData } from "../../lib/api.js";
import type { ProcessDetailActions } from "./process-detail-actions.svelte.js";

type NavigationActions = Pick<
	ProcessDetailActions,
	"editingScheduledActionId" | "availableActions" | "actionConfirmation"
>;

function describePendingActionDetail(action: ProcessActionSummary, fallbackLabel: string): string {
	const preview = describeActionPreview(action);
	return preview ? `${fallbackLabel} → ${preview}` : fallbackLabel;
}

function buildPendingRailItem(
	detail: ProcessDetailData,
	actions: NavigationActions,
	hasExternalTriggers: boolean,
): ChroniclePendingRailItem | null {
	const { scheduledAction, recovery, processError, selectedTurn } = detail;
	if (scheduledAction) {
		if (actions.editingScheduledActionId === scheduledAction.id) {
			return {
				label: "Operator decision",
				title: "Decide what happens next",
				detail:
					selectedTurn?.description ??
					describePendingActionDetail(scheduledAction.action, scheduledAction.actionLabel),
				tone: "operator_decision",
			};
		}
		return {
			label: "Scheduled action",
			title: "Scheduled next step",
			detail: describePendingActionDetail(scheduledAction.action, scheduledAction.actionLabel),
			tone: "scheduled_action",
			markerText: "⏱",
		};
	}
	if (recovery) {
		return {
			label: "Current turn",
			title: recovery.title,
			detail: recovery.summary,
			anchorId: CHRONICLE_ACTION_SECTION_ANCHOR_ID,
			tone: "error_recovery",
			markerText: "!",
			relatedTurnRecordId: recovery.turnRecordId,
		};
	}
	if (processError) {
		return {
			label: "Process issue",
			title: processError.title,
			detail: processError.summary,
			anchorId: CHRONICLE_PROCESS_ERROR_SECTION_ANCHOR_ID,
			tone: "error_recovery",
			markerText: "!",
		};
	}
	if (actions.availableActions.length > 0) {
		return {
			label: "Operator decision",
			title: selectedTurn?.description ?? "Decide what happens next",
			detail: "Awaiting your decision",
			tone: "operator_decision",
		};
	}
	if (hasExternalTriggers) {
		return {
			label: "External trigger",
			title: "Waiting for an update",
			detail: selectedTurn?.description,
			tone: "external_trigger",
		};
	}
	return null;
}

function buildJumpToLatestLabel(
	detail: ProcessDetailData | null,
	actions: NavigationActions,
	hasLiveTail: boolean,
): string {
	if (detail?.recovery || detail?.processError) return "Jump to current issue";
	if (actions.availableActions.length || detail?.scheduledAction) return "Decide on next action";
	return hasLiveTail ? "Jump to live turn" : "Jump to latest";
}

export function buildChronicleNavigation(
	detail: ProcessDetailData | null,
	actions: NavigationActions,
	projection: ChronicleProjection,
) {
	const externalTriggers =
		projection.terminalRailItem || detail?.scheduledAction
			? []
			: (detail?.selectedTurn?.externalTriggers ?? []);
	const pendingRailItem = detail
		? buildPendingRailItem(detail, actions, externalTriggers.length > 0)
		: null;
	const railItems = buildChronicleSelectableItems({
		projection,
		pendingRailItem,
		externalWaitingTurnId: detail?.startup?.recovery ? null : detail?.selectedTurn?.turnId,
	});
	return {
		externalTriggers,
		railItems,
		hasTrailingProcessSection: Boolean(
			pendingRailItem ||
				detail?.startup?.recovery ||
				detail?.selectedTurn?.readiness ||
				actions.actionConfirmation,
		),
		waitingTurnRecordId:
			pendingRailItem?.tone === "external_trigger" && !actions.actionConfirmation
				? resolveChronicleTurnRecordIdForAnchor(railItems, CHRONICLE_ACTION_SECTION_ANCHOR_ID)
				: null,
		jumpToLatestLabel: buildJumpToLatestLabel(detail, actions, projection.liveTail !== null),
	};
}

export type ChronicleNavigation = ReturnType<typeof buildChronicleNavigation>;
