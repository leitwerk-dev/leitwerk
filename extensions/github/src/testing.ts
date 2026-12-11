import { IntegrationHttpError } from "@leitwerk-dev/process-sdk";
import { LocalForgeStore, type LocalRepositorySeed } from "@leitwerk-dev/test-support/local-git";
import { actionableFeedback, authorizedTrigger } from "./authorization.js";
import type { GitHubClientLike, GitHubReviewClient } from "./capability.js";
import type {
	GitHubCheckSummary,
	GitHubFeedbackItem,
	GitHubIssue,
	GitHubLabelEvent,
	GitHubProfile,
	GitHubPullRequest,
	GitHubRelease,
} from "./client.js";
import { assertGitHubRepository } from "./client.js";
import type { GitHubPullRequestCommit, GitHubReviewComment } from "./review-api.js";

/** @public */
type LocalFeedback = GitHubFeedbackItem & {
	/** @internal */ reviewState?: string;
	/** @internal */ side?: GitHubReviewComment["side"];
	/** @internal */ in_reply_to_id?: number;
	/** @internal */ threadResolved?: boolean;
};

/** @public */
interface LocalGitHubRepository {
	/** @public */
	repository: ReturnType<LocalGitHubAdapter["newRepository"]>;
	/** @public */
	issues: GitHubIssue[];
	/** @public */
	pulls: GitHubPullRequest[];
	/** @public */
	comments: Record<string, Array<ReturnType<LocalGitHubAdapter["newComment"]>>>;
	/** @public */
	feedback: Record<string, LocalFeedback[]>;
	/** @public */
	checks: Record<string, GitHubCheckSummary>;
	/** @public */
	releases: GitHubRelease[];
	/** @public */
	assets: Record<string, string>;
	/** @public */
	labels: Array<{
		/** @internal */
		id: number;
		/** @internal */
		name: string;
	}>;
	/** @public */
	labelEvents: Record<string, GitHubLabelEvent[]>;
	/** @public */
	reactions: Record<
		string,
		Array<{
			/** @internal */
			id: number;
			/** @internal */
			content: string;
			/** @internal */
			user: {
				/** @internal */
				login: string;
			};
		}>
	>;
	/** @public */
	feedbackEditors: Record<string, string | null>;
}
/** @public */
export interface LocalGitHubState {
	/** @public */
	version: 1;
	/** @public */
	sequence: number;
	/** @public */
	repositories: LocalGitHubRepository[];
	/** @public */
	failAfterPullRequestWrite: boolean;
	/** @public */
	members: string[];
	/** @public */
	failAfterWrite: string | null;
}
/** @public */
interface LocalGitHubOptions {
	/** @public */
	root: string;
	/** @public */
	baseUrl: string;
	/** @internal */
	webBaseUrl?: () => string;
	/** @public */
	now?: () => number;
	/** @public */
	nextId?: () => number;
	/** @public */
	seeds?: LocalRepositorySeed[];
	/** @public */
	allowedOrganization?: string;
	/** @internal */ botLogin?: string;
	/** @internal */ reviewerOnly?: boolean;
}

/** Persistent local GitHub with actual commit ancestry and configurable release assets. @public */
export class LocalGitHubAdapter extends LocalForgeStore<LocalGitHubState, LocalGitHubOptions> {
	/** @public */
	constructor(options: LocalGitHubOptions) {
		super(options, "github.json", {
			version: 1,
			sequence: 0,
			repositories: [],
			failAfterPullRequestWrite: false,
			members: [],
			failAfterWrite: null,
		});
		this.state.members ??= [];
		this.state.failAfterWrite ??= null;
		for (const r of this.state.repositories) {
			r.labels ??= [];
			r.labelEvents ??= {};
			r.reactions ??= {};
			r.feedbackEditors ??= {};
			// Older github.json files predate the repository identity required by PR matching.
			const repository = { id: r.repository.id, full_name: r.repository.full_name };
			for (const pr of r.pulls) {
				if (pr.head.repo === undefined) pr.head.repo = repository;
				if (pr.base.repo === undefined) pr.base.repo = repository;
			}
		}
		for (const seed of options.seeds ?? []) this.seed(seed);
	}
	/** @public */
	repo(owner: string, name: string) {
		const repo = this.state.repositories.find(
			(r) => r.repository.full_name.toLowerCase() === `${owner}/${name}`.toLowerCase(),
		);
		if (!repo) throw new Error("Unknown local GitHub repository");
		return repo;
	}
	/** @public */
	seed(seed: LocalRepositorySeed) {
		const existing = this.state.repositories.find(
			(r) => r.repository.full_name === `${seed.owner}/${seed.name}`,
		);
		if (existing) return existing;
		const repo: LocalGitHubRepository = {
			repository: this.newRepository(seed),
			issues: [],
			pulls: [],
			comments: {},
			feedback: {},
			checks: {},
			releases: [],
			assets: {},
			labels: [],
			labelEvents: {},
			reactions: {},
			feedbackEditors: {},
		};
		this.state.repositories.push(repo);
		this.save();
		return repo;
	}
	/** @public */
	setChecks(repo: LocalGitHubRepository, summary: GitHubCheckSummary) {
		this.git.head(repo.repository.ssh_url, summary.headSha);
		repo.checks[summary.headSha] = structuredClone(summary);
		this.save();
	}
	/** @public */
	publishRelease(
		repo: LocalGitHubRepository,
		input: {
			/** @public */
			tag: string;
			/** @public */
			ref: string;
			/** @public */
			assets: Record<string, string>;
			/** @internal */
			draft?: boolean;
			/** @internal */
			prerelease?: boolean;
		},
	) {
		const commit = this.git.head(repo.repository.ssh_url, input.ref);
		this.git.run(repo.repository.ssh_url, ["check-ref-format", `refs/tags/${input.tag}`]);
		this.git.run(repo.repository.ssh_url, ["tag", "--", input.tag, commit]);
		const id = this.id();
		const release: GitHubRelease = {
			id,
			tag_name: input.tag,
			target_commitish: commit,
			draft: input.draft ?? false,
			prerelease: input.prerelease ?? false,
			html_url: `${this.options.baseUrl}/__local`,
			assets: Object.entries(input.assets).map(([name, contents]) => {
				const url = `${this.options.baseUrl}/__local/assets/${this.id()}`;
				repo.assets[url] = contents;
				return { name, url, browser_download_url: url };
			}),
		};
		repo.releases.unshift(release);
		this.save();
		return release;
	}
	/** @public */
	override newRepository(seed: LocalRepositorySeed) {
		return {
			...super.newRepository(seed),
			/** @public */
			archived: false,
			/** @public */
			has_issues: true,
		};
	}
	/** @public */
	setMembership(login: string, member: boolean) {
		this.state.members = this.state.members.filter(
			(value) => value.toLowerCase() !== login.toLowerCase(),
		);
		if (member) this.state.members.push(login);
		this.save();
	}
	/** @public */
	failNextResponse(
		operation:
			| "comment"
			| "reply"
			| "reaction"
			| "issue"
			| "label"
			| "create-issue"
			| "review"
			| "review-reply"
			| "review-resolve",
	) {
		this.state.failAfterWrite = operation;
		this.save();
	}
	private lostResponse(operation: string) {
		if (this.state.failAfterWrite !== operation) return;
		this.state.failAfterWrite = null;
		this.save();
		throw new Error(`Local GitHub: response lost after ${operation} write`);
	}
	/** @public */
	createIssue(
		repo: LocalGitHubRepository,
		input: {
			/** @public */
			title: string;
			/** @public */
			body?: string;
			/** @public */
			author?: string;
		},
	) {
		const number = this.id();
		const issue: GitHubIssue = {
			number,
			title: input.title,
			body: input.body ?? "",
			state: "open",
			html_url: `${this.webBaseUrl}/__local/github/receipts/${repo.repository.id}/${number}`,
			updated_at: this.timestamp(),
			user: { login: input.author ?? "developer" },
			labels: [],
		};
		repo.issues.push(issue);
		this.save();
		return issue;
	}
	/** @public */
	setIssueLabel(
		repo: LocalGitHubRepository,
		number: number,
		name: string,
		actor: string,
		present = true,
	) {
		const issue = repo.issues.find((value) => value.number === number);
		if (!issue) throw new Error("Unknown local GitHub issue");
		issue.labels = issue.labels.filter((label) => label.name !== name);
		if (present) issue.labels.push({ id: this.id(), name });
		const event: GitHubLabelEvent = {
			id: this.id(),
			event: present ? "labeled" : "unlabeled",
			label: { name },
			actor: { login: actor },
		};
		repo.labelEvents[number] ??= [];
		repo.labelEvents[number].push(event);
		issue.updated_at = this.timestamp();
		this.save();
		return event;
	}
	/** @public */
	editFeedback(
		repo: LocalGitHubRepository,
		number: number,
		kind: GitHubFeedbackItem["kind"],
		id: number,
		body: string,
		editor: string | null,
	) {
		const item = repo.feedback[number]?.find((value) => value.kind === kind && value.id === id);
		if (!item) throw new Error("Unknown local GitHub feedback");
		item.body = body;
		item.updatedAt = this.timestamp();
		repo.feedbackEditors[`${kind}:${id}`] = editor;
		this.save();
	}

	/** @public */
	client(): GitHubClientLike {
		return this.reviewClient();
	}

	/** @internal */
	reviewClient(): GitHubReviewClient {
		const profile: GitHubProfile = {
			apiBaseUrl: this.options.baseUrl,
			token: "",
			botLogin: this.options.botLogin ?? "leitwerk-bot",
			reviewerOnly: this.options.reviewerOnly === true,
			...(this.options.allowedOrganization
				? { allowedOrganization: this.options.allowedOrganization }
				: {}),
		};
		const repo = (owner: string, name: string) => {
			assertGitHubRepository(profile, owner, name);
			return this.repo(owner, name);
		};
		const pull = this.pullRequestClient(repo, "Unknown local GitHub pull request");
		const commits = (
			r: LocalGitHubRepository,
			pr: GitHubPullRequest,
		): GitHubPullRequestCommit[] => {
			const list = this.git.run(r.repository.ssh_url, [
				"rev-list",
				"--reverse",
				`${pr.base.sha}..${pr.head.sha}`,
			]);
			return list
				.trim()
				.split("\n")
				.filter(Boolean)
				.map((sha) => {
					const [parents, email, date, ...body] = this.git
						.run(r.repository.ssh_url, ["show", "-s", "--format=%P%x00%ae%x00%aI%x00%B", sha])
						.split("\0");
					return {
						sha,
						parents: parents
							.split(" ")
							.filter(Boolean)
							.map((sha) => ({ sha })),
						commit: { author: { email, date }, message: body.join("\0") },
					};
				});
		};
		const allowedRepos = () =>
			this.state.repositories
				.map(({ repository }) => repository)
				.filter(
					(r) =>
						!r.archived &&
						(!profile.allowedOrganization ||
							r.owner.login.toLowerCase() === profile.allowedOrganization.toLowerCase()),
				);
		function asReview({ id, body, author }: LocalFeedback, state: string) {
			return { id, body, user: { login: author }, state };
		}
		function asComment({ id, body, author, path, line, side, in_reply_to_id }: LocalFeedback) {
			if (!side || !path || line == null) return null;
			const node_id = `comment-${id}`;
			return { id, body, path, line, side, user: { login: author }, node_id, in_reply_to_id };
		}
		const saveReply = (
			r: LocalGitHubRepository,
			number: number,
			reply: Pick<LocalFeedback, "in_reply_to_id" | "body" | "path" | "line" | "side">,
		) => this.addFeedback(r, number, { ...reply, kind: "inline", author: profile.botLogin });
		const client: GitHubReviewClient = {
			getRepository: async (owner, name) => structuredClone(repo(owner, name).repository),
			listPullRequestRepositories: async () => structuredClone(allowedRepos()),
			searchPullRequests: async () => {
				throw new Error("Use a Search fixture for label discovery");
			},
			isRepositoryCollaborator: async (owner, name, login) => {
				repo(owner, name);
				return [owner, ...this.state.members].some(
					(member) => member.toLowerCase() === login.toLowerCase(),
				);
			},
			pullRequestMergeBase: async (owner, name, base, head) =>
				this.git.run(repo(owner, name).repository.ssh_url, ["merge-base", base, head]).trim(),
			listPullRequestCommits: async (owner, name, number) =>
				commits(repo(owner, name), await pull.getPullRequest(owner, name, number)),
			listPullRequestReviews: async (owner, name, number) =>
				(repo(owner, name).feedback[number] ?? []).flatMap((f) =>
					f.reviewState ? [asReview(f, f.reviewState)] : [],
				),
			listReviewComments: async (owner, name, number) =>
				(repo(owner, name).feedback[number] ?? [])
					.map(asComment)
					.filter((comment) => comment !== null),
			findOwnReviewThread: async (owner, name, number, rootId) => {
				const root = repo(owner, name).feedback[number]?.find(
					(f) =>
						!f.in_reply_to_id &&
						f.author.toLowerCase() === profile.botLogin.toLowerCase() &&
						asComment(f)?.node_id === rootId,
				);
				return root
					? {
							id: `thread-${root.id}`,
							isResolved: root.threadResolved === true,
							viewerCanResolve: true,
						}
					: null;
			},
			resolveReviewThread: async (threadId) => {
				for (const { feedback } of this.state.repositories) {
					const root = Object.values(feedback)
						.flat()
						.find(
							(f) =>
								!f.in_reply_to_id &&
								f.author.toLowerCase() === profile.botLogin.toLowerCase() &&
								asComment(f) &&
								`thread-${f.id}` === threadId,
						);
					if (!root) continue;
					root.threadResolved = true;
					this.save();
					this.lostResponse("review-resolve");
					return { id: threadId, isResolved: true };
				}
				throw new IntegrationHttpError(404, "Review thread not found");
			},
			createPullRequestReview: async (owner, name, number, input) => {
				const r = repo(owner, name);
				const pr = await client.getPullRequest(owner, name, number);
				if (pr.state !== "open") throw new IntegrationHttpError(422, "Pull request is closed");
				const state =
					input.event === "APPROVE"
						? "APPROVED"
						: input.event === "REQUEST_CHANGES"
							? "CHANGES_REQUESTED"
							: "COMMENTED";
				const review = this.addFeedback(r, number, {
					kind: "review",
					body: input.body,
					author: profile.botLogin,
					reviewState: state,
				});
				for (const comment of input.comments ?? [])
					this.addFeedback(r, number, { ...comment, kind: "inline", author: profile.botLogin });
				this.lostResponse("review");
				return asReview(review, state);
			},
			addReviewReply: async (owner, name, number, rootId, body) => {
				const r = repo(owner, name);
				const root = (await client.listReviewComments(owner, name, number)).find(
					({ id }) => id === rootId,
				);
				if (!root) throw new IntegrationHttpError(404, "Review comment not found");
				const { path, line, side } = root;
				const feedback = saveReply(r, number, { body, path, line, side, in_reply_to_id: rootId });
				this.lostResponse("review-reply");
				return asComment(feedback) as GitHubReviewComment;
			},
			profile,
			getRepositoryById: async (id) => {
				const found = this.state.repositories.find((entry) => entry.repository.id === id);
				if (!found) throw new IntegrationHttpError(404, "Unknown local GitHub repository");
				return structuredClone(
					repo(found.repository.owner.login, found.repository.name).repository,
				);
			},
			listIssues: async (owner, name) => structuredClone(repo(owner, name).issues),
			createIssue: async (owner, name, input) => {
				const issue = this.createIssue(repo(owner, name), input);
				issue.labels = input.labels.map((label) => ({ id: this.id(), name: label }));
				this.save();
				this.lostResponse("create-issue");
				return structuredClone(issue);
			},
			listRepositories: async () => structuredClone(allowedRepos().filter((r) => r.has_issues)),
			listOpenIssues: async (owner, name) =>
				structuredClone(repo(owner, name).issues.filter((i) => i.state === "open")),
			listIssueEvents: async (owner, name, number) =>
				structuredClone(repo(owner, name).labelEvents[number] ?? []),
			isOrganizationMember: async (login) =>
				!profile.allowedOrganization ||
				this.state.members.some((member) => member.toLowerCase() === login.toLowerCase()),
			authorizedTrigger: async (owner, name, number, trigger, done) =>
				authorizedTrigger(client, owner, name, number, trigger, done),
			resolveGitIdentity: async (name) => ({
				provider: "github",
				profile: name,
				login: profile.botLogin,
				name: "Sandbox Developer",
				email: "developer@sandbox.invalid",
			}),
			listLabels: async (owner, name) => structuredClone(repo(owner, name).labels),
			createLabel: async (owner, name, labelName) => {
				const r = repo(owner, name);
				let label = r.labels.find((value) => value.name === labelName);
				if (!label) {
					label = { id: this.id(), name: labelName };
					r.labels.push(label);
					this.save();
					this.lostResponse("label");
				}
				return structuredClone(label);
			},
			ensureLabel: async (owner, name, labelName) => {
				const label = repo(owner, name).labels.find((value) => value.name === labelName);
				return label ? structuredClone(label) : client.createLabel(owner, name, labelName);
			},
			setIssueLabel: async (owner, name, number, label, present) => {
				this.setIssueLabel(repo(owner, name), number, label, profile.botLogin, present);
				this.lostResponse("issue");
				return { name: label, present };
			},
			updateIssue: async (owner, name, number, patch) => {
				const issue = repo(owner, name).issues.find((i) => i.number === number);
				if (!issue) throw new Error("Unknown local GitHub issue");
				for (const key of ["title", "body", "state"] as const)
					if (typeof patch[key] === "string") issue[key] = patch[key];
				if (Array.isArray(patch.labels))
					issue.labels = patch.labels.map((value) => ({ id: this.id(), name: String(value) }));
				issue.updated_at = this.timestamp();
				this.save();
				this.lostResponse("issue");
				return structuredClone(issue);
			},
			listFeedbackReactions: async (owner, name, kind, id) =>
				structuredClone(repo(owner, name).reactions[`${kind}:${id}`] ?? []),
			addFeedbackReaction: async (owner, name, kind, id) => {
				if (!["conversation", "inline"].includes(kind))
					throw new Error("Reviews do not support reactions");
				const r = repo(owner, name);
				r.reactions[`${kind}:${id}`] ??= [];
				const reactions = r.reactions[`${kind}:${id}`];
				let reaction = reactions.find(
					(r) => r.content === "eyes" && r.user.login === profile.botLogin,
				);
				if (!reaction) {
					reaction = { id: this.id(), content: "eyes", user: { login: profile.botLogin } };
					reactions.push(reaction);
					this.save();
					this.lostResponse("reaction");
				}
				return structuredClone(reaction);
			},
			listFeedbackReplies: async (owner, name, number, kind) =>
				kind === "inline"
					? structuredClone(
							(repo(owner, name).feedback[number] ?? [])
								.filter((f) => f.kind === "inline")
								.map((f) => ({ ...f })),
						)
					: client.listIssueComments(owner, name, number),
			replyFeedback: async (owner, name, number, kind, id, body) => {
				if (kind !== "inline") return client.addIssueComment(owner, name, number, body);
				const value = saveReply(repo(owner, name), number, { body, in_reply_to_id: id });
				this.lostResponse("reply");
				return structuredClone(value);
			},
			listActionablePullRequestFeedback: async (
				owner,
				name,
				number,
				{ signal, sourceIssueNumber, includeEdits } = {},
			) =>
				actionableFeedback(
					client,
					await client.listPullRequestFeedback(owner, name, number, signal, includeEdits),
					sourceIssueNumber === undefined
						? undefined
						: (await client.getIssue(owner, name, sourceIssueNumber)).user.login,
				),
			getIssue: async (owner, name, number) => {
				const issue = repo(owner, name).issues.find((i) => i.number === number);
				if (!issue) throw new Error("Unknown local GitHub issue");
				return structuredClone(issue);
			},
			getCommit: async (owner, name, ref) => ({
				sha: this.git.head(repo(owner, name).repository.ssh_url, ref),
			}),
			getCommitTree: async (owner, name, sha) =>
				this.git
					.run(repo(owner, name).repository.ssh_url, ["ls-tree", "-rz", sha])
					.split("\0")
					.filter(Boolean)
					.map((entry) => {
						const separator = entry.indexOf("\t");
						const [mode, type, sha] = entry.slice(0, separator).split(" ");
						return { mode, type, sha, path: entry.slice(separator + 1) };
					}),
			isAncestor: async (owner, name, ancestor, descendant) =>
				this.git.isAncestor(repo(owner, name).repository.ssh_url, ancestor, descendant),
			listIssueComments: async (owner, name, number) =>
				structuredClone(repo(owner, name).comments[number] ?? []),
			addIssueComment: async (owner, name, number, body) => {
				const r = repo(owner, name);
				if (!r.pulls.some((p) => p.number === number) && !r.issues.some((i) => i.number === number))
					throw new Error("Unknown local GitHub issue or PR");
				const value = this.newComment(body);
				value.user.login = profile.botLogin;
				r.comments[number] ??= [];
				r.comments[number].push(value);
				this.save();
				this.lostResponse("comment");
				return structuredClone(value);
			},
			createPullRequest: async (owner, name, input) => {
				const r = repo(owner, name);
				const created = this.newPullRequest(r, input);
				const repository = { id: r.repository.id, full_name: r.repository.full_name };
				const pr = {
					...created,
					head: { ...created.head, repo: repository },
					base: { ...created.base, repo: repository },
					draft: false,
					user: { login: profile.botLogin },
					labels: [],
				};
				this.git.run(r.repository.ssh_url, [
					"update-ref",
					`refs/pull/${pr.number}/head`,
					pr.head.sha,
				]);
				r.pulls.push(pr);
				const fail = this.state.failAfterPullRequestWrite;
				this.state.failAfterPullRequestWrite = false;
				this.save();
				if (fail) throw new Error("Local GitHub: response lost after PR creation");
				return this.refresh(r, pr);
			},
			...pull,
			getPullRequest: async (owner, name, number) => {
				const pr = await pull.getPullRequest(owner, name, number);
				const r = repo(owner, name);
				if (pr.state === "open")
					this.git.run(r.repository.ssh_url, [
						"update-ref",
						`refs/pull/${pr.number}/head`,
						pr.head.sha,
					]);
				return { ...pr, draft: pr.draft ?? false, commits: pr.commits ?? commits(r, pr).length };
			},
			listPullRequestFeedback: async (owner, name, number, _signal, includeEdits = false) =>
				structuredClone([
					...(repo(owner, name).feedback[number] ?? [])
						.filter((item) => {
							if (!profile.allowedOrganization) return true;
							const editor = repo(owner, name).feedbackEditors[`${item.kind}:${item.id}`];
							return (
								editor === undefined ||
								(editor !== null &&
									this.state.members.some((m) => m.toLowerCase() === editor.toLowerCase()))
							);
						})
						.map(({ updatedAt, ...item }) => {
							if (!updatedAt) return item;
							if (includeEdits) return { ...item, updatedAt };
							return profile.allowedOrganization ? { ...item, createdAt: updatedAt } : item;
						}),
					...(repo(owner, name).comments[number] ?? []).map((c) => ({
						kind: "conversation" as const,
						id: c.id,
						body: c.body,
						author: c.user.login,
						createdAt: c.created_at,
					})),
				]),
			getCiDiagnostics: async (owner, name, number, headSha) => {
				const r = this.repo(owner, name);
				const pr = r.pulls.find((p) => p.number === number);
				if (!pr || this.git.head(r.repository.ssh_url, pr.head.ref) !== headSha)
					throw new Error("Stale CI diagnostics");
				return {
					headSha,
					checks: (r.checks[headSha]?.failed ?? []).map((check, i) => ({
						id: i + 1,
						name: check.name,
						output: { summary: check.name },
						annotations: [],
					})),
					jobs: [],
					truncated: false,
				};
			},
			getCheckSummary: async (owner, name, sha) =>
				structuredClone(
					repo(owner, name).checks[sha] ?? {
						headSha: sha,
						status: "pending",
						total: 0,
						failed: [],
					},
				),
			listReleases: async (owner, name) => structuredClone(repo(owner, name).releases),
			downloadReleaseAsset: async (asset) => {
				for (const r of this.state.repositories)
					if (r.assets[asset.url] !== undefined) return r.assets[asset.url];
				throw new Error("Unknown local GitHub release asset");
			},
		};
		return client;
	}
}
