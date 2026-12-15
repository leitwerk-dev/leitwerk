import { SYSTEM_ACTOR } from "@leitwerk-dev/domain";
import { waitForValue } from "@leitwerk-dev/test-support/integration";
import { expect, test } from "vitest";
import composition from "../../../sandbox/jira-gitlab-composition.js";
import { fixture } from "../../../sandbox/testing/fixture.js";

test("Jira scene discovery deduplicates launches and publishes both mapped repositories", async ({
	onTestFinished,
}) => {
	const f = await fixture(onTestFinished, composition);
	const payload = { scene: "delivery", requestId: "review-delivery-example" };
	await f.post("/__local/jira/issues", payload);
	const process = await waitForValue(() => f.context.deps.processes.listAll()[0], Boolean, 12000);
	if (!process) throw new Error("Missing Jira scene");
	await f.wait(process.id, "plan_decision");
	expect(process.externalUrl).toBe(`${f.url}/jira/browse/ATLAS-1`);
	const settings = f.context.deps.scopedSettingsService;
	const subject = settings
		?.listScopes()
		.subjects.find((s) => s.scopeType === "jira.component" && s.label.includes("Delivery API"));
	if (!settings || !subject) throw new Error("Missing component settings");
	const key = "jira-gitlab-change.repositories";
	const mapping = (await settings.preview(subject.id)).fields.find(
		(field) => field.key === key,
	)?.override;
	if (!mapping || !Array.isArray(mapping.value)) throw new Error("Missing repository mapping");
	const value = [JSON.stringify({ ...JSON.parse(mapping.value[0]), projectId: 3 })];
	settings.write({
		subjectId: subject.id,
		key,
		value,
		expectedRevision: mapping.revision,
		reset: false,
		actor: SYSTEM_ACTOR,
	});
	await f.restartOnNewPort();
	await f.wait(process.id, "plan_decision");
	const retained = await f.context.deps.scopedSettingsService?.preview(subject.id);
	expect(retained?.fields.find((field) => field.key === key)?.effective?.value).toEqual(value);
	const source = (await f.context.app.inject(`/api/processes/${process.id}`)).json().process
		.externalUrl;
	expect(source).toBe(`${f.url}/jira/browse/ATLAS-1`);
	const snapshot = (await f.context.app.inject(`/api/processes/${process.id}/ui-snapshot`)).json();
	expect(snapshot.process.externalUrl).toBe(source);
	expect((await fetch(source)).status).toBe(200);
	await f.post("/__local/jira/issues", payload);
	expect(f.context.deps.processes.listAll()).toHaveLength(1);
	expect(f.context.deps.projects.listByInstance(process.id)).toHaveLength(2);
	await f.action(process.id, "approve_plan");
	await f.wait(process.id, "deliver_change", "waiting");
	const state = await waitForValue(
		async () => (await f.context.app.inject("/__local/state")).json(),
		(state) =>
			state.gitlab.mrs.length === 2 &&
			state.jira.remoteLinks["501"]?.length === 3 &&
			state.jira.issues[0].fields.status.name === "In Review",
		12000,
	);
	expect(state.gitlab.mrs).toHaveLength(2);
	expect(
		f.context.deps.projects
			.listByInstance(process.id)
			.map((project) => project.externalUrl)
			.sort(),
	).toEqual(state.gitlab.mrs.map((mr: { web_url: string }) => mr.web_url).sort());
	expect(state.jira.comments["501"] ?? []).toEqual([]);
	expect(
		state.jira.remoteLinks["501"].map((link: { object: { url: string } }) => link.object.url),
	).toEqual([
		`${f.context.config.server.base_url}/processes/${process.id}`,
		...state.gitlab.mrs.map((mr: { web_url: string }) => mr.web_url),
	]);
	const link = state.jira.remoteLinks["501"][0].object.url;
	const redirect = await fetch(link, { redirect: "manual" });
	expect(redirect.status).toBe(302);
	expect(redirect.headers.get("location")).toBe(`${f.input.urls.ui}/processes/${process.id}`);
	for (const mr of state.gitlab.mrs) {
		expect(new URL(mr.web_url).origin).toBe(f.url);
		const response = await fetch(mr.web_url);
		expect(response.status).toBe(200);
		const diff = await response.text();
		expect(diff).toContain("+Show the expected delivery date range.");
		expect(diff).not.toContain("+Display the expected delivery date range.");
	}
}, 60000);

test("the production GitLab launcher bypasses both optional turns in the sandbox", async ({
	onTestFinished,
}) => {
	const f = await fixture(onTestFinished, composition);
	const id = await f.launch(
		"gitlab_repo_change_process.ui_launcher",
		{
			gitlabProfile: "sandbox",
			gitSshProfile: "sandbox",
			repository: "1",
			prompt: "Clarify the delivery-window contract",
			skipPlanDecision: true,
			skipSimplification: true,
		},
		true,
	);
	await f.wait(id, "deliver_change", "waiting");
	const state = await waitForValue(
		async () => (await f.context.app.inject("/__local/state")).json(),
		(state) => state.gitlab.mrs.length === 1,
		12000,
	);
	expect(state.gitlab.mrs).toHaveLength(1);
	const url = state.gitlab.mrs[0].web_url;
	expect(new URL(url).origin).toBe(f.url);
	const response = await fetch(url);
	expect(response.status).toBe(200);
	const diff = await response.text();
	expect(diff).toContain("+Display the expected delivery date range.");
	expect(diff).toContain("+Show the date range for expected delivery.");
}, 60000);

test("custom GitLab requests and revision notes stay together through approval and delivery", async ({
	onTestFinished,
}) => {
	const f = await fixture(onTestFinished, composition);
	const prompt = "Add a maintenance checklist for the warehouse scanners.";
	const message = "Include a step to check the charger.";
	const id = await f.launch(
		"gitlab_repo_change_process.ui_launcher",
		{
			gitlabProfile: "sandbox",
			gitSshProfile: "sandbox",
			repository: "1",
			prompt,
		},
		true,
	);
	await f.wait(id, "plan_decision");
	await f.action(id, "request_revision", { message });
	await f.waitForProcess(
		id,
		(p) => p.planRevision === 2 && p.lifecycleStatus === "waiting",
		"revised plan",
	);
	const plan = f.context.deps.turnRecords
		.listByInstance(id)
		.filter((t) => t.turnId === "generate_plan")
		.at(-1)?.turnResultMarkdown;
	expect(plan).toContain(prompt);
	expect(plan).toContain(message);
	expect(plan).not.toContain("delivery windows");
	await f.action(id, "approve_plan");
	await f.wait(id, "deliver_change", "waiting");
	const state = await waitForValue(
		async () => (await f.context.app.inject("/__local/state")).json(),
		(state) => state.gitlab.mrs.length === 1,
		12000,
	);
	const url = state.gitlab.mrs[0].web_url;
	expect(new URL(url).origin).toBe(f.url);
	const response = await fetch(url);
	expect(response.status).toBe(200);
	const diff = await response.text();
	expect(diff).toContain(`+${prompt}`);
	expect(diff).toContain(`+Follow-up from the reviewer: ${message}`);
	expect(diff).not.toContain("customer-copy.md");
}, 60000);
