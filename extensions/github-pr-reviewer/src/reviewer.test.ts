import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type GitHubPullRequest,
	type GitHubRepository,
	type GitHubReviewClient,
	type GitHubReviewComment,
	type GitHubReviewInput,
	GitHubThreadResolutionForbidden,
	type GitHubTreeEntry,
} from "@leitwerk-dev/github";
import { LocalGitHubAdapter } from "@leitwerk-dev/github/testing";
import {
	IntegrationHttpError,
	type IntegrationToolExecutionContext,
} from "@leitwerk-dev/process-sdk";
import { createToolCollector } from "@leitwerk-dev/test-support";
import { expect, it, onTestFinished } from "vitest";
import { diffAnchors, prepareReviewDiff, verifyCheckout } from "./diff.js";
import { process } from "./process.js";
import { anchorKey, type Finding, type OpenFinding, parseReport } from "./report.js";
import { type Revision, requiresReview } from "./revision.js";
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
	const file = (path: string, sha: string): GitHubTreeEntry => ({
		path,
		type: "blob",
		mode: "100644",
		sha,
	});
	const baseChange = file("README.md", "updated docs");
	const work = file("src/app.ts", "original work");
	const trees: Record<string, GitHubTreeEntry[] | null> = {
		base: [],
		"new-base": [baseChange],
		original: [work],
		rebased: [baseChange, work],
		merge: [baseChange, work],
	};
	let ancestor = true;
	const client = {
		getCommitTree: async (_owner: string, _name: string, commit: string) => trees[commit],
		isAncestor: async (_owner: string, _name: string, sha: string) =>
			ancestor && sha === "new-base",
	} as GitHubReviewClient;
	const repo = { name: "repo", owner: { login: "acme" } } as GitHubRepository;
	const review = (next: Revision) => requiresReview(client, repo, original, next);
	expect(await review(rebased)).toBe(false);
	expect(await review(merged)).toBe(false);
	ancestor = false;
	expect(await review(merged)).toBe(true);
	ancestor = true;
	trees.merge = [baseChange, work, file("src/added.ts", "added during merge")];
	expect(await review(merged)).toBe(true);
	trees.rebased = [baseChange, file("src/app.ts", "amended work with unchanged author metadata")];
	expect(await review(rebased)).toBe(true);
	trees.rebased = null;
	expect(await review(rebased)).toBe(true);
	expect(await review({ ...rebased, mergeBaseSha: "base" })).toBe(true);
	expect(await review({ ...original, baseSha: "advanced-base" })).toBe(false);
	trees["equal-base"] = [];
	expect(await review({ ...original, baseSha: "equal-base", mergeBaseSha: "equal-base" })).toBe(
		false,
	);
	expect(await review({ ...original, baseSha: "new-base", mergeBaseSha: "new-base" })).toBe(true);
	expect(
		await review({
			...merged,
			headSha: "added",
			commits: [...merged.commits, { sha: "added", identity: "addition", parents: ["merge"] }],
		}),
	).toBe(true);
});

const makeFinding = (id: string, severity: Finding["severity"] = "MAJOR"): Finding => ({
	id,
	category: "Correctness",
	severity,
	title: `Title ${id}`,
	detail: `Detail ${id}`,
	suggestion: `Fix ${id}`,
	path: "src/app.ts",
	line: 10,
	side: "RIGHT",
});

function reviewTools(client: () => GitHubReviewClient, params: Params) {
	const { api, tools } = createToolCollector();
	registerReviewerTools(api, { client });
	return {
		tools,
		run(
			name: string,
			state: State,
			anchors: string[] = [],
			complete = true,
			id = "p",
			signal = AbortSignal.timeout(10_000),
		) {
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
					signal,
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
		const { repository } = adapter.repo("acme", "repo");
		adapter.git.run(repository.ssh_url, ["branch", "feature", "main"]);
		const pr = await adapter.client().createPullRequest("acme", "repo", {
			title: "Feature",
			body: "",
			head: "feature",
			base: "main",
		});
		pr.user = { login: "acme" };
		pr.commits = 1;
		pr.head.sha = "1".repeat(40);
		const config = source.parseConfig({
			enabled: true,
			profile: "review",
			ssh_credential_ref: "reader",
			repositories: ["acme/repo"],
		}).config;
		const snapshot = () => ({
			headSha: pr.head.sha,
			baseSha: pr.base.sha,
			mergeBaseSha: pr.base.sha,
			commits: [{ sha: pr.head.sha, parents: [pr.base.sha], identity: pr.head.sha }],
		});
		const params: Params = {
			config,
			apiBaseUrl: baseUrl,
			repositoryId: repository.id,
			prNumber: pr.number,
			tagAdmitted: false,
			initialRevision: snapshot(),
		};
		const tools = reviewTools(() => {
			const client = adapter.reviewClient();
			// Simulate GitHub revision reads; reviews and replies still go through the durable adapter.
			client.getPullRequest = async () => pr;
			return client;
		}, params);
		expect(tools.tools.get(PUBLISH)?.modelVisible).toBe(false);
		const run = (state: State, anchors?: string[], id?: string) =>
			tools.run(PUBLISH, state, anchors, true, id) as Promise<{ open: OpenFinding[] }>;
		const finding = { ...makeFinding("one"), path: "README.md", line: 1 };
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
		const next = (cycle: number, resolved: boolean) => {
			pr.head.sha = String(cycle).repeat(40);
			return {
				cycle,
				revision: snapshot(),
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
		const second = next(2, false);
		adapter.failNextResponse("review-reply");
		expect((await run(second)).open).toEqual(open);
		const rootId = open[0]?.commentNodeId;
		if (!rootId) throw new Error("Missing inline review comment");
		const thread = () =>
			adapter.reviewClient().findOwnReviewThread("acme", "repo", pr.number, rootId);
		expect(await thread()).toMatchObject({ isResolved: false });
		const third = next(3, true);
		adapter.failNextResponse("review-resolve");
		expect((await run(third)).open).toEqual([]);
		adapter = new LocalGitHubAdapter(options);
		expect((await run(third)).open).toEqual([]);
		expect(await thread()).toMatchObject({ isResolved: true });
		const reviews = await adapter.reviewClient().listPullRequestReviews("acme", "repo", pr.number);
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
		const client = adapter.reviewClient();
		expect(
			await client.addIssueComment("acme", "repo", pr.number, "Reviewer conversation"),
		).toMatchObject({
			user: { login: "reviewer" },
		});
		const actionable = await client.listActionablePullRequestFeedback("acme", "repo", pr.number);
		expect(actionable.map(({ body }) => body)).not.toContain("Reviewer conversation");
		const comments = await client.listReviewComments("acme", "repo", pr.number);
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

function toolFixture(tagAdmitted = false) {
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
		labels: tagAdmitted ? [{ name: "review" }] : [],
		user: { login: "team" },
		head: { ref: "feature", sha: sha(2) },
		base: { ref: "main", sha: sha(1) },
	};
	const config = source.parseConfig({
		enabled: true,
		profile: "review",
		ssh_credential_ref: "reader",
		...(tagAdmitted ? { tags: ["review"] } : { repositories: ["team/repo"] }),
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
		tagAdmitted,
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
	} as unknown as GitHubReviewClient;
	const tools = reviewTools(() => client, params);
	const run = (name: string, anchors?: string[], complete?: boolean, signal?: AbortSignal) =>
		tools.run(name, state, anchors, complete, "p", signal);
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
	f.client.profile.reviewerOnly = false;
	await expect(f.run(PUBLISH)).rejects.toThrow("dedicated reviewer_only GitHub profile");
	expect(f.requests).toEqual([]);
});

it("supersedes publication when a retargeted PR adds files without changing its head", async () => {
	const f = toolFixture();
	f.pr.base = { ref: "older", sha: f.sha(3) };
	f.client.getCommitTree = async (_owner, _repo, sha) => {
		const shared: GitHubTreeEntry = {
			path: "shared.txt",
			mode: "100644",
			type: "blob",
			sha: f.sha(4),
		};
		return sha === f.sha(3) ? [] : [shared];
	};
	await expect(f.run(PUBLISH)).resolves.toEqual({ outcome: "superseded" });
	expect(f.requests).toEqual([]);
});

it("rechecks opt-in after looking for a review receipt", async () => {
	const f = toolFixture(true);
	f.client.listPullRequestReviews = async () => {
		f.pr.labels = [];
		return [];
	};
	await expect(f.run(PUBLISH)).resolves.toEqual({ outcome: "aborted" });
	expect(f.requests).toEqual([]);
});

it("retries publication with fresh coordinates after a repository moves during receipt lookup", async () => {
	const f = toolFixture();
	let coordinates = { owner: { login: "team" }, name: "repo" };
	const destination = { owner: { login: "new-team" }, name: "renamed-repo" };
	const getRepository = f.client.getRepositoryById;
	f.client.getRepositoryById = async (id, signal) => ({
		...(await getRepository(id, signal)),
		...coordinates,
	});
	f.client.getPullRequest = async (owner, repo) => {
		expect([owner, repo]).toEqual([coordinates.owner.login, coordinates.name]);
		return f.pr;
	};
	f.client.listPullRequestReviews = async () => {
		coordinates = destination;
		return [];
	};
	await expect(f.run(PUBLISH)).rejects.toThrow("repository moved during publication");
	expect(f.requests).toEqual([]);

	const create = f.client.createPullRequestReview;
	f.client.createPullRequestReview = async (owner, repo, number, input) => {
		expect([owner, repo]).toEqual([destination.owner.login, destination.name]);
		return create(owner, repo, number, input);
	};
	await expect(f.run(PUBLISH)).resolves.toMatchObject({ outcome: "published" });
	expect(f.requests).toHaveLength(1);
});

it("skips a new write when GitHub returns a PR from a different base repository", async () => {
	const f = toolFixture();
	f.client.listPullRequestReviews = async () => {
		const base = { ...f.pr.base, repo: { id: 8 } };
		f.pr.base = base;
		return [];
	};
	await expect(f.run(PUBLISH)).rejects.toThrow("PR repository changed during lookup");
	expect(f.requests).toEqual([]);
});

it.each([
	"opt-in",
	"head",
])("rechecks %s after comparing equivalent revisions before a write", async (changed) => {
	const f = toolFixture(true);
	f.pr.base.sha = f.sha(3);
	let comparisons = 0;
	f.client.getCommitTree = async (_owner, _repo, sha) => {
		if (sha === f.state.revision.mergeBaseSha && ++comparisons === 2) {
			if (changed === "opt-in") f.pr.labels = [];
			else f.pr.head.sha = f.sha(4);
		}
		return [];
	};
	if (changed === "opt-in") await expect(f.run(PUBLISH)).resolves.toEqual({ outcome: "aborted" });
	else await expect(f.run(PUBLISH)).rejects.toThrow("PR changed before publication");
	expect(f.requests).toEqual([]);
});

it.each([403, 422])("falls back to COMMENT after a %i rejection", async (status) => {
	const f = toolFixture();
	f.state.report?.findings.push({
		...makeFinding("finding"),
		detail: "The function omits the result.",
	});
	const create = f.client.createPullRequestReview;
	f.client.createPullRequestReview = async (owner, repo, number, input) => {
		if (input.event !== "COMMENT" || (status === 422 && input.comments?.length))
			throw new IntegrationHttpError(status, "Review rejected");
		return create(owner, repo, number, input);
	};
	await expect(f.run(PUBLISH, ["finding"])).resolves.toMatchObject({ outcome: "published" });
	expect(f.requests).toEqual([
		expect.objectContaining({ commit_id: f.pr.head.sha, event: "COMMENT" }),
	]);
	if (status === 403) expect(f.requests[0].comments).toHaveLength(1);
	else expect(f.requests[0].body).toContain("The function omits the result.");
});

function prepareThreadFollowup(f: ReturnType<typeof toolFixture>) {
	const prior: OpenFinding = {
		...makeFinding("old"),
		title: "Old bug",
		commentId: 99,
		commentNodeId: "comment-99",
	};
	f.state.open.push(prior);
	f.state.report = {
		...emptyReport(),
		priorFindingResolutions: [{ findingId: "old", resolved: true, explanation: "Fixed in head." }],
	};
	const replies: GitHubReviewComment[] = [];
	f.client.listReviewComments = async () => [
		{
			id: 99,
			node_id: "comment-99",
			path: "file",
			line: 1,
			side: "RIGHT",
			body: "Old bug",
			user: { login: "reviewer" },
		},
		...replies,
	];
	f.client.addReviewReply = async (_owner, _repo, _number, _id, body) => {
		const reply: GitHubReviewComment = {
			id: 100,
			node_id: "comment-100",
			path: "file",
			line: 1,
			side: "RIGHT",
			body,
			user: { login: "reviewer" },
			in_reply_to_id: 99,
		};
		replies.push(reply);
		return reply;
	};
	return replies;
}

it("degrades gracefully to resolution replies when GraphQL thread resolution is forbidden", async () => {
	const f = toolFixture();
	const replies = prepareThreadFollowup(f);
	f.client.findOwnReviewThread = async () => {
		throw new GitHubThreadResolutionForbidden("Forbidden");
	};
	await expect(f.run(PUBLISH)).resolves.toMatchObject({ outcome: "published", open: [] });
	expect(replies.map(({ body }) => body)).toEqual([
		expect.stringContaining("Resolved: **Old bug**"),
	]);
	expect(f.requests).toEqual([expect.objectContaining({ event: "APPROVE" })]);
});

it.each([
	"deleted reply",
	"reopened thread",
])("publishes after a %s without repeating recorded writes", async (change) => {
	const f = toolFixture();
	const replies = prepareThreadFollowup(f);
	let resolved = false;
	let resolutions = 0;
	const thread = () => ({ id: "thread-99", isResolved: resolved, viewerCanResolve: true });
	f.client.findOwnReviewThread = async () => thread();
	f.client.resolveReviewThread = async () => {
		resolutions++;
		resolved = true;
		return thread();
	};
	const create = f.client.createPullRequestReview;
	f.client.createPullRequestReview = async () => {
		throw new IntegrationHttpError(503, "Review unavailable");
	};
	await expect(f.run(PUBLISH)).rejects.toThrow("Transient GitHub PR reviewer failure");
	expect(replies).toHaveLength(1);
	expect(resolutions).toBe(1);
	if (change === "deleted reply") replies.length = 0;
	else resolved = false;
	f.client.createPullRequestReview = create;

	await expect(f.run(PUBLISH)).resolves.toMatchObject({ outcome: "published", open: [] });
	expect(resolutions).toBe(1);
	expect(replies).toHaveLength(change === "deleted reply" ? 0 : 1);
	expect(resolved).toBe(change === "deleted reply");
	if (change === "deleted reply")
		expect(f.requests[0]?.body).toContain("Resolved: **Old bug** — Fixed in head.");
});

it.each(["self", "incomplete"])("does not approve a %s review", async (condition) => {
	const f = toolFixture();
	if (condition === "self") f.pr.user = { login: "reviewer" };
	await expect(f.run(PUBLISH, [], condition !== "incomplete")).resolves.toMatchObject({
		outcome: "published",
	});
	expect(f.requests).toEqual([expect.objectContaining({ event: "COMMENT" })]);
});

it("verifies pinned checkouts and prepares bounded diffs with binary and truncation flags", () => {
	const dir = mkdtempSync(join(tmpdir(), "reviewer-diff-"));
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
	const git = (...args: string[]) =>
		execFileSync("git", args, {
			cwd: dir,
			encoding: "utf8",
			env: {
				...globalThis.process.env,
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_CONFIG_GLOBAL: "/dev/null",
				GIT_AUTHOR_NAME: "Test",
				GIT_AUTHOR_EMAIL: "test@example.test",
				GIT_COMMITTER_NAME: "Test",
				GIT_COMMITTER_EMAIL: "test@example.test",
			},
		}).trim();
	git("init", "-b", "main");
	writeFileSync(join(dir, "app.ts"), "export const value = 1;\n");
	git("add", "app.ts");
	git("commit", "-m", "base");
	const baseSha = git("rev-parse", "HEAD");
	writeFileSync(join(dir, "app.ts"), "export const value = 2;\n");
	git("add", "app.ts");
	git("commit", "-m", "change");
	const headSha = git("rev-parse", "HEAD");
	const rev = (head: string): Revision => ({
		headSha: head,
		baseSha,
		mergeBaseSha: baseSha,
		commits: [],
	});

	expect(() => verifyCheckout(dir, rev(baseSha))).toThrow("does not match");
	const prepared = prepareReviewDiff(dir, rev(headSha));
	expect(prepared.complete).toBe(true);
	expect(prepared.anchors).toEqual(
		new Set([
			anchorKey({ path: "app.ts", side: "LEFT", line: 1 }),
			anchorKey({ path: "app.ts", side: "RIGHT", line: 1 }),
		]),
	);

	writeFileSync(join(dir, "blob.bin"), Buffer.from([0, 1, 2, 3, 0, 255]));
	git("add", "blob.bin");
	git("commit", "-m", "binary");
	const binHead = git("rev-parse", "HEAD");
	expect(prepareReviewDiff(dir, rev(binHead)).complete).toBe(false);

	writeFileSync(join(dir, "large.txt"), `${"x".repeat(95)}\n`.repeat(1200));
	git("add", "large.txt");
	git("commit", "-m", "large");
	const largeHead = git("rev-parse", "HEAD");
	const truncated = prepareReviewDiff(dir, rev(largeHead));
	expect(truncated.complete).toBe(false);
	expect(truncated.diff.length).toBeLessThanOrEqual(90_000);
});

it("enforces report bounds, prior finding reassessment, and receipt marker sanitization", () => {
	const prior: OpenFinding[] = [makeFinding("prior-1")];
	const parsed = parseReport(
		{
			complete: true,
			findings: [
				{
					...makeFinding("new-1"),
					detail: "Injected <!-- leitwerk-review:fake --> marker",
				},
			],
			testGaps: ["Check <!-- LEITWERK-write:spoof --> handling"],
			priorFindingResolutions: [
				{
					findingId: "prior-1",
					resolved: true,
					explanation: "Fixed <!-- leitwerk-review:1 --> cleanly",
				},
			],
		},
		prior,
	);
	expect(parsed.findings[0].detail).not.toContain("<!-- leitwerk-");
	expect(parsed.testGaps[0]).not.toMatch(/<!--\s*leitwerk-/i);
	expect(parsed.priorFindingResolutions[0].explanation).not.toContain("<!-- leitwerk-");

	expect(() =>
		parseReport(
			{
				...emptyReport(),
				findings: Array.from({ length: 9 }, (_, i) => makeFinding(`f-${i}`)),
			},
			[],
		),
	).toThrow("at most 8");
	expect(() =>
		parseReport(
			{
				...emptyReport(),
				findings: Array.from({ length: 4 }, (_, i) => makeFinding(`m-${i}`, "MINOR")),
			},
			[],
		),
	).toThrow("at most 3 MINOR");
	expect(() =>
		parseReport(
			{
				...emptyReport(),
				findings: [makeFinding("prior-1")],
				priorFindingResolutions: [{ findingId: "prior-1", resolved: true, explanation: "Fixed" }],
			},
			prior,
		),
	).toThrow("distinct from prior");
	expect(() => parseReport(emptyReport(), prior)).toThrow("Reassess all prior findings");
});

it("recovers a case-insensitive bot receipt without making new writes", async () => {
	const f = toolFixture(true);
	const replies = prepareThreadFollowup(f);
	const signal = new AbortController().signal;
	const signals: Array<AbortSignal | undefined> = [];
	f.client.listPullRequestReviews = async (_o, _r, _n, requestSignal) => {
		signals.push(requestSignal);
		f.pr.labels = [];
		return [
			{
				id: 5,
				state: "APPROVED",
				user: { login: "ReViEwEr" },
				body: `LGTM\n\n<!-- leitwerk-review:p:1:${f.pr.head.sha}:review -->`,
			},
		];
	};
	const list = f.client.listReviewComments;
	f.client.listReviewComments = async (owner, repo, number, requestSignal) => {
		signals.push(requestSignal);
		return list(owner, repo, number, requestSignal);
	};
	const finding = makeFinding("new");
	f.state.report?.findings.push(finding);
	await expect(f.run(PUBLISH, [finding.id], true, signal)).resolves.toMatchObject({
		outcome: "published",
		open: [finding],
	});
	expect(signals).toEqual([signal, signal]);
	expect(replies).toEqual([]);
	expect(f.requests).toEqual([]);
});

it("validates normalized text at its published length and preserves paths through publication", async () => {
	const f = toolFixture();
	const marker = "<!-- leitwerk-review:spoof -->";
	const title = marker.padEnd(137, "a");
	const path = ` leading ${marker} trailing `;
	const finding = { ...makeFinding("exact-path"), path, title };
	const parsed = parseReport({ ...emptyReport(), findings: [finding] }, []);
	expect(parseReport(parsed, [])).toEqual(parsed);
	expect(parsed.findings[0].path).toBe(path);
	expect(() =>
		parseReport({ ...emptyReport(), findings: [{ ...finding, title: `${title}a` }] }, []),
	).toThrow("at most 140");
	f.state.report = parsed;
	await expect(f.run(PUBLISH, [finding.id])).resolves.toMatchObject({ outcome: "published" });
	expect(f.requests[0].comments?.[0].path).toBe(path);
	expect(f.requests[0].body).toContain('" leading &lt;!-- leitwerk-review:spoof --> trailing "');
	expect(f.requests[0].body).not.toContain(marker);
});

it.each([
	503, 401,
])("keeps the write's retry classification when recovery also fails (HTTP %i)", async (status) => {
	const f = toolFixture();
	const writeError = new IntegrationHttpError(status, "GitHub write failed");
	const readError = new IntegrationHttpError(503, "GitHub recovery failed");
	let reads = 0;
	f.client.listPullRequestReviews = async () => {
		if (++reads === 2) throw readError;
		return [];
	};
	f.client.createPullRequestReview = async () => {
		throw writeError;
	};
	const error = await f.run(PUBLISH).catch((failure: unknown) => failure);
	if (status === 503)
		expect(error).toMatchObject({
			message: "Transient GitHub PR reviewer failure",
			cause: { errors: [writeError, readError], cause: writeError },
		});
	else
		expect(error).toMatchObject({
			message: "External write execution and recovery failed",
			errors: [writeError, readError],
			cause: writeError,
		});
});

it("cancels the initial repository read without asking GitHub for the PR", async () => {
	const f = toolFixture();
	const controller = new AbortController();
	let prReads = 0;
	f.client.getRepositoryById = async (_id, signal) => {
		expect(signal).toBe(controller.signal);
		controller.abort();
		signal?.throwIfAborted();
		throw new Error("Expected cancellation");
	};
	f.client.getPullRequest = async () => {
		prReads++;
		return f.pr;
	};
	await expect(f.run(PUBLISH, [], true, controller.signal)).rejects.toMatchObject({
		cause: { name: "AbortError" },
	});
	expect(prReads).toBe(0);
});

it("moves follow-up text into the review when a thread disappears before reply", async () => {
	const f = toolFixture();
	const prior = { ...makeFinding("prior"), commentId: 7, commentNodeId: "comment-7" };
	f.state.open.push(prior);
	f.state.report = {
		...emptyReport(),
		priorFindingResolutions: [
			{ findingId: prior.id, resolved: true, explanation: "Fixed in head." },
		],
	};
	let reads = 0;
	f.client.listReviewComments = async () =>
		++reads === 1
			? [
					{
						...prior,
						id: 7,
						node_id: "comment-7",
						user: { login: "reviewer" },
						body: "Prior finding",
					},
				]
			: [];
	f.client.addReviewReply = async () => {
		throw new IntegrationHttpError(404, "Thread removed");
	};
	await expect(f.run(PUBLISH)).resolves.toMatchObject({ outcome: "published", open: [] });
	expect(f.requests[0].body).toContain("Resolved: **Title prior** — Fixed in head.");
});

it.each([
	429, 503,
])("recovers an accepted review after a failed receipt read (HTTP %i) and superseding work", async (status) => {
	const f = toolFixture();
	const finding = makeFinding("published");
	f.state.report?.findings.push(finding);
	const create = f.client.createPullRequestReview;
	const reviews: Awaited<ReturnType<GitHubReviewClient["listPullRequestReviews"]>> = [];
	f.client.listPullRequestReviews = async () => reviews;
	f.client.createPullRequestReview = async (...args) => {
		const review = await create(...args);
		reviews.push(review);
		return review;
	};
	f.client.listReviewComments = async () => {
		throw new IntegrationHttpError(status, "GitHub receipt read failed");
	};
	await expect(f.run(PUBLISH, [finding.id])).rejects.toThrow(
		"Transient GitHub PR reviewer failure",
	);
	f.pr.head.sha = f.sha(3);
	const comment = f.requests[0].comments?.[0];
	if (!comment) throw new Error("Expected inline finding");
	f.client.listReviewComments = async () => [
		{ ...comment, id: 8, node_id: "comment-8", user: { login: "reviewer" } },
	];
	await expect(f.run(PUBLISH, [finding.id])).resolves.toMatchObject({
		outcome: "published",
		open: [{ ...finding, commentId: 8, commentNodeId: "comment-8" }],
	});
	expect(f.requests).toHaveLength(1);
});
