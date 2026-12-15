import path from "node:path";
import { type SandboxCompositionFactory, SandboxControlError } from "@leitwerk-dev/dev-sandbox";
import { startSandboxHarness } from "@leitwerk-dev/dev-sandbox/testing";
import { SYSTEM_ACTOR } from "@leitwerk-dev/domain";
import { LocalForgejoAdapter } from "@leitwerk-dev/forgejo/testing";
import { LocalGitHubAdapter } from "@leitwerk-dev/github/testing";
import { LocalGitLabAdapter } from "@leitwerk-dev/gitlab/testing";
import { repositorySettingsIdentity } from "@leitwerk-dev/process-sdk";
import { waitForValue } from "@leitwerk-dev/test-support/integration";
import { createExtensionTestHarness } from "@leitwerk-dev/test-support/process";
import { expect, test as plainTest } from "vitest";
import composition from "../composition.js";
import { test } from "../testing/fixture.js";
import ticketComposition from "../ticket-composition.js";

plainTest(
	"discovery preserves retained origins and separates previously shared Garden repositories",
	async ({ onTestFinished }) => {
		const oldOrigin = "http://127.0.0.1:19082";
		const sandbox = await startSandboxHarness((input) => {
			const options = { root: input.paths.directory, baseUrl: oldOrigin };
			const seed = { owner: "examples", name: "garden" };
			new LocalForgejoAdapter(options).seed(seed);
			new LocalGitHubAdapter(options).seed(seed);
			const gitlab = new LocalGitLabAdapter(options.root, oldOrigin);
			if (!gitlab.state.projects.length)
				gitlab.addProject("examples/garden", path.join(options.root, "repositories/notebook.git"));
			return ticketComposition(input);
		});
		onTestFinished(() => sandbox.stop());
		const refresh = async () => {
			const settings = sandbox.context.deps.scopedSettingsService;
			if (!settings) throw new Error("Missing settings");
			await settings.refresh();
			return settings
				.listScopes()
				.subjects.filter((s) => s.scopeType === "repository")
				.map((s) => s.identity)
				.sort();
		};
		const identities = await refresh();
		expect(identities).toContain(repositorySettingsIdentity(oldOrigin, 1));
		expect(identities).toHaveLength(3);
		const options = { root: sandbox.root, baseUrl: oldOrigin };
		const forgejo = new LocalForgejoAdapter(options);
		const github = new LocalGitHubAdapter(options);
		const original = forgejo.state.repositories[0].repository.ssh_url;
		const copy = github.state.repositories[0].repository.ssh_url;
		expect(copy).not.toBe(original);
		expect(github.git.head(copy, "main")).toBe(forgejo.git.head(original, "main"));
		await sandbox.restart();
		expect(await refresh()).toEqual(identities);
		const catalog = await sandbox.composition.createCatalog();
		const tools = await createExtensionTestHarness({
			extensions: catalog.modules.map(({ module }) => module),
		});
		onTestFinished(() => tools.close());
		// Old drafts were approved against the shared listener, including its port.
		for (const provider of ["github", "jira", "forgejo", "gitlab"]) {
			const name = `${provider}_create_issue`;
			const { destinations } = await tools.listToolDestinations(name, SYSTEM_ACTOR);
			const snapshot = await tools.resolveToolDestination(name, destinations[0].id, SYSTEM_ACTOR);
			expect(snapshot.data).toMatchObject({ baseUrl: oldOrigin });
			await tools.validateToolDestination(name, snapshot);
		}
	},
	30000,
);

plainTest(
	"ticket-only controls have no notebook fault injection or delivery operations",
	async ({ onTestFinished }) => {
		const sandbox = await startSandboxHarness(ticketComposition);
		onTestFinished(() => sandbox.stop());
		const state = await sandbox.controlState();
		expect(state.mode).toBe("scripted");
		expect(state.lostResponseEnabled).toBeUndefined();
		expect(state.forgejoDelivery).toBeFalsy();
		for (const url of ["/__local/lost-response", "/__local/providers/control"]) {
			const result = await sandbox.context.app.inject({
				method: "POST",
				url,
				payload: { enabled: true },
			});
			expect(result.statusCode).toBe(404);
		}
		const settings = sandbox.context.deps.scopedSettingsService;
		if (!settings) throw new Error("Missing scoped settings");
		await settings.refresh();
		const repos = settings.listScopes().subjects.filter((s) => s.scopeType === "repository");
		expect(new Set(repos.map((r) => r.identity)).size).toBe(3);
	},
	30000,
);

plainTest(
	"scenarios can admit through an existing launcher with prepared input",
	async ({ onTestFinished }) => {
		const prepared: string[] = [];
		const factory: SandboxCompositionFactory = (input) => {
			const base = composition(input);
			return {
				...base,
				scenarios: [
					...base.scenarios,
					{
						name: "relay",
						description: "Admit through the question scenario's launcher.",
						launcherId: "sandbox.question",
						async prepareLaunch(requestId, body) {
							if (body.accept !== true) throw new SandboxControlError(422, "Not accepted");
							prepared.push(requestId);
							return {};
						},
					},
				],
			};
		};
		const sandbox = await startSandboxHarness(factory);
		onTestFinished(() => sandbox.stop());
		const legacy = sandbox.context.deps.launchRuns.create({
			launcherId: "sandbox.relay",
			idempotencyKey: "legacy-request",
			origin: "ui",
			steps: [],
		});
		const replay = await sandbox.admitScenario("relay", { requestId: "legacy-request" });
		expect(replay).toMatchObject({ statusCode: 202, body: { launchRunId: legacy.id } });
		expect(
			(await sandbox.admitScenario("question", { requestId: "legacy-request" })).statusCode,
		).toBe(409);
		const rejected = await sandbox.admitScenario("relay", { requestId: "relay-request" });
		expect(rejected).toEqual({ statusCode: 422, body: { error: "Not accepted" } });
		const invalid = await sandbox.context.app.inject({
			method: "POST",
			url: "/__local/scenarios",
			payload: { name: "relay", requestId: "relay-request", input: ["accept"] },
		});
		expect(invalid.statusCode).toBe(400);
		const request = { requestId: "relay-request", input: { accept: true } };
		const first = await sandbox.admitScenario("relay", request);
		const second = await sandbox.admitScenario("relay", request);
		expect(first.statusCode).toBe(202);
		expect(second.body.launchRunId).toBe(first.body.launchRunId);
		expect(prepared).toEqual(["relay-request", "relay-request"]);
		const processes = await waitForValue(
			() => sandbox.context.deps.processes.listAll(),
			(items) => items.length === 1,
			12000,
		);
		expect(processes?.[0]?.externalId).toMatch(/^sandbox:question:/);
	},
	30000,
);

test("controls use configured URLs, reject cross-origin writes and deduplicate launches", async ({
	f,
}) => {
	const state = (await f.context.app.inject("/__local/state")).json();
	expect(state.uiUrl).toBe("http://127.0.0.1:19173");
	expect(state.scenariosAvailable).toContain("ticket");
	const payload = { name: "ticket", requestId: "repeat-launch-request" };
	const denied = await f.context.app.inject({
		method: "POST",
		url: "/__local/scenarios",
		headers: { origin: "https://example.test" },
		payload,
	});
	expect(denied.statusCode).toBe(403);
	const request = { method: "POST" as const, url: "/__local/scenarios", payload };
	const first = await f.context.app.inject(request);
	const second = await f.context.app.inject(request);
	expect(first.statusCode).toBe(202);
	expect(second.json().launchRunId).toBe(first.json().launchRunId);
	await waitForValue(
		() => f.context.deps.processes.listAll(),
		(p) => p.length === 1,
		12000,
	);
}, 30000);
