import exampleProcessesExtension from "@leitwerk-dev/example-processes";
import { buildExtensionCatalogFromModules } from "@leitwerk-dev/extension-runtime/testing";
import { createDurableWsFrame } from "@leitwerk-dev/protocol";
import { describe, expect, it } from "vitest";
import {
	type MountedUiHarness,
	setupMountedUiHarness,
	teardownMountedUiHarness,
	waitFor,
} from "../helpers/ui-harness.ts";

const extensionCatalog = buildExtensionCatalogFromModules([exampleProcessesExtension]);

function click(element: Element | null) {
	element?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
}

describe("collapsed sidebar shell", () => {
	it("browses types on the rail and keeps an open, filtered query current through reconnect", async () => {
		let harness: MountedUiHarness<Record<string, never>> | null = null;
		let firstInstanceId = "";
		let secondInstanceId = "";
		const originalInnerWidth = window.innerWidth;

		Object.defineProperty(window, "innerWidth", {
			configurable: true,
			value: 1280,
		});

		try {
			harness = await setupMountedUiHarness({
				extensionCatalog,
				route: () => `/processes/${firstInstanceId}`,
				async prepare(testApp) {
					const first = testApp.ctx.deps.processes.create({
						processId: "single_prompt_process",
						selectedTurnId: "run_single_prompt",
						lifecycleStatus: "active",
						externalId: "RUN-101",
					});
					const second = testApp.ctx.deps.processes.create({
						processId: "single_prompt_process",
						selectedTurnId: "run_single_prompt",
						lifecycleStatus: "waiting",
						externalId: "RUN-102",
					});
					testApp.ctx.deps.processes.create({
						processId: "single_prompt_process",
						selectedTurnId: null,
						lifecycleStatus: "completed",
						externalId: "DONE-101",
					});
					firstInstanceId = first.id;
					secondInstanceId = second.id;
				},
			});

			window.dispatchEvent(new Event("resize"));

			await waitFor(() =>
				expect(document.querySelector('[data-sidebar-state="expanded"]')).not.toBeNull(),
			);
			await waitFor(() => expect(document.body.textContent).toContain("Leitwerk"));
			const typeSelector = '[data-process-type="single_prompt_process"]';
			await waitFor(() => expect(document.querySelector(typeSelector)).not.toBeNull());
			await waitFor(() => expect(harness?.socketObserver.hasOpenSocket()).toBe(true));

			const collapseButton = await waitFor(() => {
				const element = document.querySelector('[data-action="toggle-sidebar"]');
				expect(element).not.toBeNull();
				return element as HTMLButtonElement;
			});
			click(collapseButton);

			await waitFor(() =>
				expect(document.querySelector('[data-sidebar-state="collapsed"]')).not.toBeNull(),
			);

			const currentProcessesButton = await waitFor(() => {
				const element = document.querySelector('[data-action="sidebar-processes"]');
				expect(element).not.toBeNull();
				return element as HTMLButtonElement;
			});
			click(currentProcessesButton);

			const popover = await waitFor(() => {
				const element = document.querySelector("#processes-popover");
				expect(element).not.toBeNull();
				return element as HTMLElement;
			});

			const row = await waitFor(() => {
				const button = popover.querySelector(typeSelector);
				expect(button?.getAttribute("aria-label")).toContain("1 waiting, 1 running or queued");
				return button;
			});
			click(row);
			await waitFor(() => {
				expect(
					popover
						.querySelector(`a[href="/processes/${firstInstanceId}"]`)
						?.getAttribute("aria-current"),
				).toBe("page");
				expect(popover.textContent).toContain("RUN-102");
				expect(popover.textContent).not.toContain("DONE-101");
			});
			const status = popover.querySelector<HTMLSelectElement>('[aria-label="Filter by status"]');
			const search = popover.querySelector<HTMLInputElement>('[aria-label="Search instances"]');
			if (!status || !search) throw new Error("No instance filters");
			status.value = "waiting";
			status.dispatchEvent(new Event("change", { bubbles: true }));
			search.value = "RUN-102";
			search.dispatchEvent(new Event("input", { bubbles: true }));
			await waitFor(() => expect(popover.textContent).toContain("RUN-102"));

			const { processes } = harness.testApp.ctx.deps;
			processes.update(secondInstanceId, { lifecycleStatus: "active" });
			harness.testApp.ctx.broadcaster.broadcast(
				createDurableWsFrame({
					type: "process.updated",
					instanceId: secondInstanceId,
					payload: { process: { lifecycleStatus: "active" } },
				}),
			);
			await waitFor(() => expect(popover.textContent).toContain("No matching processes."));

			harness.socketObserver.closeActive();
			await waitFor(() => expect(harness?.socketObserver.hasOpenSocket()).toBe(false));
			processes.update(secondInstanceId, { lifecycleStatus: "waiting" }); // Missed while disconnected.
			const secondLink = await waitFor(() => {
				const link = popover.querySelector(`a[href="/processes/${secondInstanceId}"]`);
				expect(link?.textContent).toContain("RUN-102");
				return link;
			});
			expect(status.value).toBe("waiting");
			expect(search.value).toBe("RUN-102");
			expect(popover.textContent).not.toContain("RUN-101");
			click(secondLink);

			await waitFor(() => expect(window.location.pathname).toBe(`/processes/${secondInstanceId}`));
			await waitFor(() => expect(document.querySelector("#processes-popover")).toBeNull());
			click(currentProcessesButton);
			await waitFor(() => {
				const type = document.querySelector(`#processes-popover ${typeSelector}`);
				expect(type?.getAttribute("aria-label")).toContain("1 waiting, 1 running or queued");
				click(type);
			});
			await waitFor(() =>
				expect(
					document
						.querySelector(`#processes-popover a[href="/processes/${secondInstanceId}"]`)
						?.getAttribute("aria-current"),
				).toBe("page"),
			);
		} finally {
			Object.defineProperty(window, "innerWidth", {
				configurable: true,
				value: originalInnerWidth,
			});
			window.dispatchEvent(new Event("resize"));
			await teardownMountedUiHarness(harness);
		}
	});
});
