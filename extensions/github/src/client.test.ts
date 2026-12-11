import { afterEach, describe, expect, it, vi } from "vitest";
import {
	GitHubClient,
	type GitHubProfile,
	GitHubSearchThrottle,
	GitHubThreadResolutionForbidden,
	parseGitHubProfiles,
} from "./client.js";

const testClient = (profile: Partial<GitHubProfile> = {}) =>
	new GitHubClient({
		apiBaseUrl: "https://api.github.test",
		token: "secret",
		botLogin: "bot",
		...profile,
	});

afterEach(() => vi.unstubAllGlobals());

describe("GitHubClient", () => {
	it("chunks repository-scoped Search queries within GitHub limits, classifies GraphQL forbidden errors, and preserves compare 404", async () => {
		const urls: string[] = [];
		vi.stubGlobal("fetch", async (url: string) => {
			urls.push(url);
			if (url.includes("/search/issues"))
				return Response.json({
					items: [{ number: 1, repository_url: "https://api.github.test/repos/acme/repo-0" }],
				});
			if (url.includes("/graphql")) return Response.json({ errors: [{ type: "FORBIDDEN" }] });
			return new Response(null, { status: 404 });
		});
		const client = testClient();
		expect(await client.searchPullRequests("review")).toMatchObject({ items: [] });
		expect(urls).toEqual([]);
		const repos = Array.from({ length: 12 }, (_, index) => `acme/repository-name-${index}`);
		const { items, next } = await client.searchPullRequests("review", repos);
		expect(items).toEqual([
			{ number: 1, repository_url: "https://api.github.test/repos/acme/repo-0" },
		]);
		expect(next).toEqual({ chunk: 1, page: 1 });
		await client.searchPullRequests("review", repos, next);
		expect(urls).toHaveLength(2);
		for (const url of urls) {
			const q = new URL(url).searchParams.get("q") ?? "";
			expect(q.length).toBeLessThanOrEqual(256);
			expect(q).toContain("repo:");
		}
		await expect(client.resolveReviewThread("thread-7")).rejects.toBeInstanceOf(
			GitHubThreadResolutionForbidden,
		);
		await expect(client.isAncestor("acme", "repo", "old", "new")).rejects.toMatchObject({
			status: 404,
		});
	});

	it("retains matches from a timed-out Search page without advancing its cursor", async () => {
		const items = [{ number: 7, repository_url: "https://api.github.test/repos/acme/repo" }];
		vi.stubGlobal("fetch", async () => Response.json({ items, incomplete_results: true }));
		const repos = Array.from({ length: 12 }, (_, index) => `acme/repository-name-${index}`);
		const client = testClient();

		expect(await client.searchPullRequests("review", repos)).toEqual({ items, incomplete: true });

		vi.stubGlobal("fetch", async () => Response.json({ items, incomplete_results: false }));
		expect(await client.searchPullRequests("review", repos)).toEqual({
			items,
			next: { chunk: 1, page: 1 },
		});
	});

	it.each([
		"listPullRequestReviews",
		"listReviewComments",
	] as const)("distinguishes throttling from permission failures for %s", async (method) => {
		const client = testClient();
		vi.stubGlobal("fetch", async () =>
			Response.json({ message: "Resource protected by SSO" }, { status: 403 }),
		);
		await expect(client[method]("acme", "repo", 7)).rejects.toMatchObject({ status: 403 });
		vi.stubGlobal(
			"fetch",
			async () => new Response(null, { status: 403, headers: { "retry-after": "90" } }),
		);
		await expect(client[method]("acme", "repo", 7)).rejects.toMatchObject({ status: 429 });
	});

	it.each([
		["repository", (client: GitHubClient) => client.getRepositoryById(42)],
		["pull request", (client: GitHubClient) => client.getPullRequest("acme", "repo", 7)],
		[
			"collaborator",
			(client: GitHubClient) => client.isRepositoryCollaborator("acme", "repo", "author"),
		],
		["organization member", (client: GitHubClient) => client.isOrganizationMember("author")],
	] as const)("classifies rate limits on reviewer %s reads", async (_resource, read) => {
		const reviewer = testClient({ allowedOrganization: "acme", reviewerOnly: true });
		vi.stubGlobal("fetch", async () =>
			Response.json({ message: "Resource protected by SSO" }, { status: 403 }),
		);
		await expect(read(reviewer)).rejects.toMatchObject({ status: 403 });

		vi.stubGlobal(
			"fetch",
			async () => new Response(null, { status: 403, headers: { "retry-after": "90" } }),
		);
		await expect(read(reviewer)).rejects.toMatchObject({ status: 429 });
		await expect(read(testClient({ allowedOrganization: "acme" }))).rejects.toMatchObject({
			status: 403,
		});
	});

	it("preserves Search permission failures and backs off actual rate limits", async () => {
		vi.stubGlobal("fetch", async () =>
			Response.json({ message: "Resource protected by SSO" }, { status: 403 }),
		);
		const client = testClient({ allowedOrganization: "acme", reviewerOnly: true });
		await expect(client.searchPullRequests("triage")).rejects.toMatchObject({ status: 403 });
		vi.stubGlobal(
			"fetch",
			async () => new Response(null, { status: 403, headers: { "retry-after": "90" } }),
		);
		const failure = await client.searchPullRequests("triage").catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(GitHubSearchThrottle);
		expect(failure).toMatchObject({ retryAfterMs: 90_000 });
		await expect(
			client.createPullRequestReview("acme", "repo", 1, {
				commit_id: "sha",
				event: "APPROVE",
				body: "LGTM",
			}),
		).rejects.toMatchObject({ status: 429 });
		await expect(client.addReviewReply("acme", "repo", 1, 2, "Reply")).rejects.toMatchObject({
			status: 429,
		});
		await expect(client.resolveReviewThread("thread-7")).rejects.toMatchObject({ status: 429 });
	});

	it("cancels a paginated check read without starting another page or affecting other clients", async () => {
		const controller = new AbortController();
		const secondPage = Promise.withResolvers<void>();
		const fetch = vi.fn(async (_url: string, init?: RequestInit): Promise<Response> => {
			if (fetch.mock.calls.length === 1)
				return Response.json({ check_runs: Array(100).fill({ status: "queued" }) });
			if (fetch.mock.calls.length > 2) return Response.json({ check_runs: [] });
			const pending = Promise.withResolvers<Response>();
			const signal = init?.signal;
			signal?.addEventListener("abort", () => pending.reject(signal.reason), { once: true });
			secondPage.resolve();
			return pending.promise;
		});
		vi.stubGlobal("fetch", fetch);
		const client = new GitHubClient(testClient().profile, controller.signal);
		const reading = client.getCheckSummary("team", "repo", "abc");
		await secondPage.promise;
		controller.abort();
		expect(fetch.mock.calls[1][0]).toContain("page=2");
		expect(fetch.mock.calls[1][1]?.signal?.aborted).toBe(true);
		await expect(reading).rejects.toThrow();
		await expect(client.getCheckSummary("team", "repo", "abc")).rejects.toThrow();
		await expect(testClient().getCheckSummary("team", "repo", "abc")).resolves.toMatchObject({
			status: "pending",
		});
		expect(fetch).toHaveBeenCalledTimes(3);
	});

	it("cancels a redirected Actions log download with the client operation", async () => {
		const controller = new AbortController();
		const download = "https://logs.github.test/signed";
		const fetch = vi
			.fn<typeof globalThis.fetch>()
			.mockResolvedValueOnce(Response.json({ state: "open", head: { ref: "work", sha: "abc" } }))
			.mockResolvedValueOnce(Response.json({ check_runs: [] }))
			.mockResolvedValueOnce(
				Response.json({
					workflow_runs: [{ id: 1, head_sha: "abc", head_branch: "work", conclusion: "failure" }],
				}),
			)
			.mockResolvedValueOnce(Response.json({ jobs: [{ id: 2, conclusion: "failure" }] }))
			.mockResolvedValueOnce(Response.redirect(download, 302))
			.mockImplementationOnce(async (url, init) => {
				expect(String(url)).toBe(download);
				controller.abort();
				init?.signal?.throwIfAborted();
				throw new Error("Log download was not cancelled");
			});
		vi.stubGlobal("fetch", fetch);
		const client = new GitHubClient(testClient().profile, controller.signal);
		await expect(client.getCiDiagnostics("team", "repo", 7, "abc")).rejects.toMatchObject({
			name: "AbortError",
		});
	});

	it("cancels an in-flight label creation request with the caller's signal", async () => {
		const controller = new AbortController();
		const signals: Array<AbortSignal | null | undefined> = [];
		vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
			signals.push(init?.signal);
			controller.abort();
			init?.signal?.throwIfAborted();
			return Response.json({ id: 1, name: "triage" });
		});
		await expect(
			testClient().createLabel("team", "garden", "triage", controller.signal),
		).rejects.toThrow();
		expect(signals).toHaveLength(1);
		expect(signals[0]?.aborted).toBe(true);
	});

	it("creates issues with labels and reconciles closed issues without mistaking PRs for issues", async () => {
		const requests: { url: string; init?: RequestInit }[] = [];
		vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
			requests.push({ url, init });
			return init?.method === "POST"
				? Response.json({ number: 42 })
				: Response.json([
						{ number: 42, state: "closed" },
						{ number: 43, pull_request: {} },
					]);
		});
		const client = testClient();
		const input = { title: "Review", body: "Checklist", labels: ["triage"] };
		expect(await client.createIssue("team", "garden", input)).toEqual({ number: 42 });
		expect(JSON.parse(String(requests[0].init?.body))).toEqual(input);
		expect(await client.listIssues("team", "garden")).toEqual([{ number: 42, state: "closed" }]);
		expect(new URL(requests[1].url).searchParams.get("state")).toBe("all");
	});

	it("checks the organization boundary after looking up a repository by immutable ID", async () => {
		vi.stubGlobal("fetch", async () =>
			Response.json({ id: 42, owner: { login: "outside" }, name: "garden" }),
		);
		await expect(testClient({ allowedOrganization: "team" }).getRepositoryById(42)).rejects.toThrow(
			"must belong to team",
		);
	});
	it("finds the thread of a bot-authored root across pages and resolves by thread ID", async () => {
		const thread = (id: string, comments: Array<{ id: string; author: { login: string } }>) => ({
			id,
			isResolved: false,
			viewerCanResolve: true,
			comments: { nodes: comments },
		});
		const page = (nodes: ReturnType<typeof thread>[], endCursor: string | null) => ({
			data: {
				repository: {
					pullRequest: {
						reviewThreads: { nodes, pageInfo: { hasNextPage: endCursor !== null, endCursor } },
					},
				},
			},
		});
		const root = { id: "comment-42", author: { login: "BoT" } };
		const requests = vi
			.fn<(_url: string, init: RequestInit) => Promise<Response>>()
			.mockResolvedValueOnce(
				Response.json(
					page(
						[
							thread("human-thread", [{ ...root, author: { login: "human" } }]),
							thread("reply-thread", [{ ...root, id: "another-root" }, root]),
						],
						"next",
					),
				),
			)
			.mockResolvedValueOnce(Response.json(page([thread("thread-7", [root])], null)))
			.mockResolvedValueOnce(
				Response.json({
					data: { resolveReviewThread: { thread: { id: "thread-7", isResolved: true } } },
				}),
			);
		vi.stubGlobal("fetch", requests);
		const client = testClient();
		const match = await client.findOwnReviewThread("team", "garden", 42, root.id);
		expect(match).toEqual({ id: "thread-7", isResolved: false, viewerCanResolve: true });
		expect(await client.resolveReviewThread(match?.id ?? "missing")).toEqual({
			id: "thread-7",
			isResolved: true,
		});
		expect(requests.mock.calls.map(([, init]) => JSON.parse(String(init.body)).variables)).toEqual([
			{ owner: "team", repo: "garden", number: 42, cursor: null },
			{ owner: "team", repo: "garden", number: 42, cursor: "next" },
			{ threadId: "thread-7" },
		]);
	});

	it("parses server-owned profiles and rejects insecure API origins", () => {
		expect(
			parseGitHubProfiles({
				profiles: {
					public: { token: "secret", bot_login: "bot" },
				},
			}).get("public"),
		).toEqual({
			apiBaseUrl: "https://api.github.com",
			token: "secret",
			botLogin: "bot",
		});
		expect(() =>
			parseGitHubProfiles({
				profiles: {
					public: { api_base_url: "http://github.test", token: "x" },
				},
			}),
		).toThrow("HTTPS");
		expect(() =>
			parseGitHubProfiles({
				profiles: {
					writer: { token: "shared-token", bot_login: "writer-bot" },
					reviewer: { token: "shared-token", bot_login: "reviewer-bot", reviewer_only: true },
				},
			}),
		).toThrow("dedicated token and bot login");
		expect(() =>
			parseGitHubProfiles({
				profiles: {
					writer: { token: "writer-token", bot_login: "Acme-Bot" },
					reviewer: { token: "reviewer-token", bot_login: "acme-bot", reviewer_only: true },
				},
			}),
		).toThrow("dedicated token and bot login");
		expect(
			parseGitHubProfiles({
				profiles: {
					writer: { token: "writer-token", bot_login: "writer-bot" },
					reviewer: { token: "reviewer-token", bot_login: "reviewer-bot", reviewer_only: true },
				},
			}).get("reviewer")?.reviewerOnly,
		).toBe(true);
	});

	it("accepts Enterprise Managed User underscores in membership and collaborator checks", async () => {
		const urls: string[] = [];
		vi.stubGlobal("fetch", async (url: string) => {
			urls.push(url);
			return new Response(null, { status: 204 });
		});
		expect(
			await testClient({ allowedOrganization: "acme" }).isOrganizationMember("alice_acme"),
		).toBe(true);
		expect(await testClient().isRepositoryCollaborator("acme", "repo", "bob_acme")).toBe(true);
		expect(urls).toEqual([
			"https://api.github.test/orgs/acme/members/alice_acme",
			"https://api.github.test/repos/acme/repo/collaborators/bob_acme",
		]);
	});

	it("creates pull requests through the shared endpoints with GitHub headers", async () => {
		const fetch = vi.fn(async () => Response.json({ number: 7 }));
		vi.stubGlobal("fetch", fetch);
		const client = testClient();
		const input = { title: "Change", body: "Review", head: "feature", base: "main" };
		await expect(client.createPullRequest("team", "repo", input)).resolves.toEqual({ number: 7 });
		expect(fetch).toHaveBeenCalledWith(
			"https://api.github.test/repos/team/repo/pulls",
			expect.objectContaining({
				method: "POST",
				body: JSON.stringify(input),
				headers: expect.objectContaining({ Authorization: "Bearer secret" }),
			}),
		);
	});

	it("summarizes failed Actions checks alongside successful checks", async () => {
		const fetch = vi.fn().mockResolvedValue(
			Response.json({
				check_runs: [
					{
						name: "test",
						status: "completed",
						conclusion: "failure",
						html_url: "https://github.test/check/1",
					},
					{ name: "lint", status: "completed", conclusion: "success" },
				],
			}),
		);
		vi.stubGlobal("fetch", fetch);
		const client = testClient();
		expect(await client.getCheckSummary("leitwerk-dev", "leitwerk", "abc")).toMatchObject({
			headSha: "abc",
			status: "failure",
			failed: [{ name: "test", conclusion: "failure" }],
		});
		expect(fetch.mock.calls[0]?.[1]?.headers.Authorization).toBe("Bearer secret");
	});
});

describe("GitHub trigger authorization", () => {
	const trigger = (api: GitHubClient, owner = "leitwerk-dev") =>
		api.authorizedTrigger(owner, "test", 1, "use-leitwerk", "leitwerk-done");
	const issue = { number: 1, state: "open", labels: [{ name: "use-leitwerk" }] };
	const label = (id: number, login: string, event = "labeled") => ({
		id,
		event,
		label: { name: "use-leitwerk" },
		actor: { login },
	});
	function client(events: unknown[], membershipStatus = 204, candidate = issue) {
		const fetch = vi.fn(async (url: string) => {
			if (url.includes("/members/")) return new Response(null, { status: membershipStatus });
			return new Response(JSON.stringify(url.includes("/events") ? events : candidate), {
				status: 200,
			});
		});
		vi.stubGlobal("fetch", fetch);
		return {
			fetch,
			api: testClient({
				apiBaseUrl: "https://api.github.com",
				allowedOrganization: "leitwerk-dev",
			}),
		};
	}
	it("checks the latest label actor rather than the issue author", async () => {
		const f = client([label(1, "member"), label(2, "outsider")], 404);
		expect(await trigger(f.api)).toBeNull();
		expect(f.fetch).toHaveBeenLastCalledWith(
			expect.stringContaining("/members/outsider"),
			expect.anything(),
		);
	});
	it("requires a currently active label event", async () => {
		const f = client([label(1, "member"), label(2, "member", "unlabeled")]);
		expect(await trigger(f.api)).toBeNull();
	});
	it("fails closed on missing history or GitHub permission errors", async () => {
		expect(await trigger(client([]).api)).toBeNull();
		await expect(trigger(client([label(1, "member")], 403).api)).rejects.toThrow("403");
	});
	it("does not consider repositories outside the organization", async () => {
		const f = client([label(1, "member")]);
		expect(await trigger(f.api, "outsider")).toBeNull();
		expect(f.fetch).not.toHaveBeenCalled();
	});
});

describe("GitHub feedback edit provenance", () => {
	const createdAt = "2026-09-08T08:00:00Z";
	const editedAt = "2026-09-08T08:01:00Z";
	const kinds = ["conversation", "review", "inline"] as const;
	const nodeTypes = {
		conversation: "IssueComment",
		review: "PullRequestReview",
		inline: "PullRequestReviewComment",
	};
	function fixture(
		kind: (typeof kinds)[number],
		snapshot: Record<string, unknown> | null,
		options: { unchanged?: boolean; membershipStatus?: number; graphqlErrors?: boolean } = {},
	) {
		const rest = {
			id: 42,
			node_id: "feedback-node",
			body: "REST body must not be trusted after an edit",
			user: { login: "original-member" },
			...(kind === "review"
				? { submitted_at: createdAt }
				: { created_at: createdAt, updated_at: options.unchanged ? createdAt : editedAt }),
		};
		const fetch = vi.fn(async (url: string, init?: RequestInit) => {
			if (url.includes("/members/")) {
				return new Response(null, { status: options.membershipStatus ?? 204 });
			}
			if (url.endsWith("/graphql")) {
				expect(JSON.parse(String(init?.body)).variables.ids).toEqual(["feedback-node"]);
				return new Response(
					JSON.stringify(
						options.graphqlErrors
							? { errors: [{ message: "private API details" }] }
							: { data: { nodes: [snapshot] } },
					),
				);
			}
			const endpointKind = url.includes("/reviews?")
				? "review"
				: url.includes("/issues/")
					? "conversation"
					: "inline";
			return new Response(JSON.stringify(endpointKind === kind ? [rest] : []));
		});
		vi.stubGlobal("fetch", fetch);
		const client = testClient({
			apiBaseUrl: "https://api.github.com",
			allowedOrganization: "leitwerk-dev",
		});
		return {
			fetch,
			read: (includeEdits = false) =>
				client.listPullRequestFeedback("leitwerk-dev", "test", 1, undefined, includeEdits),
		};
	}
	function snapshot(kind: (typeof kinds)[number], overrides: Record<string, unknown> = {}) {
		return {
			id: "feedback-node",
			__typename: nodeTypes[kind],
			body: "Body from the same snapshot as the editor",
			author: { login: "original-member" },
			editor: { login: "latest-editor" },
			createdAt,
			submittedAt: createdAt,
			lastEditedAt: editedAt,
			...overrides,
		};
	}

	it.each(
		kinds,
	)("rejects %s feedback edited by a nonmember despite its member author", async (kind) => {
		const f = fixture(kind, snapshot(kind), { membershipStatus: 404 });
		expect(await f.read()).toEqual([]);
		expect(f.fetch).toHaveBeenCalledWith(
			expect.stringContaining("/members/latest-editor"),
			expect.anything(),
		);
	});

	it.each(
		kinds,
	)("keeps %s feedback edited by a member using the verified snapshot body", async (kind) => {
		const f = fixture(kind, snapshot(kind));
		expect(await f.read()).toEqual([
			{
				kind,
				id: 42,
				body: "Body from the same snapshot as the editor",
				author: "original-member",
				createdAt: editedAt,
			},
		]);
	});

	it("preserves unedited review summaries despite missing REST edit timestamps", async () => {
		const f = fixture("review", snapshot("review", { lastEditedAt: null, editor: null }));
		expect(await f.read()).toEqual([
			expect.objectContaining({
				kind: "review",
				createdAt,
				body: "Body from the same snapshot as the editor",
			}),
		]);
		expect(f.fetch.mock.calls.some(([url]) => url.includes("/members/"))).toBe(false);
	});

	it.each(kinds)("returns the verified edit timestamp for plan %s feedback", async (kind) => {
		const f = fixture(kind, snapshot(kind));
		expect(await f.read(true)).toMatchObject([{ kind, id: 42, createdAt, updatedAt: editedAt }]);
	});

	it.each([
		["https://api.github.com", "https://api.github.com/graphql"],
		["https://github.company.test/api/v3", "https://github.company.test/api/graphql"],
	])("reads comments and submitted reviews with REST base %s", async (apiBaseUrl, graphqlUrl) => {
		const signal = new AbortController().signal;
		const fetch = vi.fn(async (url: string, init?: RequestInit) => {
			if (url === graphqlUrl) {
				expect(init).toMatchObject({
					method: "POST",
					redirect: "error",
					signal,
					headers: { Authorization: "Bearer secret" },
				});
				return Response.json({ data: { nodes: [snapshot("review")] } });
			}
			const rest = `${apiBaseUrl}/repos/leitwerk-dev/test`;
			if (url.startsWith(`${rest}/issues/1/comments?`)) {
				return Response.json([
					{ id: 41, body: "Conversation", created_at: createdAt, user: { login: "reviewer" } },
				]);
			}
			if (url.startsWith(`${rest}/pulls/1/reviews?`)) {
				return Response.json([
					{
						id: 42,
						node_id: "feedback-node",
						state: "COMMENTED",
						body: "Submitted review",
						submitted_at: createdAt,
						user: { login: "reviewer" },
					},
				]);
			}
			if (url.startsWith(`${rest}/pulls/1/comments?`)) return Response.json([]);
			return new Response(null, { status: 404 });
		});
		vi.stubGlobal("fetch", fetch);
		await expect(
			testClient({ apiBaseUrl }).listPullRequestFeedback("leitwerk-dev", "test", 1, signal, true),
		).resolves.toMatchObject([
			{ kind: "conversation", id: 41, body: "Conversation" },
			{ kind: "review", id: 42, updatedAt: editedAt },
		]);
		expect(fetch.mock.calls.filter(([url]) => url === graphqlUrl)).toHaveLength(1);
	});

	it("reads unedited comments without a GraphQL request", async () => {
		const f = fixture("conversation", null, { unchanged: true });
		expect(await f.read()).toEqual([
			expect.objectContaining({
				kind: "conversation",
				createdAt,
				body: "REST body must not be trusted after an edit",
			}),
		]);
		expect(f.fetch.mock.calls.some(([url]) => url.endsWith("/graphql"))).toBe(false);
	});

	it.each([
		{ lastEditedAt: undefined },
		{ lastEditedAt: "invalid" },
		{ editor: null },
		{ submittedAt: null },
	])("skips review summaries with missing or invalid provenance: %j", async (overrides) => {
		expect(await fixture("review", snapshot("review", overrides)).read()).toEqual([]);
	});

	it("fails closed without exposing GraphQL error details", async () => {
		await expect(fixture("review", null, { graphqlErrors: true }).read()).rejects.toThrow(
			"GitHub feedback provenance lookup failed",
		);
	});

	it("fails closed when the latest editor's membership cannot be checked", async () => {
		await expect(
			fixture("review", snapshot("review"), { membershipStatus: 503 }).read(),
		).rejects.toThrow("GitHub membership check failed with 503");
	});
});
