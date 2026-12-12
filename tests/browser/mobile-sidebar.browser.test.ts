import exampleProcessesExtension from "@leitwerk-dev/example-processes";
import { buildExtensionCatalogFromModules } from "@leitwerk-dev/extension-runtime/testing";
import { box, expect, expectNoPageOverflow, test } from "./fixtures.js";

test.use({
	viewport: { width: 390, height: 844 },
	browserServerOptions: {
		tempPrefix: "leitwerk-mobile-sidebar-browser-",
		createExtensionCatalog: () => buildExtensionCatalogFromModules([exampleProcessesExtension]),
	},
});

test("keeps mobile navigation reachable and hides the drawer until requested", async ({
	page,
	leitwerk,
}) => {
	const process = leitwerk.ctx.deps.processes.create({
		processId: "single_prompt_process",
		selectedTurnId: "run_single_prompt",
		lifecycleStatus: "active",
		externalId: "MOBILE-SIDEBAR-001",
	});
	await page.goto(`/processes/${process.id}`);
	await page.waitForSelector('[data-page="process-detail"]');

	const menuButton = page.getByRole("button", { name: "Open navigation" });
	const drawer = page.locator('[data-mobile-sidebar="drawer"]');
	const sidebar = drawer.locator('[data-column="sidebar"]');

	await expect(menuButton).toBeVisible();
	await expect(menuButton).toBeInViewport();
	await expect(sidebar).not.toBeVisible();

	await menuButton.click();
	await expect(menuButton).toHaveAttribute("aria-expanded", "true");
	await expect(drawer).toHaveAttribute("role", "dialog");
	await expect(sidebar).toBeVisible();
	await expect(drawer.getByRole("button", { name: "Close navigation" })).toBeFocused();

	await page.keyboard.press("Escape");
	await expect(sidebar).not.toBeVisible();
	await expect(menuButton).toBeFocused();

	await page.goto("/processes/new");
	await page.waitForSelector('[data-page="home"]');
	await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
	await expect(menuButton).toBeInViewport();

	await menuButton.click();
	await drawer.getByRole("link", { name: "All processes" }).click();
	await expect(page).toHaveURL(/\/processes$/);
	await expect(sidebar).not.toBeVisible();
});

test("clamps the expanded and rail popovers, keeping filters above the scrolling list", async ({
	browserName,
	page,
	leitwerk,
}, testInfo) => {
	const type = "single_prompt_process";
	const processes = leitwerk.ctx.deps.processes;
	const target = processes.create({
		processId: type,
		lifecycleStatus: "waiting",
		selectedTurnId: "run_single_prompt",
		title: "Ready for operator review",
	});
	processes.create({
		processId: type,
		lifecycleStatus: "error",
		selectedTurnId: "run_single_prompt",
		title: "Review could not start",
	});
	for (let i = 1; i <= 43; i++) {
		processes.create({
			processId: type,
			lifecycleStatus: "active",
			selectedTurnId: "run_single_prompt",
			title: `Pipeline run ${i}`,
		});
	}
	leitwerk.ctx.deps.futureExecutions.create({
		kind: "launch",
		scheduleKind: "cron",
		processId: type,
		payloadJson: "{}",
		cronExpression: "0 9 * * 1",
		nextRunAt: "2099-02-02T09:00:00.000Z",
	});
	processes.create({
		processId: "k8s_smoke_process",
		lifecycleStatus: "discovered",
		selectedTurnId: null,
		title: "Dependency review",
	});

	const height = 640;
	await page.setViewportSize({ width: 1230, height });
	await page.emulateMedia({ reducedMotion: "reduce" });
	await page.goto("/");
	const expanded = page.locator('[data-sidebar-state="expanded"]');
	const typeButton = expanded.locator(`[data-process-type="${type}"]`);
	async function capture(name: string) {
		if (testInfo.project.name !== "chromium") return;
		await page.evaluate(() => document.fonts.ready);
		await page.screenshot({ path: testInfo.outputPath(`${name}.png`) });
	}
	await expect(typeButton).toBeVisible();
	await capture("sidebar-expanded-types");
	await typeButton.focus();
	await page.keyboard.press("Enter");
	const panel = page.locator("#processes-popover");
	const search = panel.getByRole("searchbox", { name: "Search instances" });
	const status = panel.getByRole("combobox", { name: "Filter by status" });
	const scroll = panel.locator(".popover-scroll");
	await expect(search).toBeFocused();
	await expect(panel.getByRole("link")).toHaveCount(40);
	const large = await box(panel);
	const sidebar = await box(expanded);
	expect(large.x).toBeGreaterThanOrEqual(sidebar.x + sidebar.width);
	expect(large.width).toBeLessThanOrEqual(600);
	expect(large.y).toBeGreaterThanOrEqual(0);
	await expect
		.poll(async () => {
			const bounds = await box(panel);
			return bounds.y + bounds.height;
		})
		.toBeLessThanOrEqual(height);
	await capture("sidebar-expanded-instances");
	const top = (await box(status)).y;
	await scroll.evaluate((node) => {
		node.scrollTop = node.scrollHeight;
	});
	expect(await scroll.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
	expect((await box(status)).y).toBe(top);
	const loadMore = panel.getByRole("button", { name: "Load more" });
	await loadMore.focus();
	await page.keyboard.press("Enter");
	await expect.poll(() => panel.getByRole("link").count()).toBeGreaterThan(40);
	await status.selectOption("waiting");
	await search.fill("operator review");
	await expect(panel.getByRole("link")).toHaveCount(1);
	const small = await box(panel);
	expect(small.height).toBeLessThan(large.height / 2);
	expect(await scroll.evaluate((node) => node.scrollHeight - node.clientHeight)).toBe(0);
	await expectNoPageOverflow(page);
	await page.keyboard.press("Escape");
	await expect(panel).toBeHidden();
	await expect(typeButton).toBeFocused();

	await page.getByRole("button", { name: "Collapse sidebar" }).click();
	await page.getByRole("button", { name: "Processes", exact: true }).click();
	const typeSearch = panel.getByRole("searchbox", { name: "Search process types" });
	await expect(typeSearch).toBeFocused();
	await capture("sidebar-rail-types");
	await typeSearch.fill("kubernetes");
	await expect(panel.locator("[data-process-type]")).toHaveCount(1);
	await typeSearch.fill("");
	const railType = panel.locator(`[data-process-type="${type}"]`);
	await railType.click();
	await expect(search).toBeFocused();
	await expect(panel.getByRole("link")).toHaveCount(40);
	await capture("sidebar-rail-instances");
	await panel.getByRole("button", { name: "Back to process types" }).click();
	await expect(railType).toBeFocused();
	await page.keyboard.press("Enter");
	await search.fill("operator review");
	await expect(panel.getByRole("link")).toHaveCount(1);
	await page.keyboard.press("Tab");
	await expect(status).toBeFocused();
	// macOS WebKit requires Option+Tab to include links in keyboard traversal.
	await page.keyboard.press(
		browserName === "webkit" && process.platform === "darwin" ? "Alt+Tab" : "Tab",
	);
	await expect(panel.getByRole("link")).toBeFocused();
	await page.keyboard.press("Enter");
	await expect(page).toHaveURL(`/processes/${target.id}`);
	await expect(panel).toBeHidden();
});

test("keeps instance focus inside the mobile drawer and dismisses the popover before navigation", async ({
	page,
	leitwerk,
}) => {
	const process = leitwerk.ctx.deps.processes.create({
		processId: "single_prompt_process",
		lifecycleStatus: "waiting",
		selectedTurnId: "run_single_prompt",
		title: "Mobile pending review",
	});
	await page.setViewportSize({ width: 340, height: 480 });
	await page.emulateMedia({ reducedMotion: "reduce" });
	await page.goto("/");
	const menu = page.getByRole("button", { name: "Open navigation" });
	const drawer = page.getByRole("dialog", { name: "Navigation" });
	await menu.click();
	const type = drawer.locator('[data-process-type="single_prompt_process"]');
	await type.click();
	const panel = drawer.locator("#processes-popover");
	const search = panel.getByRole("searchbox");
	await expect(search).toBeFocused();
	const outer = await box(drawer);
	const inner = await box(panel);
	expect(inner.x).toBeGreaterThan(outer.x);
	expect(inner.x + inner.width).toBeLessThanOrEqual(outer.x + outer.width);
	expect(inner.y + inner.height).toBeLessThanOrEqual(480);
	await expectNoPageOverflow(page);
	await page.keyboard.press("Escape");
	await expect(panel).toBeHidden();
	await expect(drawer).toBeVisible();
	await expect(type).toBeFocused();
	await page.keyboard.press("Escape");
	await expect(drawer).toBeHidden();
	await expect(menu).toBeFocused();

	await menu.click();
	await type.click();
	await search.fill("mobile pending review");
	await panel.getByRole("link", { name: /Mobile pending review/ }).click();
	await expect(page).toHaveURL(`/processes/${process.id}`);
	await expect(drawer).toBeHidden();
});
