import { bindExternalWrites, type ExternalWrites } from "@leitwerk-dev/process-sdk";
import { createInMemoryExternalWriteLog } from "@leitwerk-dev/test-support";
import { describe, expect, it, vi } from "vitest";
import {
	GitLabClient,
	type GitLabClientLike,
	type GitLabPipeline,
	gitLabMergeabilityPending,
	gitLabMergeRepairReason,
	observeMergeRequest,
	parseGitLabProfiles,
} from "./client.js";
import { mr } from "./merge-request.test-fixture.js";
import { parseGitLabSelection, selectGitLabProjects } from "./selection.js";
import {
	ensureGitLabApproval,
	ensureGitLabComment,
	ensureGitLabInlineComment,
	ensureGitLabSeenReaction,
	ensureGitLabUnapproval,
	gitLabCommentMarker,
	updateGitLabComment,
} from "./tools.js";

function writeHarness<T>(execute: (writes: ExternalWrites) => Promise<T>) {
	const writes = bindExternalWrites(createInMemoryExternalWriteLog(), "process");
	return () => execute(writes);
}

const profile = { baseUrl: "https://forge.test", token: "secret-token" };
const pipeline = (id: number, status: string, sha = "head"): GitLabPipeline => ({
	id,
	status,
	sha,
	project_id: 7,
	ref: "renovate/dependency",
	source: "merge_request_event",
	web_url: `https://forge.test/pipelines/${id}`,
});
describe("GitLab boundary", () => {
	it.each([
		{ project: null, endpoint: "/api/v4/merge_requests" },
		{ project: 7, endpoint: "/api/v4/projects/7/merge_requests" },
	])("paginates labeled MRs at $endpoint with all-user scope", async ({ project, endpoint }) => {
		const requests: URL[] = [];
		const client = new GitLabClient(profile, {
			fetch: async (url) => {
				const parsed = new URL(String(url));
				requests.push(parsed);
				expect(parsed.pathname).toBe(endpoint);
				expect(parsed.searchParams.get("scope")).toBe("all");
				expect(parsed.searchParams.get("state")).toBe("opened");
				expect(parsed.searchParams.get("labels")).toBe("automation,beta");
				return Response.json([{ ...mr, iid: requests.length }], {
					headers: { "x-next-page": requests.length === 1 ? "2" : "" },
				});
			},
		});
		expect((await client.listMergeRequests(project, "automation,beta")).map((m) => m.iid)).toEqual([
			1, 2,
		]);
		expect(requests.map((url) => url.searchParams.get("page"))).toEqual(["1", "2"]);
	});
	it("paginates MR label history and updates only the requested label deltas", async () => {
		const requests: { url: URL; init?: RequestInit }[] = [];
		const client = new GitLabClient(profile, {
			fetch: async (url, init) => {
				const parsed = new URL(String(url));
				requests.push({ url: parsed, init });
				if (init?.method === "PUT") return Response.json(mr);
				expect(parsed.pathname).toBe("/api/v4/projects/7/merge_requests/1/resource_label_events");
				return Response.json([{ id: requests.length }], {
					headers: { "x-next-page": requests.length === 1 ? "2" : "" },
				});
			},
		});
		expect(await client.listMergeRequestLabelEvents(7, 1)).toEqual([{ id: 1 }, { id: 2 }]);
		expect(requests[1].url.searchParams.get("page")).toBe("2");
		await client.updateMergeRequestLabels(7, 1, { add_labels: "active", remove_labels: "done" });
		expect(requests[2].url.pathname).toBe("/api/v4/projects/7/merge_requests/1");
		expect(JSON.parse(String(requests[2].init?.body))).toEqual({
			add_labels: "active",
			remove_labels: "done",
		});
	});
	it("creates issues with the v4 payload and can reconcile closed issues without changing watcher discovery", async () => {
		const requests: { url: URL; init?: RequestInit }[] = [];
		const client = new GitLabClient(profile, {
			fetch: async (url, init) => {
				requests.push({ url: new URL(String(url)), init });
				return init?.method === "POST" ? Response.json({ iid: 7 }) : Response.json([]);
			},
		});
		const input = { title: "Review", description: "Checklist", labels: "triage" };
		expect(await client.createIssue(42, input)).toEqual({ iid: 7 });
		expect(requests[0].url.pathname).toBe("/api/v4/projects/42/issues");
		expect(JSON.parse(String(requests[0].init?.body))).toEqual(input);
		await client.listIssues(42);
		await client.listIssues(42, undefined, "all");
		expect(requests.slice(1).map((request) => request.url.searchParams.get("state"))).toEqual([
			"opened",
			"all",
		]);
	});
	it.each([
		[{ has_conflicts: true }, "conflict"],
		[{ detailed_merge_status: "conflict", has_conflicts: false }, "conflict"],
		[{ detailed_merge_status: "need_rebase" }, "rebase"],
		[{ detailed_merge_status: "not_approved" }, null],
		[{ detailed_merge_status: "ci_must_pass" }, null],
		[{ merge_status: "cannot_be_merged" }, null],
		[{ detailed_merge_status: "checking", has_conflicts: true }, null],
		[{ detailed_merge_status: "unchecked" }, null],
		[{}, null],
	] as const)("classifies merge repair evidence %j as %s", (fields, reason) => {
		expect(gitLabMergeRepairReason({ ...mr, ...fields })).toBe(reason);
	});
	it("observes conflicts without CI and reads the current target tip instead of diff_refs", async () => {
		const getBranch = vi.fn(async () => ({ commit: { id: "current-target" } }));
		const client = {
			getMergeRequest: async () => ({
				...mr,
				has_conflicts: true,
				detailed_merge_status: "conflict",
				diff_refs: { base_sha: "old-base", head_sha: mr.sha, start_sha: "old-target" },
			}),
			getBranch,
			listMergeRequestPipelines: async () => [],
			listBranchPipelines: async () => [],
		} as unknown as GitLabClientLike;
		const observed = await observeMergeRequest(client, 7, 1);
		expect(observed).toMatchObject({
			targetHead: "current-target",
			pipeline: null,
			mr: { has_conflicts: true },
		});
		expect(getBranch).toHaveBeenCalledWith(7, "main", undefined);
		expect(gitLabMergeabilityPending({ ...mr, detailed_merge_status: "preparing" })).toBe(true);
	});
	it("adds its own eyes reaction once despite another user's reaction and a lost write response", async () => {
		const reactions = [{ id: 1, name: "eyes", user: { username: "reviewer" } }];
		let posts = 0;
		const request = vi.fn(async (url: URL | Request | string, options?: RequestInit) => {
			const u = new URL(String(url));
			if (u.pathname.endsWith("/user"))
				return Response.json({ username: "bot", name: "Bot", email: "bot@test" });
			expect(u.pathname).toBe("/api/v4/projects/7/merge_requests/1/notes/42/award_emoji");
			if (options?.method === "POST") {
				expect(JSON.parse(String(options.body))).toEqual({ name: "eyes" });
				posts++;
				reactions.push({ id: 2, name: "eyes", user: { username: "bot" } });
				throw new Error("Response lost after write");
			}
			return Response.json(reactions);
		});
		const input = {
			client: new GitLabClient(profile, { fetch: request as typeof fetch }),
			instanceId: "process",
			projectId: 7,
			iid: 1,
			noteId: 42,
		};
		const harness = writeHarness((writes) => ensureGitLabSeenReaction({ ...input, writes }));
		await harness();
		await harness();
		const reopened = writeHarness((writes) => ensureGitLabSeenReaction({ ...input, writes }));
		await reopened();
		expect(posts).toBe(1);
		expect(reactions).toHaveLength(2);
	});
	it("approves one source SHA once, skips a moved HEAD, and reconciles a lost response", async () => {
		const sha = "a".repeat(40);
		const nextSha = "b".repeat(40);
		let head = sha;
		let userHasApproved = false;
		let posts = 0;
		const request = vi.fn(async (url: URL | Request | string, options?: RequestInit) => {
			const pathname = new URL(String(url)).pathname;
			if (pathname.endsWith("/approvals"))
				return Response.json({ user_has_approved: userHasApproved });
			if (pathname.endsWith("/approve")) {
				expect(JSON.parse(String(options?.body))).toEqual({ sha: head });
				posts++;
				userHasApproved = true;
				if (posts === 1) throw new Error("Response lost after approval");
				return Response.json({ sha: head });
			}
			expect(pathname).toBe("/api/v4/projects/7/merge_requests/1");
			return Response.json({ ...mr, sha: head });
		});
		const input = {
			client: new GitLabClient(profile, { fetch: request as typeof fetch }),
			instanceId: "process",
			projectId: 7,
			iid: 1,
			writeKey: `approve:${sha}`,
			sha,
		};
		const harness = writeHarness((writes) => ensureGitLabApproval({ ...input, writes }));
		await expect(harness()).resolves.toEqual({ sha, approved: true });
		await harness();
		const reopened = writeHarness((writes) => ensureGitLabApproval({ ...input, writes }));
		await reopened();
		expect(posts).toBe(1);
		head = nextSha;
		userHasApproved = false;
		await expect(harness()).resolves.toEqual({ sha, approved: false });
		expect(posts).toBe(1);
		await expect(
			writeHarness((writes) =>
				ensureGitLabApproval({ ...input, writes, sha: nextSha, writeKey: `approve:${nextSha}` }),
			)(),
		).resolves.toEqual({ sha: nextSha, approved: true });
		expect(posts).toBe(2);
	});
	it("removes one approval once and leaves a moved HEAD approved", async () => {
		const sha = "c".repeat(40);
		const nextSha = "d".repeat(40);
		let head = sha;
		let userHasApproved = false;
		let posts = 0;
		const request = vi.fn(async (url: URL | Request | string, options?: RequestInit) => {
			const pathname = new URL(String(url)).pathname;
			if (pathname.endsWith("/approvals"))
				return Response.json({ user_has_approved: userHasApproved });
			if (pathname.endsWith("/unapprove")) {
				expect(options?.method).toBe("POST");
				posts++;
				userHasApproved = false;
				if (posts === 1) throw new Error("Response lost after unapprove");
				return Response.json({ sha: head });
			}
			expect(pathname).toBe("/api/v4/projects/7/merge_requests/1");
			return Response.json({ ...mr, sha: head });
		});
		const input = {
			client: new GitLabClient(profile, { fetch: request as typeof fetch }),
			instanceId: "process",
			projectId: 7,
			iid: 1,
			writeKey: `unapprove:${sha}`,
			sha,
		};
		await expect(
			writeHarness((writes) => ensureGitLabUnapproval({ ...input, writes }))(),
		).resolves.toEqual({ sha, unapproved: true });
		expect(posts).toBe(0);
		userHasApproved = true;
		const harness = writeHarness((writes) => ensureGitLabUnapproval({ ...input, writes }));
		await expect(harness()).resolves.toEqual({ sha, unapproved: true });
		await harness();
		await writeHarness((writes) => ensureGitLabUnapproval({ ...input, writes }))();
		expect(posts).toBe(1);
		head = nextSha;
		userHasApproved = true;
		await expect(harness()).resolves.toEqual({ sha, unapproved: false });
		expect(posts).toBe(1);
	});
	it("does not unapprove when HEAD moves after the admission check", async () => {
		const sha = "e".repeat(40);
		const nextSha = "f".repeat(40);
		let head = sha;
		let reads = 0;
		let posts = 0;
		const request = vi.fn(async (url: URL | Request | string) => {
			const pathname = new URL(String(url)).pathname;
			if (pathname.endsWith("/approvals")) return Response.json({ user_has_approved: true });
			if (pathname.endsWith("/unapprove")) {
				posts++;
				return Response.json({ sha: head });
			}
			reads++;
			if (reads >= 3) head = nextSha;
			return Response.json({ ...mr, sha: head });
		});
		await expect(
			writeHarness((writes) =>
				ensureGitLabUnapproval({
					client: new GitLabClient(profile, { fetch: request as typeof fetch }),
					writes,
					instanceId: "process",
					projectId: 7,
					iid: 1,
					writeKey: `unapprove:${sha}`,
					sha,
				}),
			)(),
		).resolves.toEqual({ sha, unapproved: false });
		expect(posts).toBe(0);
	});
	it.each([
		undefined,
		"inline/thread",
	])("reconciles a lost comment/reply response and write-log loss (discussion: %s)", async (discussionId) => {
		const notes: { id: number; body: string }[] = [];
		let posts = 0;
		const request = vi.fn(async (url: URL | Request | string, options?: RequestInit) => {
			const u = new URL(String(url));
			const target = `/api/v4/projects/7/merge_requests/1${discussionId ? "/discussions/inline%2Fthread" : ""}`;
			if (options?.method === "POST") {
				expect(u.pathname).toBe(`${target}/notes`);
				posts++;
				notes.push({ id: posts, body: JSON.parse(String(options.body)).body });
				if (!discussionId) throw new Error("lost response");
				return new Response("write completed, response unavailable", { status: 503 });
			}
			expect(u.pathname).toBe(discussionId ? target : `${target}/notes`);
			return Response.json(discussionId ? { id: discussionId, notes } : notes);
		});
		const input = {
			client: new GitLabClient(profile, { fetch: request as typeof fetch }),
			instanceId: "process",
			projectId: 7,
			iid: 1,
			discussionId,
			writeKey: "feedback:42",
			body: "Addressed in commit abc; CI passed.",
		};
		const harness = writeHarness((writes) => ensureGitLabComment({ ...input, writes }));
		const first = await harness();
		expect(first).toMatchObject({ marker: expect.any(String) });
		expect(notes[0]?.body).toContain(first.marker);
		await harness();
		const reopened = writeHarness((writes) => ensureGitLabComment({ ...input, writes }));
		await reopened();
		expect(posts).toBe(1);
	});
	it("updates a retry-safe comment in place and preserves its marker", async () => {
		const marker = gitLabCommentMarker({
			baseUrl: profile.baseUrl,
			instanceId: "process",
			projectId: 7,
			iid: 1,
			writeKey: "review",
		});
		const notes = [{ id: 42, body: `Review in progress.\n\n${marker}` }];
		const request = vi.fn(async (_url: URL | Request | string, options?: RequestInit) => {
			if (options?.method === "PUT") {
				notes[0] = { id: 42, body: JSON.parse(String(options.body)).body };
				return Response.json(notes[0]);
			}
			return Response.json(notes);
		});
		const input = {
			client: new GitLabClient(profile, { fetch: request as typeof fetch }),
			instanceId: "process",
			projectId: 7,
			iid: 1,
			writeKey: "review",
			body: "Review in progress.",
		};
		await updateGitLabComment({ ...input, body: "Review complete." });
		expect(notes[0]?.body).toBe(`Review complete.\n\n${marker}`);
		await updateGitLabComment({ ...input, body: "Review complete." });
		expect(request.mock.calls.filter(([, options]) => options?.method === "PUT")).toHaveLength(1);
	});
	it("creates one retry-safe inline discussion at the requested diff line", async () => {
		const discussions: Array<{ id: string; notes: Array<{ id: number; body: string }> }> = [];
		let posts = 0;
		const request = vi.fn(async (url: URL | Request | string, options?: RequestInit) => {
			const pathname = new URL(String(url)).pathname;
			if (pathname.endsWith("/diffs"))
				return Response.json([
					{
						old_path: "src/auth.ts",
						new_path: "src/auth.ts",
						diff: "@@ -41,1 +41,2 @@",
						new_file: false,
						deleted_file: false,
						renamed_file: false,
					},
				]);
			if (options?.method === "POST") {
				posts++;
				const payload = JSON.parse(String(options.body));
				expect(payload.position).toEqual({
					position_type: "text",
					base_sha: "base",
					start_sha: "start",
					head_sha: "head",
					old_path: "src/auth.ts",
					new_path: "src/auth.ts",
					new_line: 42,
				});
				const discussion = { id: "thread", notes: [{ id: 1, body: payload.body }] };
				discussions.push(discussion);
				return Response.json(discussion);
			}
			return Response.json(discussions);
		});
		const input = {
			client: new GitLabClient(profile, { fetch: request as typeof fetch }),
			instanceId: "process",
			projectId: 7,
			iid: 1,
			writeKey: "review:f1",
			body: "**MAJOR** Token written to logs.",
			path: "src/auth.ts",
			line: 42,
			side: "new" as const,
			baseSha: "base",
			startSha: "start",
			headSha: "head",
		};
		const harness = writeHarness((writes) => ensureGitLabInlineComment({ ...input, writes }));
		const first = await harness();
		expect(first).toMatchObject({ marker: expect.any(String), discussionId: "thread" });
		const reopened = writeHarness((writes) => ensureGitLabInlineComment({ ...input, writes }));
		await reopened();
		expect(posts).toBe(1);
		expect(discussions[0]?.notes[0]?.body).toContain("<!-- leitwerk:gitlab:");
	});
	it("reads paginated conversation and inline feedback while excluding bot, system and configured authors", async () => {
		const note = (id: number, extra = {}) => ({
			id,
			body: `comment ${id}`,
			created_at: "2026-09-16T10:00:00Z",
			system: false,
			author: { username: "reviewer" },
			...extra,
		});
		const request = vi.fn(async (url: URL | Request | string) => {
			const u = new URL(String(url));
			if (u.pathname.endsWith("/user"))
				return Response.json({ username: "leitwerk", name: "Bot", email: "bot@test" });
			expect(u.pathname).toBe("/api/v4/projects/7/merge_requests/1/discussions");
			if (u.searchParams.get("page") === "2")
				return Response.json([
					{
						id: "inline",
						notes: [
							note(10, {
								author: { username: "SonarQube" },
								position: { new_path: "code.ts", new_line: 2 },
							}),
							note(7, { position: { new_path: "settings.gradle.kts", new_line: 1 } }),
							note(8),
							note(11, { body: "Question for @sonarqube" }),
						],
					},
				]);
			return Response.json(
				[
					{
						id: "general",
						notes: [
							note(1),
							note(12, { author: { username: "sonarqube" } }),
							note(2, { system: true }),
							note(3, { author: { username: "leitwerk" } }),
							note(4, { author: { username: "automation", bot: true } }),
							note(5, { resolved: true }),
							note(6, { created_at: "invalid" }),
							note(9, {
								author: { username: "leitwerk" },
								body: `Generated reply\n\n<!-- leitwerk:gitlab:${"a".repeat(64)} -->`,
							}),
						],
					},
				],
				{ headers: { "x-next-page": "2" } },
			);
		});
		const feedback = await new GitLabClient(
			{ ...profile, ignoredCommentUsers: [" @SONARQUBE "] },
			{
				fetch: request as typeof fetch,
			},
		).listMergeRequestFeedback(7, 1);
		expect(feedback.map((item) => item.id)).toEqual([1, 3, 7, 8, 11]);
		expect(feedback[3]).toMatchObject({
			discussionId: "inline",
			path: "code.ts",
			line: 2,
			author: "reviewer",
		});
		expect(feedback[2]).toMatchObject({ path: "settings.gradle.kts", line: 1 });
	});
	it("normalizes ignored users per profile and defaults to no exclusions", () => {
		const profiles = parseGitLabProfiles({
			profiles: {
				filtered: {
					base_url: profile.baseUrl,
					token: profile.token,
					ignored_comment_users: [" @SonarQube ", "sonarqube", "review-bot"],
				},
				ordinary: { base_url: profile.baseUrl, token: profile.token },
			},
		});
		expect(profiles.get("filtered")?.ignoredCommentUsers).toEqual(["sonarqube", "review-bot"]);
		expect(profiles.get("ordinary")?.ignoredCommentUsers).toEqual([]);
	});
	it.each([
		"sonarqube",
		[1],
		[""],
		["@"],
		["two users"],
		["@@sonarqube"],
	])("rejects malformed ignored users %j", (ignored) => {
		expect(() =>
			parseGitLabProfiles({
				profiles: {
					example: {
						base_url: profile.baseUrl,
						token: profile.token,
						ignored_comment_users: ignored,
					},
				},
			}),
		).toThrow("ignored_comment_users");
	});
	it("encodes nested project/group paths, follows pagination and keeps the token in the request header", async () => {
		const calls: string[] = [];
		const request = vi.fn(async (url: URL | Request | string, options?: RequestInit) => {
			calls.push(String(url));
			expect(options?.headers).toMatchObject({ "PRIVATE-TOKEN": "secret-token" });
			return Response.json(
				[{ id: calls.length, path_with_namespace: "team/platform/services/control" }],
				{ headers: { "x-next-page": calls.length === 1 ? "2" : "" } },
			);
		});
		const client = new GitLabClient(profile, { fetch: request as typeof fetch });
		expect(await client.listGroupProjects("team/platform/services")).toHaveLength(2);
		expect(calls[0]).toContain("/groups/team%2Fplatform%2Fservices/projects?");
		expect(calls[1]).toContain("page=2");
		await client.getProject("team/platform/services/control");
		expect(calls[2]).toContain("/projects/team%2Fplatform%2Fservices%2Fcontrol");
		await client.listProjects();
		expect(calls[3]).toContain("/projects?archived=false");
		expect(calls[3]).not.toContain("membership=true");
		expect(JSON.stringify(client)).not.toContain(profile.token);
	});
	it("retries transient reads and caps returned trace bytes", async () => {
		const sleep = vi.fn(async () => {});
		const request = vi
			.fn()
			.mockResolvedValueOnce(new Response("private response", { status: 503 }))
			.mockResolvedValueOnce(new Response("0123456789"));
		expect(await new GitLabClient(profile, { fetch: request, sleep }).getJobTrace(7, 1, 4)).toEqual(
			{ text: "6789", truncated: true },
		);
		expect(sleep).toHaveBeenCalledTimes(1);

		// Exact limit reports truncated: false; multi-chunk UTF-8 split drops leading continuation bytes cleanly.
		const exact = vi.fn(async () => new Response("1234"));
		expect(await new GitLabClient(profile, { fetch: exact, sleep }).getJobTrace(7, 1, 4)).toEqual({
			text: "1234",
			truncated: false,
		});
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(Buffer.from("ab😀", "utf8"));
				controller.enqueue(Buffer.from("cd", "utf8"));
				controller.close();
			},
		});
		const multiChunk = vi.fn(async () => new Response(stream));
		expect(
			await new GitLabClient(profile, { fetch: multiChunk, sleep }).getJobTrace(7, 1, 4),
		).toEqual({
			text: "cd",
			truncated: true,
		});
	});
	it("never retries an uncertain write directly and redacts failed responses", async () => {
		const request = vi.fn(
			async () => new Response("secret-token: internal error", { status: 503 }),
		);
		await expect(
			new GitLabClient(profile, { fetch: request as typeof fetch }).addNote(7, 1, "hello"),
		).rejects.toMatchObject({
			status: 503,
			message: expect.not.stringMatching(/secret-token|internal error/),
		});
		expect(request).toHaveBeenCalledTimes(1);
	});
	it("requires a safe origin and usable authenticated bot identity", async () => {
		for (const baseUrl of [
			"http://forge.test",
			"https://user:secret@forge.test",
			"https://forge.test/path",
		])
			expect(() => new GitLabClient({ ...profile, baseUrl })).toThrow();
		expect(() =>
			parseGitLabProfiles({
				profiles: { x: { base_url: "https://user:secret@gitlab.test", token: "x" } },
			}),
		).toThrow();
		const request = vi.fn(async () => Response.json({ username: "bot", name: "Bot" }));
		await expect(
			new GitLabClient(profile, { fetch: request as typeof fetch }).resolveGitIdentity(),
		).rejects.toThrow("identity is unavailable");
		expect(
			await new GitLabClient(
				{ ...profile, gitIdentity: { name: "Bot", email: "bot@test" } },
				{ fetch: request as typeof fetch },
			).resolveGitIdentity(),
		).toMatchObject({ email: "bot@test" });
	});
	it("prefers the newest current MR pipeline including pending and validates synthetic merge ancestry", async () => {
		const older = pipeline(1, "failed"),
			pending = pipeline(2, "pending"),
			synthetic = { ...pipeline(3, "failed", "merge"), ref: "refs/merge-requests/1/merge" };
		const client = {
			getMergeRequest: async () => mr,
			getBranch: async () => ({ commit: { id: "target" } }),
			listMergeRequestPipelines: async () => [older, pending, synthetic],
			getPipeline: async (_id: number, id: number) =>
				[older, pending, synthetic].find((p) => p.id === id)!,
			getCommit: async () => ({ parent_ids: ["stale", "target"] }),
		} as unknown as GitLabClientLike;
		expect((await observeMergeRequest(client, 7, 1)).pipeline?.id).toBe(2);
		client.getCommit = async () => ({
			id: "merge",
			message: "merge",
			parent_ids: ["target", "head"],
		});
		expect((await observeMergeRequest(client, 7, 1)).pipeline?.id).toBe(3);
	});
	it("falls back to the current source-branch push pipeline, ignoring other revisions", async () => {
		const client = {
			getMergeRequest: async () => mr,
			getBranch: async () => ({ commit: { id: "target" } }),
			listMergeRequestPipelines: async () => [],
			listBranchPipelines: async () => [
				{ ...pipeline(1, "failed", "old"), source: "push" },
				{ ...pipeline(2, "running"), source: "push" },
			],
			getPipeline: async () => ({ ...pipeline(2, "running"), source: "push" }),
		} as unknown as GitLabClientLike;
		expect((await observeMergeRequest(client, 7, 1)).pipeline?.status).toBe("running");
	});
	it("deduplicates overlapping selectors and applies project/subgroup exclusions", async () => {
		const control = { id: 1, path_with_namespace: "team/platform/services/control" };
		const other = { id: 2, path_with_namespace: "team/platform/services/other" };
		const excluded = { id: 3, path_with_namespace: "team/platform/private/service" };
		const client = {
			getProject: async () => control,
			listGroupProjects: async () => [control, other, excluded],
		} as unknown as GitLabClientLike;
		const exact = parseGitLabSelection({ projects: { include: [control.path_with_namespace] } });
		expect((await selectGitLabProjects(client, exact)).map((p) => p.id)).toEqual([1]);
		const union = parseGitLabSelection({
			projects: { include: [control.path_with_namespace], exclude: [other.path_with_namespace] },
			groups: { include: ["team/platform"], exclude: ["team/platform/private"] },
		});
		expect((await selectGitLabProjects(client, union)).map((p) => p.id)).toEqual([1]);
		expect(() => parseGitLabSelection({})).toThrow("explicit");
	});
});
