import coding from "@leitwerk-dev/coding";
import { buildExtensionCatalogFromModules } from "@leitwerk-dev/extension-runtime/testing";
import forgejo from "@leitwerk-dev/forgejo";
import { createForgejoRepoChange } from "@leitwerk-dev/forgejo-repo-change";
import { gitSshIntegration } from "@leitwerk-dev/git-ssh";
import { repositorySettingsIdentity } from "@leitwerk-dev/process-sdk";
import { createPersistentIntegrationFixture } from "@leitwerk-dev/test-support/integration";
import woodpecker from "@leitwerk-dev/woodpecker";
import { expect, it, onTestFinished, vi } from "vitest";

const apiOrigin = "https://api.example.test";
const webOrigin = "https://web.example.test";
const repo = {
	id: 42,
	name: "project",
	owner: { login: "team" },
	full_name: "team/project",
	html_url: `${webOrigin}/team/project`,
	ssh_url: "git@web.example.test:team/project.git",
	default_branch: "main",
};

it.each([
	{ retained: apiOrigin, discoverFirst: true },
	{ retained: webOrigin, discoverFirst: false },
	{ retained: null, discoverFirst: true },
	{ retained: null, discoverFirst: false },
])("shares Forgejo settings across discovery, UI and issue launches with split hosts (%j)", async ({
	retained,
	discoverFirst,
}) => {
	const request = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
		const path = new URL(String(url)).pathname;
		if (path.endsWith("/user/repos")) return Response.json([repo]);
		if (path.endsWith("/user")) return Response.json({ login: "leitwerk" });
		throw new Error(`Unexpected request to ${path}`);
	});
	onTestFinished(() => request.mockRestore());
	const change = createForgejoRepoChange({ docker: false });
	const storage = createPersistentIntegrationFixture("forgejo-settings-", (config) => {
		config.extensions.forgejo = {
			profiles: { team: { base_url: apiOrigin, token: "fixture" } },
			ticket_creation: { enabled: false },
		};
		config.extensions.woodpecker = {
			profiles: { team: { base_url: "https://ci.example.test", token: "fixture" } },
		};
	});
	onTestFinished(() => storage.dispose());
	const { ctx } = await storage.open({
		listen: false,
		extensionCatalog: buildExtensionCatalogFromModules([
			coding,
			forgejo,
			woodpecker,
			{
				manifest: { id: "git-ssh", version: "1.0.0" },
				setupServer(api) {
					api.provide(gitSshIntegration, {
						profiles: () => ["team"],
						async preflight() {
							throw new Error("No launch expected");
						},
					});
				},
			},
			change.extension,
		]),
	});
	const settings = ctx.deps.scopedSettingsService;
	if (!settings) throw new Error("Missing scoped settings");
	const identity = repositorySettingsIdentity(retained ?? apiOrigin, repo.id);
	const previous =
		retained &&
		settings.discover({
			scopeType: "repository",
			identity,
			aliases: [repo.ssh_url],
			label: "team/old-name",
		});
	if (discoverFirst) await settings.refresh();
	const launcher = change.launcher.launcher;
	const ui = await launcher.ui?.resolveLaunchConfig(
		{ forgejoProfile: "team", repository: repo.full_name, prompt: "Update" },
		{},
	);
	if (!ui?.ok) throw new Error("Expected UI launch");
	const issue = await launcher.resolveIssueLaunchConfig({
		profile: "team",
		repository: repo,
		labels: { trigger: "start", done: "done" },
		issue: { number: 1, title: "Update", body: "", html_url: `${repo.html_url}/issues/1` },
	});
	for (const launch of [ui.launchConfig, issue]) {
		expect(launch.projects?.[0].settingsRepository).toEqual({
			origin: retained ?? apiOrigin,
			repositoryId: repo.id,
			aliases: [repo.ssh_url],
		});
	}
	await settings.refresh();
	const refreshed = settings.findSubject("repository", identity);
	expect(refreshed?.label).toBe(repo.full_name);
	if (previous) expect(refreshed?.id).toBe(previous.id);
});
