import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createProjectFixture } from "@leitwerk-dev/test-support/fixtures";
import { createExtensionTestHarness } from "@leitwerk-dev/test-support/process";
import { expect, it, onTestFinished } from "vitest";
import { LocalGitHubAdapter } from "./testing.js";
import { registerGitHubTools } from "./tools.js";

it.each([
	"current",
	"legacy",
])("reconciles a lost PR response and reopens %s provider state", async (format) => {
	const root = mkdtempSync(path.join(tmpdir(), "github-tools-"));
	onTestFinished(() => rmSync(root, { recursive: true, force: true }));
	let adapter = new LocalGitHubAdapter({
		root,
		baseUrl: "http://127.0.0.1:18082",
		seeds: [{ owner: "team", name: "one" }],
	});
	const repo = adapter.repo("team", "one");
	adapter.git.run(repo.repository.ssh_url, ["branch", "feature", "main"]);
	const test = await createExtensionTestHarness({
		extensions: [
			{
				manifest: { id: "github-tools-test", version: "1" },
				setupServer(api) {
					registerGitHubTools(api, { client: () => adapter.client() });
				},
			},
		],
	});
	onTestFinished(() => test.close());
	const fixture = {
		id: "p",
		params: {},
		invocationId: "retained-pr-key",
		projects: [
			createProjectFixture({
				process: { id: "p" },
				key: "one",
				workBranch: "feature",
				baseBranch: "main",
				metadata: { github: { owner: "team", repo: "one", profile: "first" } },
			}),
		],
	};
	const args = {
		projectKey: "one",
		title: "A change",
		body: "Review",
		head: "feature",
		base: "main",
	};
	adapter.state.failAfterPullRequestWrite = true;
	await expect(test.callTool("github_ensure_pull_request", args, fixture)).resolves.toMatchObject({
		number: expect.any(Number),
	});
	expect(test.writeReceipts()).toMatchObject([
		{
			dedupKey: "retained-pr-key",
			writeType: "github.ensure_pr",
			metadata: { number: repo.pulls[0].number },
		},
	]);
	await test.callTool("github_ensure_pull_request", args, fixture);
	expect(repo.pulls).toHaveLength(1);
	const number = repo.pulls[0].number;
	if (format === "legacy") {
		delete repo.pulls[0].head.repo;
		delete repo.pulls[0].base.repo;
		adapter.save();
	}
	adapter = new LocalGitHubAdapter({ root, baseUrl: "http://127.0.0.1:18082" });
	await expect(test.callTool("github_ensure_pull_request", args, fixture)).resolves.toMatchObject({
		number,
		head: { repo: { id: repo.repository.id, full_name: "team/one" } },
		base: { repo: { id: repo.repository.id, full_name: "team/one" } },
	});
	expect(adapter.repo("team", "one").pulls).toHaveLength(1);
}, 30_000);

it("excludes the integration account even when it opened the source issue", async ({
	onTestFinished,
}) => {
	const root = mkdtempSync(path.join(tmpdir(), "github-code-feedback-"));
	onTestFinished(() => rmSync(root, { recursive: true, force: true }));
	const adapter = new LocalGitHubAdapter({
		root,
		baseUrl: "http://127.0.0.1:18082",
		seeds: [{ owner: "team", name: "one" }],
	});
	const repo = adapter.repo("team", "one");
	const client = adapter.client();
	const login = client.profile.botLogin;
	const issue = adapter.createIssue(repo, { title: "Change the README", author: login });
	const branch = `leitwerk/issue-${issue.number}`;
	adapter.git.run(repo.repository.ssh_url, ["branch", branch, "main"]);
	const pr = await client.createPullRequest("team", "one", {
		title: "Change the README",
		body: "",
		head: branch,
		base: "main",
	});
	const comment = adapter.addFeedback(repo, pr.number, {
		kind: "inline",
		body: "Add a test example.",
		author: "reviewer",
	});
	adapter.addFeedback(repo, pr.number, {
		kind: "conversation",
		body: "Unmarked comment from the integration account.",
		author: login,
	});
	adapter.addFeedback(repo, pr.number, {
		kind: "inline",
		body: "Acknowledged.\n\n<!-- leitwerk-write:receipt -->",
		author: "older-integration-account",
	});
	const test = await createExtensionTestHarness({
		extensions: [
			{
				manifest: { id: "github-feedback-test", version: "1" },
				setupServer(api) {
					registerGitHubTools(api, { client: () => client });
				},
			},
		],
	});
	onTestFinished(() => test.close());
	const project = createProjectFixture({
		process: { id: "p" },
		key: "repo",
		workBranch: branch,
		baseBranch: "main",
		metadata: { github: { owner: "team", repo: "one", profile: "test" } },
	});
	const args = { projectKey: "repo", pullRequestNumber: pr.number };
	const read = (project: ReturnType<typeof createProjectFixture>) =>
		test.callTool("github_list_pull_request_feedback", args, {
			id: "p",
			params: {},
			projects: [project],
		});
	await expect(read({ ...project, externalId: String(issue.number) })).resolves.toEqual([
		expect.objectContaining({ id: comment.id, body: "Add a test example." }),
	]);
	await expect(read({ ...project, externalId: null })).resolves.toEqual([
		expect.objectContaining({ id: comment.id }),
	]);
}, 30_000);
