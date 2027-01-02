import { SYSTEM_ACTOR } from "@leitwerk-dev/domain";
import examples from "@leitwerk-dev/example-processes";
import { buildExtensionCatalogFromModules } from "@leitwerk-dev/extension-runtime/testing";
import { createTestQuestion } from "@leitwerk-dev/test-support/fixtures";
import { expect, it } from "vitest";
import { createAcceptedLlmTurn } from "../helpers/accepted-llm-turn.ts";
import { setupMountedUiHarness, teardownMountedUiHarness, waitFor } from "../helpers/ui-harness.ts";

it("opens a past execution's questions directly without loading earlier Chronicle pages", async () => {
	let instanceId = "";
	const harness = await setupMountedUiHarness({
		extensionCatalog: buildExtensionCatalogFromModules([examples]),
		route: () => `/processes/${instanceId}`,
		prepare({ ctx }) {
			const { processes, questionRequests } = ctx.deps;
			instanceId = processes.create({
				processId: "single_prompt_process",
				selectedTurnId: "run_single_prompt",
				lifecycleStatus: "active",
			}).id;
			for (let i = 0; i <= 40; i++) {
				createAcceptedLlmTurn(ctx, {
					id: `trn_${i}`,
					instanceId,
					turnId: "run_single_prompt",
					turnType: "llm",
					status: i === 40 ? "running" : "succeeded",
					startedAt: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
				});
			}
			const ask = (turnRecordId: string, toolCallId: string) =>
				questionRequests.createIdempotent({
					instanceId,
					turnRecordId,
					toolCallId,
					questions: [createTestQuestion({ question: toolCallId })],
				}).request;
			for (const [turn, answer] of [
				["trn_0", "Past answer"],
				["trn_40", "Recent answer"],
			]) {
				questionRequests.answer({
					id: ask(turn, "Choose a strategy").id,
					actor: SYSTEM_ACTOR,
					answers: [answer],
				});
			}
			ask("trn_0", "Cancelled question");
			questionRequests.cancelOpenByTurn(instanceId, "trn_0");
			ask("trn_40", "Live question");
		},
	});
	try {
		const api = `/api/processes/${instanceId}`;
		const oldTrace = `${api}/turn-records/trn_0/inspection?section=trace`;
		const inspect = (turn: string) => {
			window.history.pushState(
				null,
				"",
				`/processes/${instanceId}?inspect=execution&turnRecordId=${turn}&section=trace`,
			);
			window.dispatchEvent(new PopStateEvent("popstate"));
		};
		const inspector = () => document.querySelector('[data-section="process-inspector"]');
		await waitFor(() =>
			expect(document.querySelector('[data-section="live-tail"]')).not.toBeNull(),
		);
		expect(document.querySelector('[data-turn-record-id="trn_0"]')).toBeNull();
		expect(harness.fetchHarness.count(oldTrace)).toBe(0);
		expect(harness.fetchHarness.count(`${api}/turn-records/trn_40/inspection?section=trace`)).toBe(
			0,
		);

		inspect("trn_0");
		await waitFor(() => expect(inspector()?.textContent).toContain("Past answer"));
		expect(inspector()?.textContent).toContain("Cancelled question");
		expect(inspector()?.textContent).not.toContain("No trace activity was recorded");
		expect(inspector()?.textContent).not.toContain("Recent answer");
		expect(inspector()?.textContent).not.toContain("Live question");
		expect(harness.fetchHarness.count(oldTrace)).toBe(1);
		expect(harness.fetchHarness.count(`${api}/ui-snapshot?beforeTurnRecordId=trn_1`)).toBe(0);

		inspect("trn_40");
		await waitFor(() => expect(inspector()?.textContent).toContain("Recent answer"));
		expect(inspector()?.querySelectorAll(".answer-summary")).toHaveLength(1);
		expect(inspector()?.textContent).toContain("Live question");
		expect(inspector()?.textContent).toContain("Answer in chronicle");
		expect(inspector()?.textContent).not.toContain("Past answer");
		expect(harness.fetchHarness.count(`${api}/ui-snapshot`)).toBe(1);
	} finally {
		await teardownMountedUiHarness(harness);
	}
});
