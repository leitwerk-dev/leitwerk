import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
	createSandboxApp,
	type SandboxCompositionFactory,
	type SandboxInput,
	sandboxConfig,
} from "@leitwerk-dev/dev-sandbox";
import { test as base, expect } from "@playwright/test";
import notebook from "../../sandbox/composition.js";
import jira from "../../sandbox/jira-gitlab-composition.js";
import forgejo, { createProviderComposition } from "../../sandbox/provider-composition.js";
import tickets from "../../sandbox/ticket-composition.js";

const test = base.extend<{
	openControls: (factory: SandboxCompositionFactory, mode?: SandboxInput["mode"]) => Promise<void>;
}>({
	openControls: async ({ page, baseURL }, use) => {
		const root = await mkdtemp(path.join(tmpdir(), "sandbox-controls-"));
		const backend = `http://127.0.0.1:${process.env.LEITWERK_BROWSER_API_PORT}`;
		let sandbox: Awaited<ReturnType<typeof createSandboxApp>> | undefined;
		try {
			await use(async (factory, mode = "scripted") => {
				const input: SandboxInput = {
					paths: { directory: root, root, workspaceRoot: root },
					urls: { backend, ui: String(baseURL) },
					mode,
					modelProfileId: "sandbox",
				};
				// Listing the real-mode choices needs no credentials or model calls.
				if (mode === "real")
					await writeFile(
						path.join(root, "model.json"),
						JSON.stringify({
							default_model_profile: "sandbox",
							model_profiles: [
								{
									id: "sandbox",
									provider: "openai",
									model_id: "gpt-4o-mini",
									thinking_level: "off",
								},
							],
							providers: { openai: {} },
						}),
						{ mode: 0o600 },
					);
				sandbox = await createSandboxApp(sandboxConfig(input), input, factory);
				await sandbox.context.listen();
				await page.goto(`${backend}/__local`);
			});
		} finally {
			await page.close();
			await sandbox?.stop();
			await rm(root, { force: true, recursive: true, maxRetries: 5 });
		}
	},
});

test("notebook controls explain the last approval and enable local response loss", async ({
	openControls,
	page,
}) => {
	await openControls(notebook);
	await expect(page.getByText("Scripted model", { exact: true })).toBeVisible();
	await expect(page.getByText(/can publish the change without another approval/)).toBeVisible();
	await page.getByLabel("Scenario", { exact: true }).selectOption("turn-rail");
	await expect(page.getByText(/three plan revisions/i)).toBeVisible();
	const toggle = page.getByRole("checkbox", { name: /lose the next ticket response/i });
	await toggle.check();
	await page.getByRole("button", { name: "Refresh" }).click();
	await expect(toggle).toBeChecked();
	await expect(page.getByRole("button", { name: "Create source issue" })).toHaveCount(0);
});

test("provider tickets offer a working start action without delivery or local write controls", async ({
	openControls,
	page,
}) => {
	await openControls(tickets);
	await page.getByLabel("Scenario", { exact: true }).selectOption("ticket");
	await expect(page.getByRole("button", { name: "Create source issue" })).toHaveCount(0);
	await expect(page.getByRole("checkbox")).toHaveCount(0);
	await expect(page.getByText(/Forgejo, GitHub, GitLab and Jira/)).toBeVisible();
	await page.getByRole("button", { name: "Start fresh scenario" }).click();
	await expect(
		page.getByRole("link", { name: "Prepare a follow-up ticket for the weekly review" }),
	).toBeVisible({ timeout: 15000 });
	await expect(page.getByText(/plan_decision/)).toBeVisible({ timeout: 15000 });
});

test("Forgejo controls report a denied write before any process appears", async ({
	openControls,
	page,
}) => {
	await openControls(
		createProviderComposition(undefined, () => ({
			profiles: () => ["local"],
			async preflight() {
				return { ok: false, access: "write", detail: "Local write denied" };
			},
		})),
	);
	await page.getByLabel("Scenario", { exact: true }).selectOption("forgejo-change");
	await page.getByRole("button", { name: "Start fresh scenario" }).click();
	await expect(page.locator("#notice")).toContainText(/SSH.*read\/write/i, { timeout: 15000 });
	await expect(page.locator("#processes").getByRole("link")).toHaveCount(0);
});

test("Forgejo controls create a source issue and open the launcher gallery", async ({
	openControls,
	page,
}) => {
	await openControls(forgejo);
	await page.getByRole("button", { name: "Create source issue" }).click();
	await expect(
		page.locator("#provider-actions").getByRole("link", { name: /Review watering/ }),
	).toBeVisible();
	await page.getByRole("link", { name: "Open launchers in Leitwerk" }).click();
	await expect(page).toHaveURL(/\/processes\/new$/);
	await expect(page.getByText("Forgejo Repo Change", { exact: true }).first()).toBeVisible();
});

test("real mode omits scripted failures, delays and repair variants", async ({
	openControls,
	page,
}) => {
	await openControls(forgejo, "real");
	await expect(page.getByText("Real model", { exact: true })).toBeVisible();
	const choices = page.getByLabel("Scenario", { exact: true }).locator("option");
	await expect(choices.filter({ hasText: "forgejo-change" })).toHaveCount(1);
	expect(await choices.allTextContents()).not.toContain("failure");
	await expect(
		choices.filter({ hasText: /startup|forgejo-ci|forgejo-feedback|turn-rail/ }),
	).toHaveCount(0);
});

test("Jira controls link to local issues and the GitLab launcher", async ({
	openControls,
	page,
}) => {
	await openControls(jira);
	await page.getByRole("button", { name: "Plan awaiting approval" }).click();
	const issue = page.locator("#issues").getByRole("link", { name: /ATLAS-1/ });
	await expect(issue).toBeVisible();
	await issue.click();
	await expect(page.getByText(/ATLAS-1.*Align checkout dates with the delivery API/)).toBeVisible();
	await page.goBack();
	await page.getByRole("link", { name: "GitLab launcher" }).click();
	await expect(
		page.getByRole("checkbox", { name: "Review the plan before implementation" }),
	).toBeChecked();
});
