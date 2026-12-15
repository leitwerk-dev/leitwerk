import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type {
	GitLabClientLike,
	GitLabDiff,
	GitLabFeedback,
	GitLabIssue,
	GitLabLabelEvent,
	GitLabMergeRequest,
	GitLabNote,
	GitLabNoteReaction,
	GitLabPipeline,
	GitLabProject,
} from "./client.js";
import { GitLabError } from "./client.js";

export { GITLAB_MR_KIND } from "./external.js";
export { createGitLabMaintenance } from "./maintenance.js";
export { setupGitLabIntegration } from "./setup.js";

/** @public */
interface LocalState {
	/** @public */
	issues?: GitLabIssue[];
	/** @public */
	issueNotes?: Record<string, GitLabNote[]>;
	/** @public */
	labels?: Record<string, string[]>;
	/** @internal */
	labelEvents?: Record<string, GitLabLabelEvent[]>;
	/** @internal */
	projects: GitLabProject[];
	/** @internal */
	mrs: GitLabMergeRequest[];
	/** @internal */
	pipelines: GitLabPipeline[];
	/** @public */
	notes: Record<string, GitLabNote[]>;
	/** @internal */
	diffs: Record<string, GitLabDiff[]>;
	/** @public */
	feedback?: Record<string, GitLabFeedback[]>;
	/** @public */
	discussionNotes?: Record<string, GitLabNote[]>;
	/** @internal */
	discussionResolved?: Record<string, boolean>;
	/** @public */
	reactions?: Record<string, GitLabNoteReaction[]>;
	/** SHA the bot approved. Stays set across later commits until unapprove. @public */
	approvedSha?: Record<string, string>;
}
/** Persistent GitLab test boundary. Repository URLs use local Git's file transport. */
/** @public */
export class LocalGitLabAdapter {
	/** @public */
	state: LocalState;
	/** @public */
	loseNextCommentResponse = false;
	/** @public */
	loseNextMergeRequestResponse = false;
	/** @internal */
	loseNextIssueResponse = false;
	/** @public */
	loseNextReplyResponse = false;
	/** @public */
	loseNextReactionResponse = false;
	/** @public */
	loseNextLabelResponse = false;
	/** @public */
	loseNextApprovalResponse = false;
	/** @public */
	constructor(
		/** @internal */
		readonly root: string,
		/** @internal */
		readonly baseUrl = "https://gitlab.test",
		/** A local browser listener can move independently of the installation. @internal */
		private readonly webBaseUrl?: () => string,
	) {
		mkdirSync(root, { recursive: true });
		const file = path.join(root, "gitlab.json");
		this.state = existsSync(file)
			? JSON.parse(readFileSync(file, "utf8"))
			: { projects: [], mrs: [], pipelines: [], notes: {}, diffs: {} };
		// Earlier local sandboxes recorded the original listener as their installation.
		if (webBaseUrl && this.state.projects.length)
			this.baseUrl = new URL(this.state.projects[0].web_url).origin;
	}
	private projectUrl(project: GitLabProject) {
		return this.webBaseUrl
			? `${this.webBaseUrl()}/${project.path_with_namespace}`
			: project.web_url;
	}
	/** @public */
	save() {
		writeFileSync(path.join(this.root, "gitlab.json"), JSON.stringify(this.state), { mode: 0o600 });
	}
	private append<T>(items: T[], item: T, kind: "Comment" | "Reply" | "Reaction"): T {
		items.push(item);
		this.save();
		const flag = `loseNext${kind}Response` as const;
		if (this[flag]) {
			this[flag] = false;
			const action = {
				Comment: "comment write",
				Reply: "discussion reply",
				Reaction: "reaction write",
			};
			throw new Error(`Response lost after ${action[kind]}`);
		}
		return item;
	}
	private project(id: number | string) {
		const p = this.state.projects.find((p) => p.id === id || p.path_with_namespace === id);
		if (!p) throw new Error("Unknown test project");
		return p;
	}
	private git(id: number, args: string[]) {
		return execFileSync(
			"git",
			["-c", "core.hooksPath=/dev/null", "--git-dir", this.project(id).http_url_to_repo, ...args],
			{ encoding: "utf8" },
		).trim();
	}
	/** @public */
	addProject(name: string, bare: string): GitLabProject {
		const project: GitLabProject = {
			id: this.state.projects.length + 1,
			path_with_namespace: name,
			http_url_to_repo: bare,
			ssh_url_to_repo: bare,
			web_url: `${this.baseUrl}/${name}`,
			default_branch: "main",
		};
		this.state.projects.push(project);
		this.save();
		return project;
	}
	/** An explicit SHA seeds provider facts without requiring a Git checkout. @public */
	openMr(
		project: GitLabProject,
		branch: string,
		overrides: Partial<GitLabMergeRequest> = {},
	): GitLabMergeRequest {
		const mr: GitLabMergeRequest = {
			iid: this.state.mrs.length + 1,
			lock_version: 0,
			project_id: project.id,
			target_project_id: project.id,
			source_project_id: project.id,
			title: "Update dependency",
			description: "Renovate upgrade",
			state: "opened",
			labels: ["renovate"],
			sha: overrides.sha ?? this.git(project.id, ["rev-parse", branch]),
			source_branch: branch,
			target_branch: "main",
			web_url: `${this.projectUrl(project)}/-/merge_requests/${this.state.mrs.length + 1}`,
			...overrides,
		};
		this.state.mrs.push(mr);
		this.save();
		return mr;
	}
	/** @public */
	pipeline(mr: GitLabMergeRequest, status: string): GitLabPipeline {
		const value: GitLabPipeline = {
			id: this.state.pipelines.length + 1,
			project_id: mr.source_project_id,
			sha: this.git(mr.source_project_id, ["rev-parse", mr.source_branch]),
			ref: mr.source_branch,
			status,
			source: "merge_request_event",
			web_url: `${this.project(mr.source_project_id).web_url}/-/pipelines/${this.state.pipelines.length + 1}`,
		};
		this.state.pipelines.push(value);
		this.save();
		return value;
	}
	/** @public */
	createIssue(projectId: number, title: string, labels: string[] = ["use-leitwerk"]): GitLabIssue {
		this.state.issues ??= [];
		const project = this.project(projectId);
		const iid = this.state.issues.filter((i) => i.project_id === projectId).length + 1;
		const issue: GitLabIssue = {
			id: this.state.issues.length + 1,
			iid,
			project_id: projectId,
			title,
			description: "",
			web_url: `${this.projectUrl(project)}/-/issues/${iid}`,
			state: "opened",
			labels,
		};
		this.state.issues.push(issue);
		this.save();
		return issue;
	}
	/** @public */
	merge(request: GitLabMergeRequest) {
		const base = this.git(request.project_id, ["rev-parse", request.target_branch]);
		const head = this.git(request.project_id, ["rev-parse", request.source_branch]);
		const tree = this.git(request.project_id, ["merge-tree", "--write-tree", base, head]);
		const commit = this.git(request.project_id, [
			"-c",
			"user.name=Leitwerk Bot",
			"-c",
			"user.email=bot@gitlab.test",
			"commit-tree",
			tree,
			"-p",
			base,
			"-p",
			head,
			"-m",
			request.title,
		]);
		this.git(request.project_id, [
			"update-ref",
			`refs/heads/${request.target_branch}`,
			commit,
			base,
		]);
		request.state = "merged";
		request.merge_commit_sha = commit;
		this.save();
	}
	private conflicts(request: GitLabMergeRequest): boolean {
		try {
			this.git(request.project_id, [
				"merge-tree",
				"--write-tree",
				request.target_branch,
				request.source_branch,
			]);
			return false;
		} catch {
			return true;
		}
	}
	/** @public */
	client(): GitLabClientLike {
		const mr = (id: number, iid: number) => {
			const m = this.state.mrs.find((m) => m.project_id === id && m.iid === iid);
			if (!m) throw new GitLabError(404, false);
			return m;
		};
		const commit = (id: number, ref: string) => ({
			id: this.git(id, ["rev-parse", ref]),
			parent_ids: this.git(id, ["show", "-s", "--format=%P", ref]).split(" ").filter(Boolean),
			message: this.git(id, ["show", "-s", "--format=%B", ref]),
		});
		return {
			baseUrl: this.baseUrl,
			listIssues: async (id, _signal, state = "opened") =>
				structuredClone(
					(this.state.issues ?? []).filter(
						(i) => i.project_id === id && (state === "all" || i.state === "opened"),
					),
				),
			createIssue: async (id, input) => {
				const issue = this.createIssue(
					id,
					input.title,
					input.labels ? input.labels.split(",") : [],
				);
				issue.description = input.description;
				this.save();
				if (this.loseNextIssueResponse) {
					this.loseNextIssueResponse = false;
					throw new Error("Response lost after issue write");
				}
				return structuredClone(issue);
			},
			getIssue: async (id, iid) => {
				const issue = (this.state.issues ?? []).find((i) => i.project_id === id && i.iid === iid);
				if (!issue) throw new Error("Unknown local GitLab issue");
				return structuredClone(issue);
			},
			updateIssue: async (id, iid, patch) => {
				const issue = (this.state.issues ?? []).find((i) => i.project_id === id && i.iid === iid);
				if (!issue) throw new Error("Unknown local GitLab issue");
				if (patch.labels !== undefined) issue.labels = patch.labels ? patch.labels.split(",") : [];
				if (patch.state_event === "close") issue.state = "closed";
				this.save();
				return structuredClone(issue);
			},
			listIssueNotes: async (id, iid) =>
				structuredClone(this.state.issueNotes?.[`${id}:${iid}`] ?? []),
			addIssueNote: async (id, iid, body) => {
				this.state.issueNotes ??= {};
				this.state.issueNotes[`${id}:${iid}`] ??= [];
				const notes = this.state.issueNotes[`${id}:${iid}`];
				return this.append(notes, { id: notes.length + 1, body }, "Comment");
			},
			listLabels: async (id) => (this.state.labels?.[id] ?? []).map((name) => ({ name })),
			createLabel: async (id, name) => {
				this.state.labels ??= {};
				this.state.labels[id] ??= [];
				const labels = this.state.labels[id];
				if (!labels.includes(name)) labels.push(name);
				this.save();
				return { name };
			},
			listBranchMergeRequests: async (id, source, target) =>
				structuredClone(
					this.state.mrs.filter(
						(m) => m.project_id === id && m.source_branch === source && m.target_branch === target,
					),
				),
			createMergeRequest: async (id, input) => {
				const request = this.openMr(this.project(id), input.source_branch);
				Object.assign(request, {
					title: input.title,
					description: input.description,
					target_branch: input.target_branch,
					labels: [],
				});
				this.save();
				if (this.loseNextMergeRequestResponse) {
					this.loseNextMergeRequestResponse = false;
					throw new Error("Response lost after merge request creation");
				}
				return structuredClone(request);
			},
			preflightRepository: async (id, baseBranch, workBranch) => {
				this.git(id, ["rev-parse", `refs/heads/${baseBranch}`]);
				this.git(id, ["check-ref-format", `refs/heads/${workBranch}`]);
				this.git(id, [
					"push",
					"--dry-run",
					this.project(id).http_url_to_repo,
					`${baseBranch}:refs/heads/${workBranch}`,
				]);
			},

			getProject: async (id) => structuredClone(this.project(id)),
			listRepositoryTree: async (id, ref, directory = "") =>
				this.git(id, ["ls-tree", ref, ...(directory ? [`${directory}/`] : [])])
					.split("\n")
					.filter(Boolean)
					.map((line) => {
						const [details, filePath] = line.split("\t");
						const [mode, type, objectId] = details.split(" ");
						return { path: filePath, type, mode, id: objectId };
					}),
			getRepositoryFile: async (id, ref, filePath) => ({
				file_path: filePath,
				content: Buffer.from(this.git(id, ["show", `${ref}:${filePath}`])).toString("base64"),
				encoding: "base64",
				last_commit_id: this.git(id, ["log", "-1", "--format=%H", ref, "--", filePath]),
			}),
			listProjects: async () => structuredClone(this.state.projects),
			searchProjects: async (search) =>
				structuredClone(
					this.state.projects
						.filter(
							(project) =>
								!project.archived &&
								project.path_with_namespace.toLowerCase().includes(search.trim().toLowerCase()),
						)
						.slice(0, 100),
				),
			getGroup: async (id) => ({ id: 1, full_path: String(id) }),
			listGroupProjects: async (group) =>
				structuredClone(
					this.state.projects.filter((p) => p.path_with_namespace.startsWith(`${group}/`)),
				),
			getMergeRequest: async (id, iid) => ({
				...structuredClone(mr(id, iid)),
				has_conflicts: this.conflicts(mr(id, iid)),
				sha: this.git(mr(id, iid).source_project_id, ["rev-parse", mr(id, iid).source_branch]),
			}),
			getMergeRequestApprovals: async (id, iid) => ({
				user_has_approved: this.state.approvedSha?.[`${id}:${iid}`] !== undefined,
			}),
			approveMergeRequest: async (id, iid, sha) => {
				const request = mr(id, iid);
				const head = commit(request.source_project_id, request.source_branch).id;
				if (head !== sha) throw new Error("SHA does not match HEAD of source branch");
				const key = `${id}:${iid}`;
				this.state.approvedSha ??= {};
				if (this.state.approvedSha[key] === sha) return { sha };
				this.state.approvedSha[key] = sha;
				this.save();
				if (this.loseNextApprovalResponse) {
					this.loseNextApprovalResponse = false;
					throw new Error("Response lost after approval");
				}
				return { sha };
			},
			unapproveMergeRequest: async (id, iid) => {
				const request = mr(id, iid);
				const head = commit(request.source_project_id, request.source_branch).id;
				const key = `${id}:${iid}`;
				if (this.state.approvedSha?.[key] === undefined) return { sha: head };
				delete this.state.approvedSha[key];
				this.save();
				if (this.loseNextApprovalResponse) {
					this.loseNextApprovalResponse = false;
					throw new Error("Response lost after unapprove");
				}
				return { sha: head };
			},
			listMergeRequests: async (id, label) =>
				structuredClone(
					this.state.mrs.filter(
						(m) =>
							(id === null || m.project_id === id) &&
							m.state === "opened" &&
							label.split(",").every((name) => m.labels.includes(name)),
					),
				),
			listMergeRequestLabelEvents: async (id, iid) => {
				mr(id, iid);
				return structuredClone(this.state.labelEvents?.[`${id}:${iid}`] ?? []);
			},
			updateMergeRequestTitle: async (id, iid, title, lockVersion) => {
				const request = mr(id, iid);
				if (request.lock_version !== lockVersion) throw new GitLabError(409, false);
				request.title = title;
				request.lock_version++;
				this.save();
				return structuredClone(request);
			},
			updateMergeRequestLabels: async (id, iid, patch) => {
				const request = mr(id, iid);
				this.state.labelEvents ??= {};
				this.state.labelEvents[`${id}:${iid}`] ??= [];
				const events = this.state.labelEvents[`${id}:${iid}`];
				for (const [action, labels] of [
					["add", patch.add_labels],
					["remove", patch.remove_labels],
				] as const) {
					for (const name of labels?.split(",").filter(Boolean) ?? []) {
						if (request.labels.includes(name) === (action === "add")) continue;
						request.labels =
							action === "add"
								? [...request.labels, name]
								: request.labels.filter((label) => label !== name);
						events.push({
							id: Math.max(0, ...events.map((event) => event.id)) + 1,
							action,
							label: { name },
							created_at: new Date().toISOString(),
						});
					}
				}
				this.save();
				if (this.loseNextLabelResponse) {
					this.loseNextLabelResponse = false;
					throw new Error("Response lost after label write");
				}
				return structuredClone(request);
			},
			getBranch: async (id, branch) => ({
				name: branch,
				can_push: true,
				protected: false,
				commit: commit(id, branch),
			}),
			getCommit: async (id, ref) => commit(id, ref),
			getMergeBase: async (id, refs) => commit(id, this.git(id, ["merge-base", ...refs])),
			getChanges: async (id, iid) => structuredClone(this.state.diffs[`${id}:${iid}`] ?? []),
			listMergeRequestPipelines: async (id, iid) =>
				structuredClone(
					this.state.pipelines.filter(
						(p) =>
							p.project_id === mr(id, iid).source_project_id && p.ref === mr(id, iid).source_branch,
					),
				),
			listBranchPipelines: async (id, branch, sha) =>
				structuredClone(
					this.state.pipelines.filter(
						(p) => p.project_id === id && p.ref === branch && p.sha === sha && p.source === "push",
					),
				),
			getPipeline: async (id, pipeline) => {
				const p = this.state.pipelines.find((p) => p.project_id === id && p.id === pipeline);
				if (!p) throw new Error("Unknown test pipeline");
				return structuredClone(p);
			},
			listFailedJobs: async (id, pipeline) => [
				{
					id: pipeline * 100,
					name: "test",
					status: "failed",
					web_url: `${this.project(id).web_url}/-/jobs/${pipeline * 100}`,
					failure_reason: "script_failure",
				},
			],
			openJobTrace: async () =>
				new Response("Expected new dependency API; test failed").body as ReadableStream<Uint8Array>,
			getJobTrace: async () => ({
				text: "Expected new dependency API; test failed",
				truncated: false,
			}),
			resolveGitIdentity: async () => ({
				name: "Leitwerk Bot",
				email: "bot@gitlab.test",
				username: "bot",
			}),
			listNotes: async (id, iid) => structuredClone(this.state.notes[`${id}:${iid}`] ?? []),
			listMergeRequestFeedback: async (id, iid) =>
				structuredClone(this.state.feedback?.[`${id}:${iid}`] ?? []),
			getDiscussion: async (id, iid, discussionId) => ({
				id: discussionId,
				notes: (this.state.discussionNotes?.[`${id}:${iid}:${discussionId}`] ?? []).map((note) => ({
					...structuredClone(note),
					system: false,
					resolved: this.state.discussionResolved?.[`${id}:${iid}:${discussionId}`] === true,
					created_at: new Date().toISOString(),
					author: { username: "bot" },
				})),
			}),
			listDiscussions: async (id, iid) =>
				Object.entries(this.state.discussionNotes ?? {})
					.filter(([key]) => key.startsWith(`${id}:${iid}:`))
					.map(([key, notes]) => ({
						id: key.slice(`${id}:${iid}:`.length),
						notes: notes.map((note) => ({
							...structuredClone(note),
							system: false,
							created_at: new Date().toISOString(),
							author: { username: "bot" },
						})),
					})),
			addDiscussion: async (id, iid, body, position) => {
				this.state.discussionNotes ??= {};
				const discussionId = `discussion-${Object.keys(this.state.discussionNotes).length + 1}`;
				const note = {
					id: 1,
					body,
					system: false,
					created_at: new Date().toISOString(),
					author: { username: "bot" },
					position,
				};
				this.state.discussionNotes[`${id}:${iid}:${discussionId}`] = [note];
				this.save();
				return { id: discussionId, notes: [note] };
			},
			replyToDiscussion: async (id, iid, discussionId, body) => {
				const key = `${id}:${iid}:${discussionId}`;
				this.state.discussionNotes ??= {};
				this.state.discussionNotes[key] ??= [];
				const notes = this.state.discussionNotes[key];
				return this.append(notes, { id: notes.length + 1, body }, "Reply");
			},
			resolveDiscussion: async (id, iid, discussionId) => {
				const key = `${id}:${iid}:${discussionId}`;
				this.state.discussionResolved ??= {};
				this.state.discussionResolved[key] = true;
				this.save();
				return {
					id: discussionId,
					notes: (this.state.discussionNotes?.[key] ?? []).map((note) => ({
						...structuredClone(note),
						system: false,
						resolved: true,
						created_at: new Date().toISOString(),
						author: { username: "bot" },
					})),
				};
			},
			listNoteReactions: async (id, iid, noteId) =>
				structuredClone(this.state.reactions?.[`${id}:${iid}:${noteId}`] ?? []),
			addNoteReaction: async (id, iid, noteId, name) => {
				const key = `${id}:${iid}:${noteId}`;
				this.state.reactions ??= {};
				this.state.reactions[key] ??= [];
				const reactions = this.state.reactions[key];
				if (
					reactions.some((reaction) => reaction.name === name && reaction.user.username === "bot")
				)
					throw new Error("Reaction already exists");
				const reaction = { id: reactions.length + 1, name, user: { username: "bot" } };
				return this.append(reactions, reaction, "Reaction");
			},
			addNote: async (id, iid, body) => {
				const key = `${id}:${iid}`;
				this.state.notes[key] ??= [];
				const notes = this.state.notes[key];
				return this.append(notes, { id: notes.length + 1, body }, "Comment");
			},
			updateNote: async (id, iid, noteId, body) => {
				const note = (this.state.notes[`${id}:${iid}`] ?? []).find((item) => item.id === noteId);
				if (!note) throw new Error("Unknown test note");
				note.body = body;
				this.save();
				return structuredClone(note);
			},
		};
	}
}
