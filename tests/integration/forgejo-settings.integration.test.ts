import { buildExtensionCatalogFromModules } from "@leitwerk-dev/extension-runtime/testing";
import forgejo from "@leitwerk-dev/forgejo";
import { repositorySettingsIdentity } from "@leitwerk-dev/process-sdk";
import { createPersistentIntegrationFixture } from "@leitwerk-dev/test-support/integration";
import { expect, it, vi } from "vitest";

it("refreshes a retained Forgejo profile binding when the website uses another host", async ({
	onTestFinished,
}) => {
	const origin = "https://api.example.test";
	const repo = {
		id: 42,
		full_name: "team/project",
		html_url: "https://web.example.test/team/project",
		ssh_url: "git@web.example.test:team/project.git",
	};
	const request = vi
		.spyOn(globalThis, "fetch")
		.mockImplementation(async () => Response.json([repo]));
	onTestFinished(() => request.mockRestore());
	const storage = createPersistentIntegrationFixture("forgejo-settings-", (config) => {
		config.extensions.forgejo = {
			profiles: { team: { base_url: origin, token: "fixture" } },
			ticket_creation: { enabled: false },
		};
	});
	onTestFinished(() => storage.dispose());
	const { ctx } = await storage.open({
		listen: false,
		extensionCatalog: buildExtensionCatalogFromModules([forgejo]),
	});
	const settings = ctx.deps.scopedSettingsService;
	if (!settings) throw new Error("Missing scoped settings");
	const retained = settings.discover({
		scopeType: "repository",
		identity: repositorySettingsIdentity(origin, repo.id),
		aliases: [repo.ssh_url],
		label: "team/old-name",
	});
	await settings.refresh();
	expect(settings.getSubject(retained.id)?.label).toBe(repo.full_name);
});
