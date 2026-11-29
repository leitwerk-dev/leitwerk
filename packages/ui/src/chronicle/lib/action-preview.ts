import type { ProcessActionSummary } from "@leitwerk-dev/protocol/http-contracts";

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
