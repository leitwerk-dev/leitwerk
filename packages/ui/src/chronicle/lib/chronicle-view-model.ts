import type { ProcessTimelineTurnSummary } from "@leitwerk-dev/protocol";
import type { ProcessActionSummary } from "@leitwerk-dev/protocol/http-contracts";
import MarkdownIt from "markdown-it";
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

/** @internal */
export type ChronicleTicketArtifact =
	| { kind: "turn_result"; turnRecordId: string }
	| { kind: "leaf_outcome"; leafEntryId: string };

/** @internal */
export type ChronicleTicketDraftArtifact = ChronicleTicketArtifact & {
	excerpt?: string;
};

/** @internal */
export function describeActionPreview(
	action: ProcessActionSummary,
	options: { includeTurnKindPrefix?: boolean } = {},
): string | null {
	if (action.destructive) {
		return "Can abort this process";
	}
	if (!action.preview) {
		return null;
	}
	if (action.preview.kind === "terminal") {
		return "Completes this process";
	}
	return options.includeTurnKindPrefix
		? `${action.preview.turnKind === "llm" ? "Next turn" : "Next step"} · ${action.preview.description}`
		: action.preview.description;
}

const resultMarkdownParser = new MarkdownIt();
const normalizeResultText = (text: string) => markdownToPlainText(text).replace(/\s+/g, " ").trim();

/** Preserve the author's content; derive navigation, never a validation verdict. @internal */
export function presentTurnResult(markdown: string, summary?: string) {
	const tokens = resultMarkdownParser.parse(markdown, {}).filter((token) => token.type !== "space");
	const headings: string[] = [];
	let firstParagraph = "";
	for (let index = 0; index < tokens.length; index++) {
		const token = tokens[index];
		if (token.level !== 0) continue;
		const inline = tokens[index + 1];
		if (token.type === "heading_open" && inline?.type === "inline") {
			headings.push(normalizeResultText(inline.content));
		} else if (token.type === "paragraph_open" && inline?.type === "inline") {
			const text = normalizeResultText(inline.content);
			const next = tokens[index + 3];
			// Older reports use a short standalone label before a list instead of a heading.
			if (
				text.length <= 80 &&
				!inline.content.includes("\n") &&
				!/[.!?]$/.test(text) &&
				(next?.type === "bullet_list_open" || next?.type === "ordered_list_open")
			)
				headings.push(text);
			else if (!firstParagraph) firstParagraph = text;
		}
	}
	const plainSummary = summary ? normalizeResultText(summary) : "";
	const plainResult = normalizeResultText(markdown);
	return {
		preview: truncateText(plainSummary || firstParagraph || plainResult, 320),
		// A summary already present at the start of the report earns no second rendering.
		separateSummary: plainSummary && !plainResult.startsWith(plainSummary) ? summary : null,
		headings: [...new Set(headings.filter(Boolean))],
	};
}
