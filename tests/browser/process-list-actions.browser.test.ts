import exampleProcessesExtension from "@leitwerk-dev/example-processes";
import { buildExtensionCatalogFromModules } from "@leitwerk-dev/extension-runtime/testing";
import { createDurableWsFrame } from "@leitwerk-dev/protocol";
import { box, expect, test } from "./fixtures.js";

test.use({
	viewport: { width: 1440, height: 800 },
	browserServerOptions: {
		tempPrefix: "leitwerk-process-list-actions-",
		createExtensionCatalog: () => buildExtensionCatalogFromModules([exampleProcessesExtension]),
	},
});

test("keeps the last row's actions reachable outside the list", async ({ page, leitwerk }) => {
	for (const title of ["First completed run", "Second completed run"]) {
		leitwerk.ctx.deps.processes.create({
			processId: "single_prompt_process",
			selectedTurnId: "run_single_prompt",
			lifecycleStatus: "completed",
			title,
		});
	}
	await page.goto("/processes");
	const triggers = page.getByRole("button", { name: /^Open actions for / });
	await expect(triggers).toHaveCount(2);
	const trigger = triggers.last();
	const menu = page.getByRole("menu");
	const retry = menu.getByRole("menuitem", { name: "Retry as new process" });
	const remove = menu.getByRole("menuitem", { name: "Delete process" });
	const results = page.locator('[data-section="process-browser-results"]');

	// At each width, opening the menu focuses Retry without scrolling the results.
	for (const width of [1440, 1121, 1024, 390, 320]) {
		await page.setViewportSize({ width, height: 800 });
		await expect(page.getByRole("button", { name: /^(Sort by )?Timeline/ })).toBeVisible();
		const time = await box(results.locator(".time-cell").last());
		const actions = await box(trigger);
		expect(time.x + time.width).toBeLessThanOrEqual(actions.x + 1);
		expect(actions.x + actions.width).toBeLessThanOrEqual(width);
		await trigger.click();
		await expect(trigger).toHaveAttribute("aria-expanded", "true");
		await expect(retry).toBeFocused();
		await expect(remove).toBeInViewport({ ratio: 1 });
		expect(await results.evaluate((element) => element.scrollTop)).toBe(0);

		// ArrowDown reaches Delete, and clicking it opens the confirmation.
		await page.keyboard.press("ArrowDown");
		await expect(remove).toBeFocused();
		if (width === 1440) {
			// The menu fits on screen, and Playwright clicks Delete at its center below the results.
			await expect(menu).toBeInViewport({ ratio: 1 });
			const resultsBox = await box(results);
			const removeBox = await box(remove);
			expect(removeBox.y + removeBox.height / 2).toBeGreaterThan(resultsBox.y + resultsBox.height);
		}
		await remove.click();
		await expect(menu.getByText(/Permanently delete /)).toBeVisible();

		// Escape closes the menu from the confirmation and returns focus to the row trigger.
		await page.keyboard.press("Escape");
		await expect(menu).toBeHidden();
		await expect(trigger).toHaveAttribute("aria-expanded", "false");
		await expect(trigger).toBeFocused();
	}

	// Clicking outside the menu dismisses it.
	await trigger.click();
	await page.getByRole("heading", { name: "All processes" }).click();
	await expect(menu).toBeHidden();
	await expect(trigger).toHaveAttribute("aria-expanded", "false");

	// Moving focus outside dismisses the menu and leaves focus on Refresh.
	await trigger.click();
	await expect(retry).toBeFocused();
	await page.getByRole("button", { name: "Refresh" }).focus();
	await expect(menu).toBeHidden();
	await expect(page.getByRole("button", { name: "Refresh" })).toBeFocused();

	// With only 30 pixels below the trigger, the menu fits above it.
	await page.setViewportSize({ width: 1440, height: 800 });
	const triggerBox = await box(trigger);
	await page.setViewportSize({
		width: 1440,
		height: Math.ceil(triggerBox.y + triggerBox.height + 30),
	});
	await trigger.click();
	await expect(menu).toBeInViewport({ ratio: 1 });
	const menuBox = await box(menu);
	expect(menuBox.y + menuBox.height).toBeLessThan((await box(trigger)).y);
});

test("closes the menu when its trigger scrolls out of the visible results area", async ({
	page,
	leitwerk,
}) => {
	for (let index = 0; index < 20; index++) {
		leitwerk.ctx.deps.processes.create({
			processId: "single_prompt_process",
			selectedTurnId: "run_single_prompt",
			lifecycleStatus: "completed",
			title: `Scroll test run ${index}`,
		});
	}
	await page.goto("/processes");
	const results = page.locator('[data-section="process-browser-results"]');
	const trigger = page.getByRole("button", { name: /^Open actions for / }).first();
	const menu = page.getByRole("menu");

	// Open the menu while the first row's trigger is fully visible.
	await trigger.click();
	await expect(trigger).toBeInViewport({ ratio: 1 });
	await expect(trigger).toHaveAttribute("aria-expanded", "true");
	await expect(menu).toBeVisible();

	// Confirm that scrolling the results moves the entire trigger above their visible area.
	const startScrollTop = await results.evaluate((element) => element.scrollTop);
	await results.evaluate((element) => {
		element.scrollTo({ top: element.scrollHeight, behavior: "instant" });
	});
	await expect
		.poll(() => results.evaluate((element) => element.scrollTop))
		.toBeGreaterThan(startScrollTop);
	const resultsBox = await box(results);
	const triggerBox = await box(trigger);
	expect(triggerBox.y + triggerBox.height).toBeLessThan(resultsBox.y);

	// Once the trigger is clipped, the menu closes and the trigger reports it as collapsed.
	await expect(menu).toBeHidden();
	await expect(trigger).toHaveAttribute("aria-expanded", "false");
});

test("keeps a second-page result in place through a live reorder and Back", async ({
	page,
	leitwerk,
}) => {
	const { ctx } = leitwerk;
	const runs = Array.from({ length: 140 }, (_, i) =>
		ctx.deps.processes.create({
			processId: "single_prompt_process",
			selectedTurnId: null,
			lifecycleStatus: "completed",
			title: `Return check ${String(i).padStart(3, "0")}`,
		}),
	);
	await page.goto("/processes");
	const search = page.getByRole("searchbox", { name: "Search processes by title or prompt" });
	await search.fill("Return check");
	await page.getByRole("button", { name: "Sort by Process", exact: true }).click();
	await expect(page.getByRole("link", { name: /^Return check 000/ })).toHaveCount(1);
	await page.getByRole("button", { name: "Show more" }).click();
	const result = page.getByRole("link", { name: /^Return check 120/ });
	await result.evaluate((link) => link.scrollIntoView({ block: "center", behavior: "instant" }));
	await result.focus();
	const y = (await box(result)).y;
	async function expectPosition() {
		await expect(result).toBeFocused();
		await expect(result).toBeInViewport();
		await expect.poll(async () => Math.abs((await box(result)).y - y)).toBeLessThan(2);
	}

	const process = ctx.deps.processes.update(runs[0].id, { title: "Return check 999" });
	if (!process) throw new Error("Missing process for live reorder");
	ctx.broadcaster.broadcast(
		createDurableWsFrame({
			type: "process.updated",
			instanceId: process.id,
			payload: { process, changedFields: ["title"] },
		}),
	);
	await expect(page.getByRole("link", { name: /^Return check 999/ })).toHaveCount(1);
	await expectPosition();

	await page.keyboard.press("Enter");
	await expect(page.locator('[data-role="chronicle-scroll"]')).toBeVisible();
	const revalidated = page.waitForResponse(
		(response) =>
			response.url().includes("/api/processes/browse?") &&
			new URL(response.url()).searchParams.get("offset") === "100",
	);
	await page.goBack();
	await revalidated;
	await expect(search).toHaveValue("Return check");
	await expect(page.getByRole("button", { name: "Refresh", exact: true })).toBeEnabled();
	await expectPosition();
});
