import {
	type ProcessTimelineTurnSummary,
	timelinePresentationForTurnType,
} from "@leitwerk-dev/protocol";
import { describe, expect, it } from "vitest";

type TurnRecordView = ProcessTimelineTurnSummary;

import {
	buildChronicleTurnRailItem,
	formatChronicleTurnTitle,
	formatOperatorDecisionLabel,
	getChronicleTurnPreview,
	presentTurnResult,
} from "./chronicle-view-model.js";

function makeTurnRecord(overrides: Partial<TurnRecordView> = {}): TurnRecordView {
	const turnId = overrides.turnId ?? "run_single_prompt";
	return {
		id: overrides.id ?? "trn_1",
		turnId,
		turnType: overrides.turnType ?? "llm",
		displayTurn: overrides.displayTurn ?? turnId,
		outcome: overrides.outcome ?? "completed",
		summary: overrides.summary ?? "Summary",
		output: overrides.output ?? "Output",
		turnResultMarkdown: overrides.turnResultMarkdown ?? "",
		pathType: overrides.pathType ?? "primary",
		createdAt: overrides.createdAt ?? "2026-04-18T10:00:00.000Z",
		presentation:
			overrides.presentation ?? timelinePresentationForTurnType(overrides.turnType ?? "llm"),
		status: overrides.status ?? "completed",
		modelProfileId: overrides.modelProfileId ?? null,
		attemptNumber: overrides.attemptNumber ?? 1,
		parentTurnRecordId: overrides.parentTurnRecordId ?? null,
		startedAt: overrides.startedAt ?? "2026-04-18T10:00:00.000Z",
		endedAt: overrides.endedAt ?? "2026-04-18T10:01:00.000Z",
	};
}

describe("chronicle view model", () => {
	it("formats concrete turn labels for display", () => {
		const title = formatChronicleTurnTitle({ displayTurn: "run_single_prompt" });
		expect(title).toBe("Run Single Prompt");
	});

	it("marks failed turns as isFailed regardless of turn type", () => {
		expect(
			buildChronicleTurnRailItem(makeTurnRecord({ turnId: "run_single_prompt" })).isFailed,
		).toBe(false);
		expect(buildChronicleTurnRailItem(makeTurnRecord({ outcome: "failed" })).isFailed).toBe(true);
		expect(
			buildChronicleTurnRailItem(
				makeTurnRecord({ turnType: "human", turnId: "implementation_review", outcome: "failed" }),
			).isFailed,
		).toBe(true);
		expect(
			buildChronicleTurnRailItem(
				makeTurnRecord({ turnType: "external", turnId: "poem_review", outcome: "failed" }),
			).isFailed,
		).toBe(true);
	});

	it("classifies automatic turns as orchestration automation", () => {
		const railItem = buildChronicleTurnRailItem(
			makeTurnRecord({ id: "trn_auto", turnId: "commit_and_merge", turnType: "automatic" }),
		);
		expect(railItem).toEqual(
			expect.objectContaining({
				presentation: "automatic_turn",
				kindLabel: "Automation",
				hierarchy: "primary",
				isFailed: false,
			}),
		);
	});

	it.each([
		["Approve plan", "Approve plan"],
		["approve", "Approved"],
		["completed", null],
	])("formats operator outcome %s as %s", (outcome, label) => {
		expect(formatOperatorDecisionLabel(outcome)).toBe(label);
	});

	it("builds markdown-aware previews", () => {
		expect(
			getChronicleTurnPreview(
				makeTurnRecord({
					turnResultMarkdown: "## Result\n\n- Ship it",
					output: "",
					summary: "",
				}),
			),
		).toBe("Result Ship it");
	});
});

describe("result presentation", () => {
	it("does not repeat a summary already at the start of the formatted report", () => {
		expect(
			presentTurnResult("**PR #53** updated.\n\n## Checks\n\nPassed.", "PR #53 updated."),
		).toMatchObject({
			preview: "PR #53 updated.",
			separateSummary: null,
			headings: ["Checks"],
		});
	});
	it("keeps a distinct recorded summary and exposes limitations in the outline", () => {
		expect(
			presentTurnResult(
				"Implemented the links.\n\nWhat changed\n- Shared component.\n\nValidation limitations\n- Tests could not start.",
				"Ready for review.",
			),
		).toEqual({
			preview: "Ready for review.",
			separateSummary: "Ready for review.",
			headings: ["What changed", "Validation limitations"],
		});
	});
	it("ignores headings in code and quotes and bounds previews without changing the report", () => {
		const result = presentTurnResult(
			`## Outcome\n\n${"Long result. ".repeat(80)}\n\n\`\`\`md\n# Fake heading\n\`\`\`\n\n> ## Quoted heading`,
		);
		expect(result.headings).toEqual(["Outcome"]);
		expect(result.preview.length).toBeLessThanOrEqual(321);
	});
});
