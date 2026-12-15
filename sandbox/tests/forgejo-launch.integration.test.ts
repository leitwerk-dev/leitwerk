import { SYSTEM_ACTOR } from "@leitwerk-dev/domain";
import { waitForValue } from "@leitwerk-dev/test-support/integration";
import { expect, test } from "vitest";
import { createProviderComposition } from "../provider-composition.js";
import { type Fixture, fixture } from "../testing/fixture.js";
import { publish } from "../testing/forgejo-fixture.js";

const launcher = "forgejo_repo_change_process.ui_launcher";
const launcherInput = {
	forgejoProfile: "local",
	repository: "examples/garden",
	prompt: "Document the weekly garden review in notes.txt.",
};

async function launch(f: Fixture, named: boolean, prompt = launcherInput.prompt) {
	const requestId = named ? "named-scenario" : "direct-ui";
	const admit = async () => {
		if (named) return f.admitScenario("forgejo-change", { requestId });
		const response = await f.context.app.inject({
			method: "POST",
			url: `/api/launchers/${launcher}/launch-runs`,
			headers: { "idempotency-key": requestId },
			payload: { launcherInput: { ...launcherInput, prompt }, schedule: { mode: "now" } },
		});
		return { statusCode: response.statusCode, body: response.json() };
	};
	const response = await admit();
	expect(response.statusCode, JSON.stringify(response.body)).toBe(202);
	const id = response.body.launchRunId;
	const run = await waitForValue(
		() => f.context.deps.launchRuns.getById(id),
		(run) => run?.status === "failed" || run?.status === "completed",
		12000,
	);
	expect((await admit()).body.launchRunId).toBe(id);
	expect(run?.launcherId).toBe(launcher);
	expect(run?.steps).toContainEqual(
		expect.objectContaining({ id: "check:repository_visibility", status: "completed" }),
	);
	return run;
}

test("the scripted Forgejo plan and branch both record a custom request as a note", async ({
	onTestFinished,
}) => {
	const f = await fixture(onTestFinished, createProviderComposition());
	const prompt = "Check the greenhouse before noon.\n# Water the beans and herbs.";
	const run = await launch(f, false, prompt);
	if (!run?.instanceId) throw new Error("Missing launched process");
	const id = run.instanceId;
	await f.wait(id, "plan_decision");
	const plan = f.context.deps.turnRecords.listByInstance(id)[0].turnResultMarkdown;
	expect(plan).toContain("Check the greenhouse before noon.");
	expect(plan).toContain("    # Water the beans and herbs.");
	expect(plan).not.toContain("weekly");
	const message = "Also check the rain barrel.";
	await f.action(id, "request_revision", { message });
	await f.waitForProcess(
		id,
		(p) => p.planRevision === 2 && p.lifecycleStatus === "waiting",
		"revised plan",
	);
	const next = f.context.deps.turnRecords
		.listByInstance(id)
		.filter((t) => t.turnId === "generate_plan")
		.at(-1);
	expect(next?.turnResultMarkdown).toContain(message);
	expect(next?.turnResultMarkdown).toContain("Water the beans and herbs.");
	const pull = await publish(f, id);
	const implementation = f.context.deps.turnRecords
		.listByInstance(id)
		.find((turn) => turn.turnId === "implement");
	expect(implementation?.turnResultMarkdown).toContain("Check the greenhouse before noon.");
	const project = f.context.deps.projects.listByInstance(id)[0];
	if (!project.workBranch) throw new Error("Missing work branch");
	expect(pull.head.ref).toBe(project.workBranch);
	expect(
		f.notebook.git(project.repoLocator, ["show", `${project.workBranch}:notes.txt`]),
	).toContain(`${prompt}\nFollow-up from the reviewer: ${message}`);
}, 60000);

test("named and UI Forgejo launches both stop before creating a process when writes are denied", async ({
	onTestFinished,
}) => {
	const f = await fixture(
		onTestFinished,
		createProviderComposition(undefined, () => ({
			profiles: () => ["local"],
			async preflight() {
				return { ok: false, access: "write", detail: "Local write denied" };
			},
		})),
	);
	for (const named of [false, true]) {
		const run = await launch(f, named);
		expect(run).toMatchObject({ status: "failed", instanceId: null });
		expect(run?.steps).toContainEqual(
			expect.objectContaining({ id: "check:ssh_write", status: "failed" }),
		);
	}
	expect(f.context.deps.processes.listAll()).toEqual([]);
}, 45000);

test("named and UI Forgejo launches carry the same repository identity and honor request replay", async ({
	onTestFinished,
}) => {
	const f = await fixture(onTestFinished, createProviderComposition());
	const settings = f.context.deps.scopedSettingsService;
	if (!settings) throw new Error("Missing scoped settings");
	await settings.refresh();
	const repositories = settings.listScopes().subjects.filter((s) => s.scopeType === "repository");
	expect(repositories.map((s) => s.label).sort()).toEqual(["examples/garden", "examples/workshop"]);
	const garden = repositories.find((s) => s.label === "examples/garden");
	if (!garden) throw new Error("Seeded repository is missing");
	settings.write({
		subjectId: garden.id,
		key: "coding.planning_model",
		value: "sandbox-alternate",
		reset: false,
		expectedRevision: 0,
		actor: SYSTEM_ACTOR,
	});
	const projects = [];
	for (const named of [true, false]) {
		const run = await launch(f, named);
		expect(run?.steps).toContainEqual(
			expect.objectContaining({ id: "check:ssh_write", status: "completed" }),
		);
		if (!run?.instanceId) throw new Error("Missing launched process");
		await f.wait(run.instanceId, "plan_decision");
		projects.push(f.context.deps.projects.listByInstance(run.instanceId)[0]);
		expect(f.context.deps.turnRecords.listByInstance(run.instanceId)[0]?.modelProfileId).toBe(
			"sandbox-alternate",
		);
	}
	expect(f.context.deps.processes.listAll()).toHaveLength(2);
	expect(projects[0].metadata?.settingsRepository).toMatchObject({
		repositoryId: 1,
		aliases: expect.arrayContaining([projects[0].repoLocator]),
	});
	expect(projects[0].metadata?.settingsRepository).toEqual(
		projects[1].metadata?.settingsRepository,
	);
	expect(
		(await f.admitScenario("forgejo-ci-restart", { requestId: "named-scenario" })).statusCode,
	).toBe(409);
	expect((await f.admitScenario("forgejo-ci-restart", { requestId: "direct-ui" })).statusCode).toBe(
		409,
	);
}, 60000);
