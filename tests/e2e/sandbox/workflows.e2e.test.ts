import { expect } from "vitest";
import { test } from "../../../sandbox/testing/fixture.js";

test("three human revisions lead to a question and the approved choice reaches the published branch", async ({
	f,
}) => {
	const id = await f.launch("turn-rail");
	await f.wait(id, "plan_decision");
	const detail = (await f.context.app.inject(`/api/processes/${id}`)).json();
	expect(detail.actions.map((action: { id: string }) => action.id)).toEqual(
		expect.arrayContaining(["approve_plan", "request_revision"]),
	);
	for (let revision = 1; revision <= 3; revision++) {
		await f.action(id, "request_revision", {
			message: "Include the tools used for the weekly review.",
		});
		if (revision < 3)
			await f.waitForProcess(
				id,
				(p) => p.planRevision === revision + 1 && p.lifecycleStatus === "waiting",
				"revised plan",
			);
	}
	const question = await f.question(id);
	expect(question.questions[0].options[1].label).toContain("Workshop");
	await f.answer(question, 1);
	expect((await f.wait(id, "plan_decision")).planRevision).toBe(4);
	const plans = f.context.deps.turnRecords
		.listByInstance(id)
		.filter((t) => t.turnId === "generate_plan");
	expect(plans.at(-1)?.turnResultMarkdown).toMatch(/workshop/i);
	expect(plans.at(-1)?.turnResultMarkdown).toContain(
		"Include the tools used for the weekly review.",
	);
	await f.restart();
	await f.action(id, "approve_plan");
	await f.wait(id, null, "completed");
	const branch = f.context.deps.projects.listByInstance(id)[0].workBranch;
	expect(f.notebook.git(f.notebook.repository, ["show", `${branch}:notes.txt`])).toMatch(
		/workshop/i,
	);
	expect(
		f.notebook.git(f.notebook.repository, ["log", "-1", "--format=%s", String(branch)]),
	).toMatch(/workshop/i);
}, 60000);

test("public-only composition commits and publishes a real notebook change after restart", async ({
	f,
}) => {
	const mainSha = f.notebook.git(f.notebook.repository, ["rev-parse", "main"]);
	const id = await f.launch("repository-change");
	await f.wait(id, "plan_decision");
	const progress = f.notebook.state.scenarios[id];
	const records = f.context.deps.turnRecords.listByInstance(id);
	await f.restart();
	expect(f.notebook.state.scenarios[id]).toEqual(progress);
	expect(f.context.deps.turnRecords.listByInstance(id)).toEqual(records);
	await f.action(id, "approve_plan");
	await f.wait(id, null, "completed");
	const results = f.context.deps.turnRecords.listByInstance(id);
	const result = (turn: string) =>
		results.find((record) => record.turnId === turn)?.turnResultMarkdown;
	expect(result("simplify_implementation")).toContain("notes.txt");
	expect(result("apply_simplification")).toMatch(/whitespace|diff --check/i);
	expect(JSON.parse(result("generate_commit_message") ?? "{}").repo).toContain("garden review");
	const project = f.context.deps.projects.listByInstance(id)[0];
	if (!project?.workBranch) throw new Error("Missing sandbox work branch");
	expect(f.notebook.git(f.notebook.repository, ["rev-parse", "main"])).toBe(mainSha);
	expect(
		f.notebook.git(f.notebook.repository, ["show", `${project.workBranch}:notes.txt`]),
	).toContain("Weekly review");
	expect(
		f.notebook.git(f.notebook.repository, ["log", "-1", "--format=%B", project.workBranch]),
	).toContain("document weekly garden review");
}, 60000);
