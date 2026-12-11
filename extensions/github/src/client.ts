import { createHash } from "node:crypto";
import {
	type RepositoryIssue as GitHubIssue,
	normalizeRepositoryFeedback as normalize,
	type RepositoryFeedbackItem,
	RepositoryHttpClient,
} from "@leitwerk-dev/coding/repository-host";
import { asUnknownRecord } from "@leitwerk-dev/domain";
import { IntegrationHttpError } from "@leitwerk-dev/process-sdk";

import { actionableFeedback, authorizedTrigger } from "./authorization.js";
import type {
	GitHubPullRequest,
	GitHubPullRequestCommit,
	GitHubReview,
	GitHubReviewComment,
	GitHubReviewInput,
	GitHubReviewThread,
	GitHubReviewThreadResolution,
	GitHubSearchCursor,
	GitHubSearchPullRequest,
	GitHubTreeEntry,
} from "./review-api.js";

export type { GitHubIssue, GitHubPullRequest };

/** @internal */
export interface GitHubFeedbackItem extends RepositoryFeedbackItem {
	/** @internal */
	updatedAt?: string;
}

/** @internal */
interface GitHubFeedbackReadOptions {
	/** @internal */
	signal?: AbortSignal;
	/** @internal */
	sourceIssueNumber?: number;
	/** @internal */
	includeEdits?: boolean;
}

/** @internal */
export function githubFeedbackVersion(item: GitHubFeedbackItem): string {
	return createHash("sha256")
		.update(JSON.stringify([item.updatedAt, item.body]))
		.digest("hex");
}

/** @internal */
export function matchesGitHubPullRequest(
	pr: GitHubPullRequest,
	owner: string,
	repo: string,
	head: string,
	base: string,
): boolean {
	// A fork can reuse the expected head branch name. Match the repositories too.
	const source = pr.head.repo;
	const target = pr.base.repo;
	return (
		pr.head.ref === head &&
		pr.base.ref === base &&
		!!source &&
		!!target &&
		source.id === target.id &&
		target.full_name.toLowerCase() === `${owner}/${repo}`.toLowerCase()
	);
}

/** @internal */
export class GitHubRepositoryScopeError extends Error {}

/** @internal */
export class GitHubSearchThrottle extends Error {
	readonly status = 429;
	/** @internal */
	constructor(/** @internal */ readonly retryAfterMs: number) {
		super("GitHub Search rate limited");
	}
}

/** @internal */
export class GitHubThreadResolutionForbidden extends Error {}

/** @internal */
interface GitHubLabel {
	id: number;
	name: string;
}

/** @public */
export interface GitHubRepository {
	/** @internal */
	clone_url?: string;
	/** @internal */
	id?: number;
	name: string;
	/** @internal */
	full_name: string;
	owner: {
		/** @public */
		login: string;
	};
	ssh_url: string;
	default_branch: string;
	/** @internal */
	html_url: string;
	/** @internal */
	archived: boolean;
	/** @internal */
	has_issues: boolean;
}
/** @public */
export interface GitHubGitIdentity {
	/** @internal */
	provider: "github";
	/** @internal */
	profile: string;
	/** @internal */
	login: string;
	name: string;
	email: string;
}
/** @public */
export interface GitHubLabelEvent {
	/** @internal */
	id: number;
	/** @internal */
	event: string;
	/** @internal */
	created_at?: string;
	label?: {
		/** @public */
		name: string;
	};
	actor: {
		/** @public */
		login: string;
	} | null;
}

/** @internal */
export interface GitHubProfile {
	apiBaseUrl: string;
	token: string;
	botLogin: string;
	allowedOrganization?: string;
	reviewerOnly?: boolean;
}

/** @public */
export interface GitHubCheckSummary {
	headSha: string;
	status: "pending" | "success" | "failure";
	total: number;
	failed: Array<{
		/** @internal */
		name: string;
		/** @public */
		conclusion: string | null;
		/** @public */
		url: string | null;
	}>;
}

/** @public */
export interface GitHubRelease {
	/** @internal */
	id: number;
	tag_name: string;
	/** @internal */
	target_commitish: string;
	/** @internal */
	draft: boolean;
	/** @internal */
	prerelease: boolean;
	/** @internal */
	html_url: string;
	assets: Array<{
		/** @public */
		name: string;
		/** @public */
		url: string;
		/** @public */
		browser_download_url: string;
	}>;
}

/** @internal */
export function parseGitHubProfiles(value: unknown): Map<string, GitHubProfile> {
	const profiles = new Map<string, GitHubProfile>();
	for (const [name, raw] of Object.entries(
		asUnknownRecord(asUnknownRecord(value)?.profiles) ?? {},
	)) {
		const config = asUnknownRecord(raw) ?? {};
		const apiBaseUrl =
			typeof config.api_base_url === "string"
				? config.api_base_url.replace(/\/+$/, "")
				: "https://api.github.com";
		const token = typeof config.token === "string" ? config.token.trim() : "";
		const botLogin = typeof config.bot_login === "string" ? config.bot_login.trim() : "leitwerk";
		if (!/^https:\/\//.test(apiBaseUrl))
			throw new Error(`GitHub profile '${name}' requires an HTTPS api_base_url`);
		if (!token) throw new Error(`GitHub profile '${name}' requires a token`);
		if (!botLogin) throw new Error(`GitHub profile '${name}' requires bot_login`);
		const allowedOrganization = config.allowed_organization;
		if (
			allowedOrganization !== undefined &&
			(typeof allowedOrganization !== "string" || !/^[a-z0-9-]+$/i.test(allowedOrganization))
		) {
			throw new Error(`GitHub profile '${name}' requires a valid allowed_organization`);
		}
		if (config.reviewer_only !== undefined && typeof config.reviewer_only !== "boolean")
			throw new Error(`GitHub profile '${name}' requires a boolean reviewer_only`);
		profiles.set(name, {
			...(config.reviewer_only === true ? { reviewerOnly: true } : {}),
			apiBaseUrl,
			token,
			botLogin,
			...(typeof allowedOrganization === "string"
				? { allowedOrganization: allowedOrganization.toLowerCase() }
				: {}),
		});
	}
	for (const [name, profile] of profiles) {
		if (!profile.reviewerOnly) continue;
		for (const [otherName, other] of profiles) {
			if (
				otherName !== name &&
				(profile.token === other.token ||
					(profile.apiBaseUrl === other.apiBaseUrl &&
						profile.botLogin.toLowerCase() === other.botLogin.toLowerCase()))
			)
				throw new Error(
					`GitHub reviewer profile '${name}' must use a dedicated token and bot login`,
				);
		}
	}
	return profiles;
}

/** @internal */
export function assertGitHubRepository(profile: GitHubProfile, owner: string, repo: string): void {
	if (
		!/^[a-z0-9-]+$/i.test(owner) ||
		!/^[a-z0-9_.-]+$/i.test(repo) ||
		repo === "." ||
		repo === ".."
	) {
		throw new Error("Invalid GitHub repository");
	}
	if (
		profile.allowedOrganization &&
		owner.toLowerCase() !== profile.allowedOrganization.toLowerCase()
	) {
		throw new GitHubRepositoryScopeError(
			`GitHub project must belong to ${profile.allowedOrganization}`,
		);
	}
}

// A 403 without rate-limit evidence may be a permission or SSO failure.
async function rateLimited(response: Response) {
	return (
		response.status === 429 ||
		(response.status === 403 &&
			(response.headers.has("retry-after") ||
				response.headers.get("x-ratelimit-remaining") === "0" ||
				/\brate[ -]limit\b/i.test(await response.text())))
	);
}

/** @public */
export class GitHubClient extends RepositoryHttpClient {
	private readonly restPrefix: string;

	/** @internal */
	constructor(
		/** @internal */ readonly profile: GitHubProfile,
		/** @internal */ private readonly operationSignal?: AbortSignal,
	) {
		const apiBase = profile.apiBaseUrl.replace(/\/+$/, "");
		const restPrefix = apiBase.endsWith("/api/v3") ? "/api/v3" : "";
		super("GitHub", restPrefix ? apiBase.slice(0, -restPrefix.length) : apiBase, {
			Accept: "application/vnd.github+json",
			Authorization: `Bearer ${profile.token}`,
			"X-GitHub-Api-Version": "2022-11-28",
		});
		this.restPrefix = restPrefix;
	}

	private requestSignal(signal: AbortSignal) {
		this.operationSignal?.throwIfAborted();
		return this.operationSignal ? AbortSignal.any([this.operationSignal, signal]) : signal;
	}

	/** @internal */
	protected override rawResponse(path: string, init: RequestInit = {}): Promise<Response> {
		// GitHub Enterprise Server serves REST under /api/v3 and GraphQL at /api/graphql.
		const prefix = path === "/graphql" && this.restPrefix ? "/api" : this.restPrefix;
		return super.rawResponse(`${prefix}${path}`, {
			...init,
			redirect: "error",
			signal: this.requestSignal(init.signal ?? AbortSignal.timeout(30_000)),
		});
	}

	/** @internal */
	protected override response(path: string, init: RequestInit = {}): Promise<Response> {
		return this.profile.reviewerOnly && (init.method ?? "GET").toUpperCase() === "GET"
			? this.reviewResponse(path, init)
			: super.response(path, init);
	}

	/** @internal */
	protected override repositoryPath(owner: string, repo: string): string {
		assertGitHubRepository(this.profile, owner, repo);
		return super.repositoryPath(owner, repo);
	}

	/** @internal */
	async listRepositories() {
		return (await this.listPullRequestRepositories()).filter((repo) => repo.has_issues);
	}
	/** @internal */
	async listPullRequestRepositories() {
		return (
			await this.pages<GitHubRepository>(
				this.profile.allowedOrganization
					? `/orgs/${this.profile.allowedOrganization}/repos?type=all`
					: "/user/repos?affiliation=owner,collaborator,organization_member",
			)
		).filter(
			(repo) =>
				(!this.profile.allowedOrganization ||
					repo.owner.login.toLowerCase() === this.profile.allowedOrganization.toLowerCase()) &&
				!repo.archived,
		);
	}
	/** @internal */
	getRepository(owner: string, repo: string): Promise<GitHubRepository> {
		return this.request(this.repositoryPath(owner, repo));
	}
	/** @internal */
	async searchPullRequests(
		label: string,
		repositories: readonly string[] = [],
		cursor: GitHubSearchCursor = { chunk: 0, page: 1 },
	): Promise<{
		/** @internal */
		items: GitHubSearchPullRequest[];
		/** @internal */
		incomplete?: boolean;
		/** @internal */
		next?: GitHubSearchCursor;
	}> {
		const org = this.profile.allowedOrganization;
		const base = `is:pr is:open draft:false label:${JSON.stringify(label)}`;
		const queries: string[] = [];
		if (org) {
			queries.push(`${base} org:${org}`);
		} else {
			let current = base;
			for (const repo of repositories) {
				const qualifier = ` repo:${repo}`;
				if (current !== base && current.length + qualifier.length > 256) {
					queries.push(current);
					current = `${base}${qualifier}`;
				} else {
					current += qualifier;
				}
			}
			if (current !== base) queries.push(current);
		}
		const q = queries[cursor.chunk];
		if (!q) return { items: [] };
		const page = String(cursor.page);
		const path = `/search/issues?${new URLSearchParams({ q, per_page: "100", page })}`;
		const response = await this.rawResponse(path);
		if (await rateLimited(response)) {
			const retry = Number(response.headers.get("retry-after")) * 1000;
			const reset =
				response.headers.get("x-ratelimit-remaining") === "0"
					? Number(response.headers.get("x-ratelimit-reset")) * 1000 - Date.now()
					: 0;
			throw new GitHubSearchThrottle(Math.max(retry || 0, reset || 0, 60_000));
		}
		if (!response.ok)
			throw new IntegrationHttpError(
				response.status,
				`GitHub Search failed with ${response.status}`,
			);
		const { items, incomplete_results } = (await response.json()) as {
			items: GitHubSearchPullRequest[];
			incomplete_results?: boolean;
		};
		if (incomplete_results) return { items, incomplete: true };
		const next =
			items.length === 100 && cursor.page < 10
				? { chunk: cursor.chunk, page: cursor.page + 1 }
				: queries[cursor.chunk + 1]
					? { chunk: cursor.chunk + 1, page: 1 }
					: undefined;
		return { items, next };
	}
	/** @internal */
	async isRepositoryCollaborator(owner: string, repo: string, login: string, signal?: AbortSignal) {
		if (owner.toLowerCase() === login.toLowerCase()) return true;
		if (!/^[a-z0-9_-]+$/i.test(login)) return false;
		try {
			return (
				(
					await this.response(
						`${this.repositoryPath(owner, repo)}/collaborators/${encodeURIComponent(login)}`,
						{ signal },
					)
				).status === 204
			);
		} catch (error) {
			if (error instanceof IntegrationHttpError && error.status === 404) return false;
			throw error;
		}
	}
	/** @public */
	override getPullRequest(owner: string, repo: string, number: number, signal?: AbortSignal) {
		return this.request<GitHubPullRequest>(`${this.repositoryPath(owner, repo)}/pulls/${number}`, {
			signal,
		});
	}
	/** @internal */
	listPullRequestCommits(owner: string, repo: string, number: number, signal?: AbortSignal) {
		return this.pages<GitHubPullRequestCommit>(
			`${this.repositoryPath(owner, repo)}/pulls/${number}/commits`,
			signal,
		);
	}
	/** @internal */
	async pullRequestMergeBase(
		owner: string,
		repo: string,
		base: string,
		head: string,
		signal?: AbortSignal,
	) {
		return (await this.compare(owner, repo, base, head, signal)).merge_base_commit.sha;
	}
	/** @internal */
	listPullRequestReviews(owner: string, repo: string, number: number, signal?: AbortSignal) {
		return this.reviewReceiptPages<GitHubReview & Record<string, unknown>>(
			`${this.repositoryPath(owner, repo)}/pulls/${number}/reviews`,
			signal,
		);
	}
	/** @internal */
	async createPullRequestReview(
		owner: string,
		repo: string,
		number: number,
		input: GitHubReviewInput,
		signal?: AbortSignal,
	): Promise<GitHubReview> {
		return this.reviewWrite<GitHubReview>(
			`${this.repositoryPath(owner, repo)}/pulls/${number}/reviews`,
			input,
			signal,
		);
	}
	/** @internal */
	listReviewComments(owner: string, repo: string, number: number, signal?: AbortSignal) {
		return this.reviewReceiptPages<GitHubReviewComment & Record<string, unknown>>(
			`${this.repositoryPath(owner, repo)}/pulls/${number}/comments`,
			signal,
		);
	}
	/** @internal */
	async findOwnReviewThread(
		owner: string,
		repo: string,
		number: number,
		rootCommentId: string,
		signal?: AbortSignal,
	): Promise<GitHubReviewThread | null> {
		assertGitHubRepository(this.profile, owner, repo);
		type Thread = GitHubReviewThread & {
			comments: { nodes: Array<{ id: string; author: { login: string } | null } | null> };
		};
		type ThreadPage = {
			nodes: Array<Thread | null>;
			pageInfo: { hasNextPage: boolean; endCursor: string | null };
		};
		type ThreadQuery = { repository: { pullRequest: { reviewThreads: ThreadPage } | null } | null };
		let cursor: string | null = null;
		for (;;) {
			const data: ThreadQuery = await this.reviewThreadGraphQL<ThreadQuery>(
				`query LeitwerkReviewThreads($owner: String!, $repo: String!, $number: Int!, $cursor: String) {
					repository(owner: $owner, name: $repo) {
						pullRequest(number: $number) {
							reviewThreads(first: 100, after: $cursor) {
								pageInfo { hasNextPage endCursor }
								nodes { id isResolved viewerCanResolve comments(first: 1) { nodes { id author { login } } } }
							}
						}
					}
				}`,
				{ owner, repo, number, cursor },
				signal,
			);
			const page = data.repository?.pullRequest?.reviewThreads;
			if (!page) return null;
			for (const thread of page.nodes) {
				const root = thread?.comments.nodes[0];
				if (
					thread &&
					root?.id === rootCommentId &&
					root.author?.login.toLowerCase() === this.profile.botLogin.toLowerCase()
				)
					return {
						id: thread.id,
						isResolved: thread.isResolved,
						viewerCanResolve: thread.viewerCanResolve,
					};
			}
			if (!page.pageInfo.hasNextPage) return null;
			const nextCursor: string | null = page.pageInfo.endCursor;
			if (!nextCursor || cursor === nextCursor)
				throw new Error("Invalid GitHub review thread cursor");
			cursor = nextCursor;
		}
	}

	/** @internal */
	async resolveReviewThread(
		threadId: string,
		signal?: AbortSignal,
	): Promise<GitHubReviewThreadResolution> {
		const data = await this.reviewThreadGraphQL<{
			resolveReviewThread: { thread: GitHubReviewThreadResolution | null } | null;
		}>(
			`mutation LeitwerkResolveReviewThread($threadId: ID!) {
				resolveReviewThread(input: { threadId: $threadId }) { thread { id isResolved } }
			}`,
			{ threadId },
			signal,
		);
		const thread = data.resolveReviewThread?.thread;
		if (thread?.id !== threadId || !thread.isResolved)
			throw new Error("GitHub did not confirm review thread resolution");
		return thread;
	}

	private async reviewReceiptPages<T>(path: string, signal?: AbortSignal): Promise<T[]> {
		const results: T[] = [];
		const pageSize = 100;
		for (let page = 1; ; page++) {
			const batch = await this.reviewRequest<T[]>(`${path}?per_page=${pageSize}&page=${page}`, {
				signal,
			});
			results.push(...batch);
			if (batch.length < pageSize) return results;
		}
	}

	private reviewWrite<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> {
		return this.reviewRequest<T>(path, { method: "POST", body: JSON.stringify(body), signal });
	}

	private async reviewRequest<T>(path: string, init: RequestInit): Promise<T> {
		return (await this.reviewResponse(path, init)).json();
	}

	private async reviewResponse(path: string, init: RequestInit): Promise<Response> {
		const response = await this.rawResponse(path, init);
		if (response.ok) return response;
		const status = (await rateLimited(response)) ? 429 : response.status;
		throw new IntegrationHttpError(status, `GitHub review request failed with HTTP ${status}`);
	}

	private async reviewThreadGraphQL<T>(
		query: string,
		variables: Record<string, unknown>,
		signal?: AbortSignal,
	): Promise<T> {
		const response = await this.reviewWrite<{
			data?: T;
			errors?: Array<{ type?: string; extensions?: { code?: string } }>;
		}>("/graphql", { query, variables }, signal);
		const codes = (response.errors ?? []).flatMap(({ type, extensions }) =>
			[type, extensions?.code].filter((code): code is string => typeof code === "string"),
		);
		if (codes.includes("RATE_LIMITED"))
			throw new IntegrationHttpError(429, "GitHub GraphQL rate limit exceeded");
		if (codes.includes("FORBIDDEN") || codes.includes("UNAUTHORIZED"))
			throw new GitHubThreadResolutionForbidden("GitHub review thread access is forbidden");
		if (response.errors?.length || !response.data)
			throw new Error("GitHub review thread operation failed");
		return response.data;
	}

	/** @internal */
	addReviewReply(
		owner: string,
		repo: string,
		number: number,
		commentId: number,
		body: string,
		signal?: AbortSignal,
	) {
		return this.reviewWrite<GitHubReviewComment>(
			`${this.repositoryPath(owner, repo)}/pulls/${number}/comments/${commentId}/replies`,
			{ body },
			signal,
		);
	}
	/** @internal */
	listOpenIssues(owner: string, repo: string) {
		return this.listIssues(owner, repo, undefined, "open");
	}
	/** @internal */
	async getRepositoryById(id: number, signal?: AbortSignal): Promise<GitHubRepository> {
		const repository = await this.request<GitHubRepository>(`/repositories/${id}`, { signal });
		assertGitHubRepository(this.profile, repository.owner.login, repository.name);
		return repository;
	}
	/** @internal */
	async listIssues(
		owner: string,
		repo: string,
		signal?: AbortSignal,
		state: "open" | "all" = "all",
	): Promise<GitHubIssue[]> {
		const issues = await this.pages<GitHubIssue & { pull_request?: unknown }>(
			`${this.repositoryPath(owner, repo)}/issues?state=${state}`,
			signal,
		);
		return issues.filter((issue) => !issue.pull_request);
	}
	/** @internal */
	createIssue(
		owner: string,
		repo: string,
		input: {
			/** @internal */ title: string;
			/** @internal */ body: string;
			/** @internal */ labels: string[];
		},
		signal?: AbortSignal,
	): Promise<GitHubIssue> {
		return this.writeJson(`${this.repositoryPath(owner, repo)}/issues`, "POST", input, signal);
	}
	/** @internal */
	listIssueEvents(owner: string, repo: string, number: number) {
		return this.pages<GitHubLabelEvent>(
			`${this.repositoryPath(owner, repo)}/issues/${number}/events`,
		);
	}
	/** @internal */
	async isOrganizationMember(login: string, signal?: AbortSignal): Promise<boolean> {
		if (!this.profile.allowedOrganization) return true;
		if (!/^[a-z0-9_-]+$/i.test(login)) return false;
		try {
			const response = await this.response(
				`/orgs/${this.profile.allowedOrganization}/members/${encodeURIComponent(login)}`,
				{ signal },
			);
			return response.status === 204;
		} catch (error) {
			if (error instanceof IntegrationHttpError) {
				if (error.status === 404) return false;
				throw new IntegrationHttpError(
					error.status,
					`GitHub membership check failed with ${error.status}`,
				);
			}
			throw error;
		}
	}
	/** @internal */
	async authorizedTrigger(
		owner: string,
		repo: string,
		number: number,
		trigger: string,
		done: string,
	) {
		return authorizedTrigger(this, owner, repo, number, trigger, done);
	}
	/** @public */
	async resolveGitIdentity(profile: string): Promise<GitHubGitIdentity> {
		const user = await this.request<{ login: string; name: string | null; id: number }>("/user");
		if (user.login !== this.profile.botLogin)
			throw new Error("GitHub authenticated user does not match bot_login");
		return {
			provider: "github",
			profile,
			login: user.login,
			name: user.name || user.login,
			email: `${user.id}+${user.login}@users.noreply.github.com`,
		};
	}
	/** @public */
	updateIssue(owner: string, repo: string, number: number, patch: Record<string, unknown>) {
		return this.request<GitHubIssue>(`${this.repositoryPath(owner, repo)}/issues/${number}`, {
			method: "PATCH",
			body: JSON.stringify(patch),
		});
	}
	/** @internal */
	async setIssueLabel(
		owner: string,
		repo: string,
		number: number,
		label: string,
		present: boolean,
	): Promise<{
		/** @internal */
		name: string;
		/** @internal */
		present: boolean;
	}> {
		const path = `${this.repositoryPath(owner, repo)}/issues/${number}/labels`;
		if (present) {
			const labels = await this.writeJson<GitHubLabel[]>(path, "POST", { labels: [label] });
			if (!labels.some(({ name }) => name === label))
				throw new Error("GitHub did not apply the issue label");
		} else {
			await this.response(`${path}/${encodeURIComponent(label)}`, { method: "DELETE" });
		}
		return { name: label, present };
	}
	/** @internal */
	listLabels(owner: string, repo: string, signal?: AbortSignal) {
		return this.pages<GitHubLabel>(`${this.repositoryPath(owner, repo)}/labels`, signal);
	}
	/** @internal */
	createLabel(owner: string, repo: string, name: string, signal?: AbortSignal) {
		return this.request<GitHubLabel>(`${this.repositoryPath(owner, repo)}/labels`, {
			method: "POST",
			body: JSON.stringify({ name, color: "238636" }),
			signal,
		});
	}
	/** @internal */
	async ensureLabel(owner: string, repo: string, name: string) {
		const labels = await this.listLabels(owner, repo);
		return labels.find((label) => label.name === name) ?? this.createLabel(owner, repo, name);
	}
	/** @internal */
	addFeedbackReaction(owner: string, repo: string, kind: string, id: number) {
		const segment = kind === "inline" ? "pulls/comments" : "issues/comments";
		return this.request(`${this.repositoryPath(owner, repo)}/${segment}/${id}/reactions`, {
			method: "POST",
			body: JSON.stringify({ content: "eyes" }),
		});
	}
	/** @internal */
	async replyFeedback(
		owner: string,
		repo: string,
		pr: number,
		kind: string,
		id: number,
		body: string,
	) {
		if (kind === "inline") return this.addReviewReply(owner, repo, pr, id, body);
		return this.addIssueComment(owner, repo, pr, body);
	}

	/** @internal */
	getCommit(owner: string, repo: string, ref: string) {
		return this.request<{
			/** @internal */
			sha: string;
		}>(`${this.repositoryPath(owner, repo)}/commits/${encodeURIComponent(ref)}`);
	}

	/** @internal */
	async getCommitTree(owner: string, repo: string, sha: string, signal?: AbortSignal) {
		const path = this.repositoryPath(owner, repo);
		const { tree } = await this.request<{ tree: { sha: string } }>(
			`${path}/git/commits/${encodeURIComponent(sha)}`,
			{ signal },
		);
		const result = await this.request<{ tree: GitHubTreeEntry[]; truncated: boolean }>(
			`${path}/git/trees/${encodeURIComponent(tree.sha)}?recursive=1`,
			{ signal },
		);
		return result.truncated ? null : result.tree;
	}

	private compare(owner: string, repo: string, base: string, head: string, signal?: AbortSignal) {
		return this.request<{ status: string; merge_base_commit: { sha: string } }>(
			`${this.repositoryPath(owner, repo)}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}?per_page=1`,
			{ signal },
		);
	}

	/** @public */
	async isAncestor(
		owner: string,
		repo: string,
		ancestor: string,
		descendant: string,
		signal?: AbortSignal,
	) {
		const { status } = await this.compare(owner, repo, ancestor, descendant, signal);
		return status === "identical" || status === "ahead";
	}

	/** @public */
	async listPullRequestFeedback(
		owner: string,
		repo: string,
		number: number,
		signal?: AbortSignal,
		includeEdits = false,
	): Promise<GitHubFeedbackItem[]> {
		const [conversation, reviews, inline] = await Promise.all([
			this.listIssueComments(owner, repo, number, signal),
			this.listPullRequestReviews(owner, repo, number, signal),
			this.listReviewComments(owner, repo, number, signal),
		]);

		const candidates = [
			...conversation.map((item) => ({ kind: "conversation" as const, item })),
			...reviews.map((item) => ({ kind: "review" as const, item })),
			...inline.map((item) => ({ kind: "inline" as const, item })),
		];
		const feedback: GitHubFeedbackItem[] = [];
		const needsProvenance: { kind: GitHubFeedbackItem["kind"]; item: Record<string, unknown> }[] =
			[];
		for (const candidate of candidates) {
			const { kind } = candidate;
			const item: Record<string, unknown> = candidate.item;
			if (kind === "review" && item.state === "PENDING") continue;
			const normalized = normalize(kind, item);
			if (!normalized) continue;
			const createdAt = typeof item.created_at === "string" ? Date.parse(item.created_at) : NaN;
			const updatedAt = typeof item.updated_at === "string" ? Date.parse(item.updated_at) : NaN;
			if (
				(!this.profile.allowedOrganization && !(includeEdits && kind === "review")) ||
				(kind !== "review" && Number.isFinite(createdAt) && createdAt === updatedAt)
			) {
				if (includeEdits && typeof item.updated_at === "string" && updatedAt > createdAt)
					feedback.push({ ...normalized, updatedAt: item.updated_at });
				else feedback.push(normalized);
			} else if (typeof item.node_id === "string" && item.node_id) {
				// REST attributes edited bodies to their original author. Reviews also
				// omit edit timestamps, so obtain the body and latest editor together.
				needsProvenance.push({ kind, item });
			}
		}
		for (let offset = 0; offset < needsProvenance.length; offset += 100) {
			const batch = needsProvenance.slice(offset, offset + 100);
			const response = await this.request<{
				data?: { nodes?: Array<Record<string, unknown> | null> };
				errors?: unknown[];
			}>("/graphql", {
				method: "POST",
				signal,
				body: JSON.stringify({
					query: `query LeitwerkFeedbackProvenance($ids: [ID!]!) {
						nodes(ids: $ids) {
							id __typename
							... on IssueComment { body createdAt lastEditedAt author { login } editor { login } }
							... on PullRequestReview { body createdAt submittedAt lastEditedAt author { login } editor { login } }
							... on PullRequestReviewComment { body createdAt lastEditedAt author { login } editor { login } path line }
						}
					}`,
					variables: { ids: batch.map(({ item }) => item.node_id) },
				}),
			});
			if (response.errors?.length || !Array.isArray(response.data?.nodes)) {
				throw new Error("GitHub feedback provenance lookup failed");
			}
			const snapshots = new Map(
				response.data.nodes.filter((node) => node !== null).map((node) => [node.id, node]),
			);
			for (const { kind, item } of batch) {
				const snapshot = snapshots.get(item.node_id);
				const expectedType = {
					conversation: "IssueComment",
					review: "PullRequestReview",
					inline: "PullRequestReviewComment",
				}[kind];
				if (!snapshot || snapshot.__typename !== expectedType) continue;
				const publishedAt = kind === "review" ? snapshot.submittedAt : snapshot.createdAt;
				if (typeof publishedAt !== "string" || !Number.isFinite(Date.parse(publishedAt))) continue;
				const editedAt = snapshot.lastEditedAt;
				if (editedAt !== null) {
					if (typeof editedAt !== "string" || !Number.isFinite(Date.parse(editedAt))) continue;
					const editor = asUnknownRecord(snapshot.editor)?.login;
					if (typeof editor !== "string" || !(await this.isOrganizationMember(editor))) continue;
				}
				const normalized = normalize(kind, {
					...snapshot,
					id: item.id,
					user: snapshot.author,
					created_at: includeEdits ? publishedAt : (editedAt ?? publishedAt),
				});
				if (normalized)
					feedback.push(
						includeEdits && typeof editedAt === "string"
							? { ...normalized, updatedAt: editedAt }
							: normalized,
					);
			}
		}
		return feedback;
	}

	/** @public */
	async getCheckSummary(owner: string, repo: string, headSha: string): Promise<GitHubCheckSummary> {
		const runs: Array<Record<string, unknown>> = [];
		for (let page = 1; ; page++) {
			const response = await this.request<{ check_runs: Array<Record<string, unknown>> }>(
				`${this.repositoryPath(owner, repo)}/commits/${headSha}/check-runs?per_page=100&page=${page}`,
			);
			runs.push(...response.check_runs);
			if (response.check_runs.length < 100) break;
		}
		const terminalSuccess = new Set(["success", "neutral", "skipped"]);
		const failed = runs
			.filter((run) => run.status === "completed" && !terminalSuccess.has(String(run.conclusion)))
			.map((run) => ({
				name: String(run.name ?? "unknown"),
				conclusion: typeof run.conclusion === "string" ? run.conclusion : null,
				url: typeof run.html_url === "string" ? run.html_url : null,
			}));
		const pending = runs.some((run) => run.status !== "completed");
		return {
			headSha,
			status: failed.length ? "failure" : pending || !runs.length ? "pending" : "success",
			total: runs.length,
			failed,
		};
	}

	/** Human feedback checked against current membership; delivery receipts use raw reads. */
	/** @internal */
	async listActionablePullRequestFeedback(
		owner: string,
		repo: string,
		number: number,
		{ signal, sourceIssueNumber, includeEdits = false }: GitHubFeedbackReadOptions = {},
	) {
		const issueAuthor =
			sourceIssueNumber === undefined
				? undefined
				: (await this.getIssue(owner, repo, sourceIssueNumber, signal)).user.login;
		return actionableFeedback(
			this,
			await this.listPullRequestFeedback(owner, repo, number, signal, includeEdits),
			issueAuthor,
		);
	}

	/** @internal */
	listFeedbackReplies(owner: string, repo: string, pr: number, kind: string) {
		return kind === "inline"
			? this.listReviewComments(owner, repo, pr)
			: this.listIssueComments(owner, repo, pr);
	}

	/** @internal */
	listFeedbackReactions(owner: string, repo: string, kind: string, id: number) {
		if (kind !== "inline" && kind !== "conversation")
			throw new Error("Reviews do not support reactions");
		const segment = kind === "inline" ? "pulls/comments" : "issues/comments";
		return this.pages<{
			/** @internal */
			id: number;
			/** @internal */
			content: string;
			/** @internal */
			user: {
				/** @internal */
				login: string;
			};
		}>(`${this.repositoryPath(owner, repo)}/${segment}/${id}/reactions`);
	}

	/** @public */
	async getCiDiagnostics(
		owner: string,
		repo: string,
		pullRequestNumber: number,
		headSha: string,
		signal?: AbortSignal,
	) {
		const pr = await this.getPullRequest(owner, repo, pullRequestNumber, signal);
		if (pr.state !== "open" || pr.merged || pr.head.sha !== headSha)
			throw new Error("CI diagnostics target a stale pull request revision");
		const prefix = this.repositoryPath(owner, repo);
		const checks: Array<{
			/** @internal */
			id: number;
			name: string;
			conclusion: string | null;
			/** @public */
			output?: {
				/** @public */
				title?: string;
				/** @public */
				summary?: string;
				/** @public */
				text?: string;
			};
		}> = [];
		for (let page = 1; ; page++) {
			const batch = await this.request<{ check_runs: typeof checks }>(
				`${prefix}/commits/${encodeURIComponent(headSha)}/check-runs?filter=latest&per_page=100&page=${page}`,
				{ signal },
			);
			checks.push(...batch.check_runs);
			if (batch.check_runs.length < 100) break;
		}
		const failed = checks.filter(
			(c) => c.conclusion && !["success", "neutral", "skipped"].includes(c.conclusion),
		);
		const annotations = await Promise.all(
			failed.slice(0, 10).map(async (check) => ({
				/** @public */
				id: check.id,
				/** @public */
				name: check.name,
				/** @public */
				output: check.output,
				/** @public */
				annotations: (
					await this.pages<unknown>(`${prefix}/check-runs/${check.id}/annotations`, signal)
				).slice(0, 100),
			})),
		);
		const jobs: Array<{
			/** @public */
			id: number;
			/** @public */
			name: string;
			/** @public */
			html_url: string;
			/** @public */
			log: {
				/** @public */
				text: string;
				/** @public */
				truncated: boolean;
			};
		}> = [];
		for (let page = 1; jobs.length < 10; page++) {
			const runs = await this.request<{
				workflow_runs: Array<{
					id: number;
					head_sha: string;
					head_branch: string;
					conclusion: string | null;
				}>;
			}>(
				`${prefix}/actions/runs?head_sha=${encodeURIComponent(headSha)}&per_page=100&page=${page}`,
				{ signal },
			);
			for (const run of runs.workflow_runs) {
				if (
					run.head_sha !== headSha ||
					run.head_branch !== pr.head.ref ||
					!run.conclusion ||
					["success", "neutral", "skipped"].includes(run.conclusion)
				)
					continue;
				for (let jobPage = 1; jobs.length < 10; jobPage++) {
					const batch = await this.request<{
						jobs: Array<{ id: number; name: string; html_url: string; conclusion: string | null }>;
					}>(`${prefix}/actions/runs/${run.id}/jobs?filter=latest&per_page=100&page=${jobPage}`, {
						signal,
					});
					for (const job of batch.jobs) {
						if (
							!job.conclusion ||
							["success", "neutral", "skipped"].includes(job.conclusion) ||
							jobs.length >= 10
						)
							continue;
						jobs.push({
							id: job.id,
							name: job.name,
							html_url: job.html_url,
							log: await this.readJobLog(owner, repo, job.id, signal),
						});
					}
					if (batch.jobs.length < 100) break;
				}
			}
			if (runs.workflow_runs.length < 100) break;
		}
		const refreshed = await this.getPullRequest(owner, repo, pullRequestNumber, signal);
		if (refreshed.head.sha !== headSha || refreshed.state !== "open" || refreshed.merged)
			throw new Error("CI diagnostics were superseded");
		return {
			/** @public */
			headSha,
			/** @public */
			checks: annotations,
			/** @public */
			jobs,
			/** @public */
			truncated: failed.length > 10 || jobs.length >= 10,
		};
	}
	private async readJobLog(
		owner: string,
		repo: string,
		job: number,
		signal?: AbortSignal,
	): Promise<{ text: string; truncated: boolean }> {
		const deadline = AbortSignal.timeout(30_000);
		const timeout = this.requestSignal(signal ? AbortSignal.any([signal, deadline]) : deadline);
		let response = await fetch(
			`${this.profile.apiBaseUrl}${this.repositoryPath(owner, repo)}/actions/jobs/${job}/logs`,
			{
				headers: {
					Authorization: `Bearer ${this.profile.token}`,
					Accept: "application/vnd.github+json",
				},
				redirect: "manual",
				signal: timeout,
			},
		);
		if (response.status === 302) {
			const location = new URL(response.headers.get("location") ?? "");
			if (location.protocol !== "https:" || location.username || location.password)
				throw new Error("Invalid GitHub log download URL");
			await response.body?.cancel();
			timeout.throwIfAborted();
			// Signed storage URLs must never receive the GitHub credential.
			response = await fetch(location, { redirect: "error", signal: timeout });
		}
		if (!response.ok) throw new IntegrationHttpError(response.status, "GitHub job log unavailable");
		const reader = response.body?.getReader();
		if (!reader) return { text: "", truncated: false };
		const chunks: Uint8Array[] = [];
		let bytes = 0;
		let truncated = false;
		try {
			for (;;) {
				const next = await reader.read();
				if (next.done) break;
				const part = next.value.slice(0, 65536 - bytes);
				chunks.push(part);
				bytes += part.length;
				if (bytes === 65536) {
					truncated = true;
					break;
				}
			}
		} finally {
			await reader.cancel();
		}
		return { text: Buffer.concat(chunks).toString("utf8"), truncated };
	}

	/** @internal */
	listReleases(owner: string, repo: string) {
		return this.pages<GitHubRelease>(`${this.repositoryPath(owner, repo)}/releases`);
	}

	/** @public */
	downloadReleaseAsset(asset: GitHubRelease["assets"][number]): Promise<string> {
		const url = new URL(asset.url);
		if (`${url.protocol}//${url.host}` !== this.profile.apiBaseUrl)
			throw new Error("GitHub release asset URL does not match the configured API origin");
		return this.response(`${url.pathname}${url.search}`, {
			headers: { Accept: "application/octet-stream" },
		}).then((response) => response.text());
	}
}
