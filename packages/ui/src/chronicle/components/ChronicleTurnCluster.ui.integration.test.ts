/// <reference types="svelte" />
import { tick } from "svelte";
import { fromStore, writable } from "svelte/store";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mountTest } from "../../test-support/mount.js";
import type { ChronicleTurnClusterItem } from "../lib/chronicle-projection.js";
import ChronicleTurnCluster from "./ChronicleTurnCluster.svelte";

const onOpenReasoningDetails = vi.fn();
const onDraftTicket = vi.fn();
function cluster(overrides: Partial<ChronicleTurnClusterItem> = {}): ChronicleTurnClusterItem {
	return {
		kind: "turn_cluster",
		chronologyAt: "2026-09-10T10:00:00Z",
		anchorId: "turn-1",
		turnRecordId: "record-1",
		turnId: "plan",
		title: "Plan",
		createdAt: "2026-09-10T10:00:00Z",
		turnPresentation: "llm_turn",
		sections: [{ kind: "turn_result", markdown: "Update the garden notes." }],
		modelProfileId: "sandbox",
		usage: null,
		prompt: null,
		facts: {
			startedAt: "2026-09-10T10:00:00Z",
			endedAt: "2026-09-10T10:00:03.400Z",
		},
		...overrides,
	};
}
async function render(value: ChronicleTurnClusterItem, compressHistory = false) {
	const { target } = mountTest(ChronicleTurnCluster, {
		cluster: value,
		isFocused: false,
		compressHistory,
		onOpenReasoningDetails,
		onDraftTicket,
	});
	await tick();
	return target;
}
afterEach(() => vi.clearAllMocks());

describe("chronicle turn disclosure", () => {
	it("shows the full short result without empty prompt or reasoning panels and keeps issue creation attached to that result", async () => {
		const target = await render(cluster(), true);
		expect(target.querySelector('[data-section="turn-result"]')?.textContent).toContain(
			"Update the garden notes.",
		);
		expect(target.querySelector('[data-section="turn-prompt"]')).toBeNull();
		expect(target.querySelector('[data-section="thinking-preview"]')).toBeNull();
		expect(target.querySelector("[popover]")).toBeNull();
		target.querySelector<HTMLButtonElement>('[data-action="open-turn-details"]')?.click();
		expect(onOpenReasoningDetails).toHaveBeenCalledWith("record-1");
		target.querySelector<HTMLButtonElement>(".create-issue-button")?.click();
		expect(onDraftTicket).toHaveBeenCalledWith({ kind: "turn_result", turnRecordId: "record-1" });
	});

	it("expands and collapses structured results in place while keeping reasoning behind its own control", async () => {
		const result = `## Plan\n\n${"Keep the scope focused. ".repeat(20)}\n\n- Validate the rendered notes.\n- Preserve the watering schedule.`;
		const target = await render(
			cluster({
				sections: [
					{ kind: "turn_result", markdown: result },
					{
						kind: "thinking_preview",
						text: "Consider the existing schedule first.",
						preview: "Consider the existing schedule first.",
						previewTruncated: false,
						toolCallCount: 0,
						traceItemCount: 1,
					},
				],
			}),
			true,
		);
		expect(target.textContent).not.toContain("Preserve the watering schedule.");
		expect(target.textContent).not.toContain("Consider the existing schedule first.");
		const reasoningButton = target.querySelector('[data-action="open-reasoning-details"]');
		const turnDetails = target.querySelector('[data-action="open-turn-details"]');
		if (!reasoningButton || !turnDetails) throw new Error("Expected reasoning and turn details");
		expect(reasoningButton.closest(".footer-actions")).toBeTruthy();
		expect(reasoningButton.nextElementSibling).toBe(turnDetails);
		expect(target.querySelector(".thinking-section")).toBeNull();
		const toggle = target.querySelector<HTMLButtonElement>(
			".result-header-row .chronicle-expand-button",
		);
		toggle?.click();
		await tick();
		expect(target.querySelectorAll('[data-section="turn-result"] li')).toHaveLength(2);
		target.querySelector<HTMLButtonElement>('[data-action="open-reasoning-details"]')?.click();
		expect(onOpenReasoningDetails).toHaveBeenCalledWith("record-1", "reasoning");
		toggle?.click();
		await tick();
		expect(target.querySelector(".turn-result-markdown li")).toBeNull();
	});

	it("opens the actual prompt independently of the result and shows reported cost without token counters", async () => {
		const target = await render(
			cluster({
				prompt: "Update the watering notes.",
				usage: {
					input: 4200,
					output: 300,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 4500,
					cost: { input: 0.02, output: 0.01, cacheRead: 0, cacheWrite: 0, total: 0.03 },
				},
			}),
		);
		expect(target.querySelector(".entry-metadata")?.textContent).toBe("sandbox · $0.03");
		expect(target.textContent).not.toContain("4200");
		expect(target.querySelector(".entry-timing")?.textContent).toContain("3.4s");
		target.querySelector<HTMLButtonElement>('[data-section="turn-prompt"]')?.click();
		expect(onOpenReasoningDetails).toHaveBeenCalledWith("record-1", "input");
		expect(target.querySelector('[data-section="turn-result"]')?.textContent).toContain(
			"Update the garden notes.",
		);
	});
});

describe("ended progress", () => {
	it.each([
		["failed", "Interrupted"],
		["superseded", "Interrupted"],
		["succeeded", "Final status not recorded"],
	])("renders %s without active steps", async (attemptStatus, label) => {
		const target = await render(
			cluster({
				sections: [
					{
						kind: "turn_progress",
						attemptStatus,
						report: {
							title: "Delivery",
							steps: [
								{ id: "active", label: "Publish", status: "in_progress" },
								{ id: "future", label: "Merge", status: "incomplete" },
							],
							links: [{ id: "pr", label: "PR #53", url: "https://example.test/pr/53" }],
						},
					},
				],
			}),
		);
		expect(target.textContent).toContain(label);
		expect(target.textContent).toContain("Related resources");
		expect(target.querySelector('[data-progress-status="in_progress"]')).toBeNull();
		expect(target.querySelector('[data-progress-step="future"]')?.textContent).toContain(
			"Incomplete",
		);
	});
});

describe("result reading order", () => {
	it("updates a completed turn's summary and outline independently on refresh", async () => {
		const result = (heading: string, resultSummary: string) =>
			cluster({
				sections: [{ kind: "turn_result", markdown: `## ${heading}\n\nDetails.`, resultSummary }],
			});
		const current = fromStore(writable(result("Checks", "Running checks.")));
		const { target } = mountTest(ChronicleTurnCluster, {
			get cluster() {
				return current.current;
			},
			isFocused: false,
			compressHistory: true,
			onOpenReasoningDetails,
		});
		await tick();
		expect(target.querySelector(".result-summary")?.textContent).toBe("Running checks.");
		current.current = result("Checks", "Checks passed.");
		await tick();
		expect(target.querySelector(".result-summary")?.textContent).toBe("Checks passed.");
		expect(target.querySelector(".result-outline li")?.textContent).toBe("Checks");
		current.current = result("Validation", "Checks passed.");
		await tick();
		expect(target.querySelector(".result-outline li")?.textContent).toBe("Validation");
	});

	it("shows a recorded summary once, ahead of supporting prompt details", async () => {
		const target = await render(
			cluster({
				sections: [
					{
						kind: "turn_result",
						markdown: "PR #53 updated with commit abc123.",
						resultSummary: "PR #53 updated with commit abc123.",
					},
				],
				prompt: "Publish the change.",
			}),
		);
		expect(
			target.querySelector('[data-section="turn-result"]')?.textContent?.match(/PR #53 updated/g),
		).toHaveLength(1);
		const result = target.querySelector('[data-section="turn-result"]');
		const prompt = target.querySelector('[data-section="turn-prompt"]');
		if (!result || !prompt) throw new Error("Expected result and prompt");
		expect(result.compareDocumentPosition(prompt) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
	});
	it("keeps validation limitations discoverable before opening the complete original report", async () => {
		const target = await render(
			cluster({
				sections: [
					{
						kind: "turn_result",
						markdown:
							"Links implemented.\n\n## What changed\n\nAdded the shared helper.\n\n## Validation limitations\n\nFull validation was not run.",
					},
				],
			}),
			true,
		);
		expect(target.querySelector(".result-summary")?.textContent).toBe("Links implemented.");
		expect(target.querySelector(".result-outline")?.textContent).toContain(
			"Validation limitations",
		);
		const toggle = target.querySelector<HTMLButtonElement>(
			".result-header-row .chronicle-expand-button",
		);
		expect(toggle?.textContent).toContain("Read full result");
		toggle?.click();
		await tick();
		expect(target.querySelector(".turn-result-markdown")?.textContent).toContain(
			"Full validation was not run.",
		);
		expect(target.querySelector(".result-outline")).toBeNull();
	});
});

describe("operator decision cards", () => {
	async function renderDecision(text: string, actionLabel = "Approve plan") {
		const target = await render(
			cluster({
				turnId: "plan_review",
				title: "Review Plan",
				turnPresentation: "operator_decision",
				actionLabel,
				modelProfileId: null,
				sections: [{ kind: "operator_decision", text }],
			}),
		);
		return target.querySelector('[data-section="operator-decision"]');
	}

	it("shows the action label ahead of actor and submitted fields", async () => {
		const decision = await renderDecision("Actor:\nJonas\n\nNotes:\nLooks good");
		const items = decision?.querySelectorAll(".decision-action, dt, dd") ?? [];
		expect(Array.from(items, (item) => item.textContent)).toEqual([
			"Approve plan",
			"Actor",
			"Jonas",
			"Notes",
			"Looks good",
		]);
	});

	it.each([
		["Approve plan", "Approve plan"],
		["Approve", "Approved"],
	])("renders the bare decision %s once as %s", async (text, actionLabel) => {
		const decision = await renderDecision(text, actionLabel);
		expect(decision?.textContent?.trim()).toBe(actionLabel);
		expect(decision?.querySelector(".decision-fields")).toBeNull();
	});
});
