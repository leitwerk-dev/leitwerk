import type { ProcessTimelineTurnSummary } from "@leitwerk-dev/protocol";
import { formatTurnId } from "../../lib/format";
import { markdownToPlainText, truncateText } from "../../lib/markdown";

type TurnRecordView = ProcessTimelineTurnSummary;

export type ChronicleTurnPresentation = TurnRecordView["presentation"];

export interface ChronicleTurnRailItem {
	turnRecordId: string;
	turnId: string;
	title: string;
	status: TurnRecordView["status"];
	createdAt: string;
	isFailed: boolean;
	presentation: ChronicleTurnPresentation;
	hierarchy: "primary" | "secondary";
	kindLabel: string;
	iteration?: TurnRecordView["iteration"];
}

/** Mapped item titles carry operator-authored labels and are shown verbatim. */
export function formatChronicleTurnTitle(
	turnRecord: Pick<TurnRecordView, "displayTurn" | "iteration">,
): string {
	return turnRecord.iteration ? turnRecord.displayTurn : formatTurnId(turnRecord.displayTurn);
}

export function formatChronicleIterationProgress(
	iteration: NonNullable<TurnRecordView["iteration"]>,
): string {
	return `Item ${iteration.index + 1} of ${iteration.count}`;
}

const GENERIC_OPERATOR_OUTCOMES = new Set([
	"completed",
	"succeeded",
	"superseded",
	"failed",
	"in_progress",
]);

export function formatOperatorDecisionLabel(outcome: string | null | undefined): string | null {
	const decision = outcome?.trim();
	if (!decision || GENERIC_OPERATOR_OUTCOMES.has(decision.toLowerCase())) return null;
	return decision.toLowerCase() === "approve" ? "Approved" : decision;
}

export function getChronicleTurnKindLabel(
	turnRecord: Pick<TurnRecordView, "presentation">,
): string {
	switch (turnRecord.presentation) {
		case "operator_decision":
			return "Operator decision";
		case "external_trigger":
			return "External trigger";
		case "automatic_turn":
			return "Automation";
		default:
			return "LLM turn";
	}
}

export function getChronicleTurnHierarchy(
	turnRecord: Pick<TurnRecordView, "presentation">,
): "primary" | "secondary" {
	const { presentation } = turnRecord;
	return presentation === "llm_turn" || presentation === "automatic_turn" ? "primary" : "secondary";
}

export function getChronicleTurnPreview(
	turnRecord: Pick<TurnRecordView, "displayTurn" | "output" | "summary" | "turnResultMarkdown">,
	maxLength = 220,
): string {
	const source =
		turnRecord.turnResultMarkdown ||
		turnRecord.output ||
		turnRecord.summary ||
		formatTurnId(turnRecord.displayTurn);
	const plain = turnRecord.turnResultMarkdown ? markdownToPlainText(source) : source.trim();
	return truncateText(plain, maxLength);
}

export function buildChronicleTurnRailItem(turnRecord: TurnRecordView): ChronicleTurnRailItem {
	return {
		turnRecordId: turnRecord.id,
		turnId: turnRecord.turnId,
		title: formatChronicleTurnTitle(turnRecord),
		status: turnRecord.status,
		createdAt: turnRecord.createdAt,
		isFailed: turnRecord.outcome === "failed",
		presentation: turnRecord.presentation,
		hierarchy: getChronicleTurnHierarchy(turnRecord),
		kindLabel: getChronicleTurnKindLabel(turnRecord),
		...(turnRecord.iteration ? { iteration: turnRecord.iteration } : {}),
	};
}
