import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GitHubClientLike, GitHubPullRequest, GitHubReviewInput } from "@leitwerk-dev/github";
import { LocalGitHubAdapter } from "@leitwerk-dev/github/testing";
import {
	IntegrationHttpError,
	type IntegrationToolExecutionContext,
} from "@leitwerk-dev/process-sdk";
import { createToolCollector } from "@leitwerk-dev/test-support";
import { expect, it } from "vitest";
import { diffAnchors } from "./diff.js";
import { process } from "./process.js";
import { anchorKey, type Finding, type OpenFinding } from "./report.js";
import { captureRevision, needsReview, type Revision } from "./revision.js";
import { PROCESS_ID, source } from "./scope.js";
import { INSPECT, PUBLISH, registerReviewerTools } from "./server-tools.js";
import { initialState, type Params, type State } from "./state.js";

const emptyReport = () => ({
	complete: true,
	findings: [],
	testGaps: [],
	priorFindingResolutions: [],
});

it("registers a read-only model review and requires explicit opt-in", () => {
	const review = process.turns.get("review")?.definition;
	expect(review).toMatchObject({ kind: "llm", availableTools: ["read", "grep", "find", "ls"] });
	expect(source.parseConfig({ enabled: false }).enabled).toBe(false);
	expect(() =>
		source.parseConfig({ enabled: true, profile: "review", ssh_credential_ref: "reader" }),
	).toThrow("repositories or tags");
});

it("marks real hunk lines on both sides, even when a change resembles a file header", () => {
	const diff =
		"diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -4,2 +4,2 @@\n--- a/fake\n+++ b/fake\n unchanged\n";
	expect(diffAnchors(diff)).toEqual(
		new Set([
			anchorKey({ path: "f", line: 4, side: "LEFT" }),
			anchorKey({ path: "f", line: 4, side: "RIGHT" }),
			anchorKey({ path: "f", line: 5, side: "RIGHT" }),
		]),
	);
});

it("recognizes pure rebases and base merges, while retaining added work and same-base edits", async () => {
	const original: Revision = {
		headSha: "original",
		baseSha: "base",
		mergeBaseSha: "base",
		commits: [{ sha: "original", parents: ["base"], identity: "work" }],
	};
	const rebased: Revision = {
		headSha: "rebased",
		baseSha: "new-base",
		mergeBaseSha: "new-base",
		commits: [{ sha: "rebased", parents: ["new-base"], identity: "work" }],
	};
	const merged: Revision = {
		...rebased,
		headSha: "merge",
		commits: [
			...original.commits,
			{ sha: "merge", parents: ["original", "new-base"], identity: "merge" },
		],
	};
	const ancestor = async (sha: string) => sha === "new-base";
	expect(await needsReview(original, rebased, ancestor)).toBe(false);
	expect(await needsReview(original, merged, ancestor)).toBe(false);
	expect(await needsReview(original, merged, async () => false)).toBe(true);
	expect(await needsReview(original, { ...rebased, mergeBaseSha: "base" }, ancestor)).toBe(true);
	expect(
		await needsReview(
			merged,
			{
				...merged,
				headSha: "added",
				commits: [...merged.commits, { sha: "added", identity: "addition", parents: ["merge"] }],
			},
			ancestor,
		),
	).toBe(true);
});

function reviewTools(client: () => GitHubClientLike, params: Params) {
	const { api, tools } = createToolCollector();
	registerReviewerTools(api, { client });
	return {
		tools,
		run(name: string, state: State, anchors: string[] = [], complete = true, id = "p") {
			const tool = tools.get(name);
			if (!tool) throw new Error(`Missing tool ${name}`);
			return tool.execute(
				{
					process: {
						id,
						processId: PROCESS_ID,
						paramsJson: JSON.stringify(params),
						stateJson: JSON.stringify(state),
					},
					project: { key: "repo" },
					turn: { turnId: name === INSPECT ? "announce" : "publish" },
					signal: AbortSignal.timeout(10_000),
				} as unknown as IntegrationToolExecutionContext,
				{ projectKey: "repo", anchors, complete },
			);
		},
	};
}

it("recovers immutable reviews and thread replies after a lost response", async () => {
	const root = mkdtempSync(join(tmpdir(), "reviewer-test-"));
	try {
		const baseUrl = "https://github.test";
		const options = {
			root,
			baseUrl,
			botLogin: "reviewer",
			reviewerOnly: true,
			seeds: [{ owner: "acme", name: "repo" }],
		};
		let adapter = new LocalGitHubAdapter(options);
		const { repository, pulls } = adapter.repo("acme", "repo");
		const git = (args: string[]) => adapter.git.run(repository.ssh_url, args);
		const commit = (parent: string, message: string) => {
			const tree = git(["rev-parse", `${parent}^{tree}`]);
			const sha = git(["commit-tree", tree, "-p", parent, "-m", message]);
			git(["update-ref", "refs/heads/feature", sha]);
		};
		commit("main", "Feature");
		const pr = await adapter.client().createPullRequest("acme", "repo", {
			title: "Feature",
			body: "",
			head: "feature",
			base: "main",
		});
		pulls[0].user = { login: "acme" };
		const config = source.parseConfig({
			enabled: true,
			profile: "review",
			ssh_credential_ref: "reader",
			repositories: ["acme/repo"],
		}).config;
		const snapshot = async () => {
			const client = adapter.client();
			const latest = await client.getPullRequest("acme", "repo", pr.number);
			const captured = await captureRevision(client, repository, latest);
			if (!captured) throw new Error("Missing test revision");
			return captured;
		};
		const params: Params = {
			config,
			apiBaseUrl: baseUrl,
			repositoryId: repository.id,
			prNumber: pr.number,
			tagAdmitted: false,
			initialRevision: await snapshot(),
		};
		const tools = reviewTools(() => adapter.client(), params);
		expect(tools.tools.get(PUBLISH)?.modelVisible).toBe(false);
		const run = (state: State, anchors?: string[], id?: string) =>
			tools.run(PUBLISH, state, anchors, true, id) as Promise<{ open: OpenFinding[] }>;
		const finding: Finding = {
			id: "one",
			severity: "MAJOR",
			category: "Correctness",
			path: "README.md",
			side: "RIGHT",
			line: 1,
			title: "Wrong result",
			detail: "Input is skipped",
			suggestion: "Process all inputs",
		};
		const first: State = {
			...initialState(params),
			report: { ...emptyReport(), findings: [finding] },
		};
		adapter.addFeedback(adapter.repo("acme", "repo"), pr.number, {
			kind: "review",
			author: "impostor",
			body: `<!-- leitwerk-review:p:1:${first.revision.headSha}:review -->`,
			reviewState: "APPROVED",
		});
		adapter.failNextResponse("review");
		const { open } = await run(first, ["one"]);

		adapter = new LocalGitHubAdapter(options);
		expect((await run(first, ["one"])).open).toEqual(open);
		// A reopened or re-tagged PR can have the identical head and cycle number.
		// The collector binds both invocations to the same global receipt log.
		const clean = { ...first, report: emptyReport() };
		adapter.failNextResponse("review");
		await run(clean, [], "new-admission");
		await run(clean, [], "new-admission");
		const next = async (cycle: number, resolved: boolean) => {
			commit("feature", `Revision ${cycle}`);
			return {
				cycle,
				revision: await snapshot(),
				open,
				report: {
					...emptyReport(),
					priorFindingResolutions: [
						{
							findingId: "one",
							resolved,
							explanation: resolved ? "Now handles all inputs." : "Still skips one input.",
						},
					],
				},
			};
		};
		const second = await next(2, false);
		adapter.failNextResponse("review-reply");
		expect((await run(second)).open).toEqual(open);
		const third = await next(3, true);
		adapter.failNextResponse("review-reply");
		expect((await run(third)).open).toEqual([]);
		const reviews = await adapter.client().listPullRequestReviews("acme", "repo", pr.number);
		expect(reviews.map((r) => r.state)).toEqual([
			"APPROVED",
			"CHANGES_REQUESTED",
			"APPROVED",
			"CHANGES_REQUESTED",
			"APPROVED",
		]);
		expect(reviews[1].user?.login).toBe("reviewer");
		expect(reviews[2].body).toContain("<!-- leitwerk-review:new-admission:");
		expect(reviews[4].body).toMatch(/^LGTM\n/);
		const comments = await adapter.client().listReviewComments("acme", "repo", pr.number);
		expect(comments).toHaveLength(3);
		expect(comments[1]).toMatchObject({
			in_reply_to_id: comments[0].id,
			body: expect.stringContaining("Still open"),
		});
		expect(comments[2]).toMatchObject({
			in_reply_to_id: comments[0].id,
			body: expect.stringContaining("Resolved"),
		});
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

function toolFixture() {
	const sha = (digit: number) => String(digit).repeat(40);
	const profile = { apiBaseUrl: "https://github.test", botLogin: "reviewer", reviewerOnly: true };
	const pr: GitHubPullRequest = {
		number: 42,
		state: "open",
		draft: false,
		merged: false,
		merge_commit_sha: null,
		title: "Change",
		body: "Context",
		html_url: "https://github.test/team/repo/pull/42",
		commits: 1,
		user: { login: "team" },
		head: { ref: "feature", sha: sha(2) },
		base: { ref: "main", sha: sha(1) },
	};
	const config = source.parseConfig({
		enabled: true,
		profile: "review",
		ssh_credential_ref: "reader",
		repositories: ["team/repo"],
		review_external_contributors: true,
	}).config;
	const state: State = {
		cycle: 1,
		revision: {
			headSha: sha(2),
			baseSha: sha(1),
			mergeBaseSha: sha(1),
			commits: [
				{ sha: sha(2), parents: [sha(1)], identity: JSON.stringify([null, null, "Change"]) },
			],
		},
		open: [],
		report: emptyReport(),
	};
	const params: Params = {
		config,
		repositoryId: 7,
		prNumber: pr.number,
		tagAdmitted: false,
		initialRevision: state.revision,
		apiBaseUrl: profile.apiBaseUrl,
	};
	const requests: GitHubReviewInput[] = [];
	const client = {
		profile,
		getRepositoryById: async () => ({ owner: { login: "team" }, name: "repo", archived: false }),
		getPullRequest: async () => pr,
		listPullRequestReviews: async () => [],
		listReviewComments: async () => [],
		pullRequestMergeBase: async () => pr.base.sha,
		listPullRequestCommits: async () => [
			{
				sha: pr.head.sha,
				parents: [{ sha: pr.base.sha }],
				commit: { author: null, message: "Change" },
			},
		],
		createPullRequestReview: async (
			_owner: string,
			_repo: string,
			_number: number,
			input: GitHubReviewInput,
		) => {
			requests.push(input);
			return { id: 1, state: "COMMENTED", user: { login: profile.botLogin }, body: input.body };
		},
	} as unknown as GitHubClientLike;
	const tools = reviewTools(() => client, params);
	const run = (name: string, anchors?: string[], complete?: boolean) =>
		tools.run(name, state, anchors, complete);
	return { pr, run, sha, requests, client, state };
}

it("checks eligibility in announce and skips publishing a force-rebased, no longer addressable commit", async () => {
	const f = toolFixture();
	await expect(f.run(INSPECT)).resolves.toMatchObject({
		outcome: "eligible",
		title: "Change",
		body: "Context",
	});
	f.pr.draft = true;
	await expect(f.run(INSPECT)).resolves.toEqual({ outcome: "paused" });
	f.pr.draft = false;
	f.pr.base.sha = f.sha(3);
	f.pr.head.sha = f.sha(4);
	await expect(f.run(PUBLISH)).resolves.toEqual({ outcome: "superseded" });
	expect(f.requests).toEqual([]);
});

it("demotes rejected inline anchors into the body and falls back to COMMENT when a verdict is rejected", async () => {
	const f = toolFixture();
	f.state.report?.findings.push({
		id: "finding",
		severity: "MAJOR",
		category: "Correctness",
		path: "file",
		side: "RIGHT",
		line: 1,
		title: "Result missing",
		detail: "The function omits the result.",
		suggestion: "Return the result.",
	});
	const create = f.client.createPullRequestReview;
	const attempts: GitHubReviewInput[] = [];
	f.client.createPullRequestReview = async (owner, repo, number, input) => {
		attempts.push(input);
		if (input.comments?.length || input.event !== "COMMENT")
			throw new IntegrationHttpError(422, "Review validation failed");
		return create(owner, repo, number, input);
	};
	await expect(f.run(PUBLISH, ["finding"])).resolves.toMatchObject({ outcome: "published" });
	expect(attempts.map(({ event, comments }) => [event, comments?.length ?? 0])).toEqual([
		["REQUEST_CHANGES", 1],
		["REQUEST_CHANGES", 0],
		["COMMENT", 0],
	]);
	expect(f.requests).toEqual([
		expect.objectContaining({
			commit_id: f.pr.head.sha,
			event: "COMMENT",
			body: expect.stringContaining("The function omits the result."),
		}),
	]);
});

it.each(["self", "incomplete"])("does not approve a %s review", async (condition) => {
	const f = toolFixture();
	if (condition === "self") f.pr.user = { login: "reviewer" };
	await expect(f.run(PUBLISH, [], condition !== "incomplete")).resolves.toMatchObject({
		outcome: "published",
	});
	expect(f.requests).toEqual([expect.objectContaining({ event: "COMMENT" })]);
});
