import { getProcessTerminalIcon } from "../../lib/format.js";
import type { ChronicleProjection, ChronicleTerminalRailItem } from "./chronicle-projection.js";

export const CHRONICLE_ACTION_SECTION_ANCHOR_ID = "chronicle-action-section";
export const CHRONICLE_PROCESS_ERROR_SECTION_ANCHOR_ID = "chronicle-process-error-section";

export type ChronicleSelectableHierarchy = "primary" | "secondary";
export type ChronicleSelectableTone =
	| "prompt"
	| "llm_turn"
	| "automatic_turn"
	| "operator_decision"
	| "external_trigger"
	| "terminal"
	| "scheduled_action"
	| "error_recovery";

interface ChronicleSelectableBaseItem {
	anchorId: string;
	label: string;
	title: string;
	detail: string | null;
	hierarchy: ChronicleSelectableHierarchy;
	tone: ChronicleSelectableTone;
	markerText: string;
}

export interface ChronicleSelectablePromptItem extends ChronicleSelectableBaseItem {
	kind: "prompt";
}

export interface ChronicleSelectableTurnItem extends ChronicleSelectableBaseItem {
	kind: "turn";
	recoveryAnchorId?: string;
	turnId: string;
	turnRecordId: string;
	status: "completed" | "in_progress" | "waiting";
	isFailed: boolean;
	retry?: { index: number; total: number };
	iteration?: ChronicleProjection["turnRailItems"][number]["iteration"];
}

export interface ChronicleSelectableTerminalItem extends ChronicleSelectableBaseItem {
	kind: "terminal";
	terminalStatus: ChronicleTerminalRailItem["terminalStatus"];
}

export interface ChronicleSelectableActionItem extends ChronicleSelectableBaseItem {
	kind: "action";
	anchorId: string;
	turnRecordId?: string;
}

export type ChronicleSelectableItem =
	| ChronicleSelectablePromptItem
	| ChronicleSelectableTurnItem
	| ChronicleSelectableTerminalItem
	| ChronicleSelectableActionItem;

export interface ChroniclePendingRailItem {
	label: string;
	title: string;
	detail?: string | null;
	anchorId?: string;
	tone: Extract<
		ChronicleSelectableTone,
		"operator_decision" | "external_trigger" | "scheduled_action" | "error_recovery"
	>;
	markerText?: string;
	relatedTurnRecordId?: string;
}

interface BuildChronicleSelectableItemsInput {
	projection: Pick<
		ChronicleProjection,
		"promptItem" | "turnRailItems" | "terminalRailItem" | "timelineItems"
	>;
	pendingRailItem: ChroniclePendingRailItem | null;
	externalWaitingTurnId?: string | null;
}

function buildPromptItem(
	promptItem: NonNullable<ChronicleProjection["promptItem"]>,
): ChronicleSelectablePromptItem {
	return {
		kind: "prompt",
		anchorId: promptItem.anchorId,
		label: "Prompt",
		title: "Initial prompt",
		detail: null,
		hierarchy: "primary",
		tone: "prompt",
		markerText: "P",
	};
}

function buildTerminalItem(
	terminalRailItem: ChronicleTerminalRailItem,
): ChronicleSelectableTerminalItem {
	return {
		kind: "terminal",
		anchorId: terminalRailItem.anchorId,
		label: "Process state",
		title: terminalRailItem.title,
		detail: null,
		hierarchy: "primary",
		tone: "terminal",
		markerText: getProcessTerminalIcon(terminalRailItem.terminalStatus),
		terminalStatus: terminalRailItem.terminalStatus,
	};
}

export function buildChronicleSelectableItems(
	input: BuildChronicleSelectableItemsInput,
): ChronicleSelectableItem[] {
	const items: ChronicleSelectableItem[] = [];
	if (input.projection.promptItem) {
		items.push(buildPromptItem(input.projection.promptItem));
	}

	let llmTurnCount = 0;
	for (const railItem of input.projection.turnRailItems) {
		if (railItem.presentation === "llm_turn") {
			llmTurnCount += 1;
		}
		items.push({
			kind: "turn",
			anchorId: railItem.anchorId,
			turnId: railItem.turnId,
			turnRecordId: railItem.turnRecordId,
			label: railItem.kindLabel,
			title: railItem.title,
			detail: null,
			hierarchy: railItem.hierarchy,
			tone: railItem.presentation,
			markerText:
				railItem.presentation === "llm_turn"
					? String(llmTurnCount)
					: railItem.presentation === "automatic_turn"
						? "Auto"
						: railItem.presentation === "external_trigger"
							? "Ext"
							: "You",
			status: railItem.status,
			isFailed: railItem.isFailed,
			...(railItem.retry && { retry: railItem.retry }),
			...(railItem.iteration ? { iteration: railItem.iteration } : {}),
		});
	}

	if (input.projection.terminalRailItem) {
		items.push(buildTerminalItem(input.projection.terminalRailItem));
	}
	const latestTurn = items.findLast(
		(item): item is ChronicleSelectableTurnItem => item.kind === "turn",
	);
	const waitingTurn =
		input.pendingRailItem?.tone === "external_trigger" &&
		latestTurn?.turnId === input.externalWaitingTurnId &&
		latestTurn?.status === "completed"
			? latestTurn
			: undefined;
	const recoveryTurn =
		input.pendingRailItem?.tone === "error_recovery"
			? items.find(
					(item): item is ChronicleSelectableTurnItem =>
						item.kind === "turn" &&
						item.turnRecordId === input.pendingRailItem?.relatedTurnRecordId &&
						item.isFailed,
				)
			: undefined;
	if (recoveryTurn) {
		recoveryTurn.detail = input.pendingRailItem?.detail ?? null;
		recoveryTurn.recoveryAnchorId =
			input.pendingRailItem?.anchorId ?? CHRONICLE_ACTION_SECTION_ANCHOR_ID;
	} else if (waitingTurn) {
		waitingTurn.status = "waiting";
		waitingTurn.detail = "Waiting for an event";
		waitingTurn.anchorId = input.pendingRailItem?.anchorId ?? CHRONICLE_ACTION_SECTION_ANCHOR_ID;
	} else if (input.pendingRailItem) {
		items.push({
			kind: "action",
			anchorId: input.pendingRailItem.anchorId ?? CHRONICLE_ACTION_SECTION_ANCHOR_ID,
			label: input.pendingRailItem.label,
			title: input.pendingRailItem.title,
			detail: input.pendingRailItem.detail ?? null,
			hierarchy: "secondary",
			tone: input.pendingRailItem.tone,
			markerText:
				input.pendingRailItem.markerText ??
				(input.pendingRailItem.tone === "external_trigger"
					? "Ext"
					: input.pendingRailItem.tone === "error_recovery"
						? "!"
						: "You"),
			...(input.pendingRailItem.relatedTurnRecordId
				? { turnRecordId: input.pendingRailItem.relatedTurnRecordId }
				: {}),
		});
	}

	return items;
}

export function findChronicleSelectableItem(
	items: readonly ChronicleSelectableItem[],
	anchorId: string | null,
): ChronicleSelectableItem | null {
	if (!anchorId) {
		return null;
	}
	return (
		items.find(
			(item) =>
				item.anchorId === anchorId || (item.kind === "turn" && item.recoveryAnchorId === anchorId),
		) ?? null
	);
}

export function moveChronicleAnchorByOffset(
	items: readonly ChronicleSelectableItem[],
	currentAnchorId: string | null,
	offset: number,
): string | null {
	if (items.length === 0) {
		return null;
	}
	const currentItem = findChronicleSelectableItem(items, currentAnchorId);
	const currentIndex = currentItem ? items.indexOf(currentItem) : -1;
	const safeCurrentIndex = currentIndex >= 0 ? currentIndex : items.length - 1;
	const nextIndex = Math.max(0, Math.min(safeCurrentIndex + offset, items.length - 1));
	return items[nextIndex]?.anchorId ?? null;
}

export function resolveChronicleRailAnchorIdFromActiveAnchor(
	projection: Pick<ChronicleProjection, "turnRailItems" | "timelineItems">,
	items: readonly ChronicleSelectableItem[],
	activeAnchorId: string | null,
): string | null {
	const directMatch = findChronicleSelectableItem(items, activeAnchorId);
	if (directMatch) {
		return directMatch.anchorId;
	}
	if (!activeAnchorId) {
		return null;
	}

	// Every attempt is selectable. A result always belongs to that exact
	// execution, even when a later retry shares its turn id.
	const owner = projection.timelineItems.find(
		(item) => "anchorId" in item && item.anchorId === activeAnchorId,
	);
	if (!owner || !("turnRecordId" in owner) || !owner.turnRecordId) return null;
	return (
		items.find(
			(item) =>
				(item.kind === "turn" || item.kind === "action") &&
				item.turnRecordId === owner.turnRecordId,
		)?.anchorId ?? null
	);
}

export function resolveSelectableTurnAnchorId(
	projection: Pick<ChronicleProjection, "turnRailItems">,
	turnRecordId: string,
): string | null {
	return (
		projection.turnRailItems.find((item) => item.turnRecordId === turnRecordId)?.anchorId ?? null
	);
}

export function resolveChronicleTurnRecordIdForAnchor(
	items: readonly ChronicleSelectableItem[],
	anchorId: string | null,
): string | null {
	const item = findChronicleSelectableItem(items, anchorId);
	if (!item) {
		return null;
	}
	return item.kind === "turn"
		? item.turnRecordId
		: item.kind === "action"
			? (item.turnRecordId ?? null)
			: null;
}
