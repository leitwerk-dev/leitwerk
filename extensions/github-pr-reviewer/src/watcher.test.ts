import type { ProcessEvent, ProcessInstance, ProcessProject } from "@leitwerk-dev/domain";
import type { GitSshIntegration } from "@leitwerk-dev/git-ssh";
import {
	type GitHubClientLike,
	type GitHubPullRequest,
	type GitHubRepository,
	GitHubRepositoryScopeError,
} from "@leitwerk-dev/github";
import type { CoreServerSetupDeps, WaitingProcessRestart } from "@leitwerk-dev/process-sdk";
import { expect, it } from "vitest";
import { type Admission, AWAIT, OBSERVED, PROCESS_ID, RETRY, source } from "./scope.js";
import { initialState } from "./state.js";
import { registerReviewerWatcher } from "./watcher.js";

function fixture() {
	const apiBaseUrl = "https://github.test";
	const sha = (n: number) => n.toString(16).repeat(40);
	const repo = (id: number, name: string, archived = false): GitHubRepository => ({
		id,
		name,
		owner: { login: "acme" },
		full_name: `acme/${name}`,
		ssh_url: `git@github.test:acme/${name}.git`,
		default_branch: "main",
		html_url: `https://github.test/acme/${name}`,
		archived,
		has_issues: false,
	});
	const direct = repo(11, "direct");
	const tagged = repo(12, "tagged");
	const archived = repo(13, "archived", true);
	const unrelated = repo(14, "unrelated");
	const makePr = (number: number, patch?: Partial<GitHubPullRequest>): GitHubPullRequest => ({
		number,
		state: "open",
		merged: false,
		merge_commit_sha: null,
		draft: false,
		title: "Change",
		body: "",
		user: { login: "member" },
		commits: 1,
		labels: [],
		html_url: `https://github.test/pr/${number}`,
		head: { ref: "feature", sha: sha(2) },
		base: { ref: "main", sha: sha(1) },
		...patch,
	});
	const list = [
		makePr(1),
		makePr(2, { draft: true }),
		makePr(3, { user: { login: "RENOVATE[bot]" } }),
		makePr(4, { user: { login: "custom-renovate" } }),
		makePr(5, { commits: 251 }),
		makePr(6, { user: { login: "outsider" } }),
	];
	const labeled = makePr(7, { labels: [{ name: "review" }] });
	const unlabeled = makePr(8);
	const archivedPr = makePr(9, { labels: labeled.labels });
	const unrelatedPr = makePr(10, { labels: labeled.labels, user: { login: "acme" } });
	let epoch = 100;
	const issueEventReads: number[] = [];
	const client = {
		profile: { apiBaseUrl, reviewerOnly: true, botLogin: "reviewer", allowedOrganization: "acme" },
		resolveGitIdentity: async () => ({ login: "reviewer" }),
		getRepository: async (_owner: string, name: string) =>
			[direct, tagged, archived, unrelated].find((r) => r.name === name),
		getRepositoryById: async (id: number) => {
			const repo = [direct, tagged, archived, unrelated].find((r) => r.id === id);
			if (
				repo &&
				client.profile.allowedOrganization &&
				repo.owner.login !== client.profile.allowedOrganization
			)
				throw new GitHubRepositoryScopeError("Outside allowed organization");
			return repo;
		},
		listPullRequestRepositories: async () => [direct, tagged],
		listPullRequests: async () => list,
		searchPullRequests: async () =>
			[labeled, unlabeled, archivedPr].map(({ number }) => ({
				number,
				repository_url: `${apiBaseUrl}/repos/acme/${number === 9 ? "archived" : "tagged"}`,
			})),
		getPullRequest: async (_owner: string, _name: string, number: number) =>
			[...list, labeled, unlabeled, archivedPr, unrelatedPr].find((pr) => pr.number === number),
		listIssueEvents: async (_owner: string, _name: string, number: number) => {
			issueEventReads.push(number);
			return number === 7 ? [{ event: "labeled", id: epoch, label: { name: "review" } }] : [];
		},
		isOrganizationMember: async (login: string) => login === "member",
		isRepositoryCollaborator: async (_owner: string, _repo: string, login: string) =>
			["member", "acme"].includes(login),
		pullRequestMergeBase: async () => sha(1),
		listPullRequestCommits: async (_owner: string, _name: string, number: number) => {
			const pr = list.find((pr) => pr.number === number) ?? labeled;
			const original = {
				sha: sha(2),
				parents: [{ sha: sha(1) }],
				commit: { author: null, message: "Change" },
			};
			return pr.commits === 2
				? [
						original,
						{
							sha: sha(3),
							parents: [{ sha: sha(2) }],
							commit: { author: null, message: "Added work" },
						},
					]
				: [original];
		},
	} as unknown as GitHubClientLike;
	const { config } = source.parseConfig({
		enabled: true,
		profile: "reviewer",
		ssh_credential_ref: "reader",
		repositories: ["ACME/Direct"],
		tags: ["REVIEW"],
		renovate_logins: ["Custom-Renovate"],
	});
	const processes: ProcessInstance[] = [];
	const admissions: string[] = [];
	const restarts: WaitingProcessRestart[] = [];
	const projects = new Map<string, ProcessProject[]>();
	const events: ProcessEvent[] = [];
	const retries: string[] = [];
	const watcher = { enabled: true, config, watcherId: "review", processId: PROCESS_ID };
	const deps = {
		processWatchers: { listBySource: () => [watcher] },
		processes: { listAll: () => processes },
		projects: { listByInstance: (id: string) => projects.get(id) ?? [] },
		events: { listByInstance: () => events },
		polling: {
			create: (input: { pollOnce: () => Promise<unknown> }) => ({ poll: input.pollOnce }),
		},
		launchRuns: {
			startWatcher: async (
				_watcher: unknown,
				event: Admission,
				options: { idempotencyKey: string },
			) => {
				admissions.push(options.idempotencyKey);
				expect(event.id).toBe(options.idempotencyKey);
				const params = { ...event.target, initialRevision: event.revision };
				const process = {
					id: String(processes.length),
					processId: PROCESS_ID,
					externalId: event.id,
					lifecycleStatus: "waiting",
					selectedTurnId: AWAIT,
					paramsJson: JSON.stringify(params),
					stateJson: JSON.stringify(initialState(params)),
				} as ProcessInstance;
				const repo = event.repository;
				projects.set(process.id, [
					{
						id: `repo-${process.id}`,
						key: "repo",
						repoLocator: repo.ssh_url,
						baseBranch: event.pr.base.ref,
						externalUrl: event.pr.html_url,
						metadata: {
							githubPrReviewer: {
								repositoryId: repo.id,
								owner: repo.owner.login,
								repo: repo.name,
								htmlUrl: repo.html_url,
							},
						},
					} as ProcessProject,
				]);
				processes.push(process);
				return { process };
			},
		},
		commands: {
			applyProcessObservation: async (
				id: string,
				input: Parameters<CoreServerSetupDeps["commands"]["applyProcessObservation"]>[1],
			) => {
				const { expected, lifecycleStatus, metadata, project } = input;
				if (lifecycleStatus) expected.lifecycleStatus = lifecycleStatus;
				if (metadata) expected.metadata = { ...expected.metadata, ...metadata };
				if (project) {
					expect(input.projectsJson).toBe(JSON.stringify(projects.get(id)));
					Object.assign(projects.get(id)?.[0] ?? {}, project);
				}
				return { ok: true };
			},
			retryProcess: async (id: string) => {
				retries.push(id);
				return { ok: true };
			},
			startProcess: async (
				id: string,
				turn: string,
				{ restart }: { restart: WaitingProcessRestart },
			) => {
				const process = processes.find((p) => p.id === id);
				expect(process?.stateJson).toBe(restart.expected.stateJson);
				expect(turn).toBe("announce");
				if (process) process.stateJson = restart.stateJson;
				restarts.push(restart);
				return { ok: true };
			},
		},
	} as unknown as CoreServerSetupDeps;
	const ssh = { isReadOnly: () => true } as unknown as GitSshIntegration;
	let now = 0;
	const poller = registerReviewerWatcher(deps, { client: () => client }, ssh, () => now);
	const poll = async (advance = 60_000) => {
		now += advance;
		const result = await poller.poll();
		expect(result).toMatchObject({ errors: [] });
		return result;
	};
	return {
		admissions,
		apiBaseUrl,
		archived,
		client,
		config,
		direct,
		issueEventReads,
		labeled,
		list,
		poll,
		poller,
		processes,
		projects,
		restarts,
		retries,
		events,
		sha,
		ssh,
		tagged,
		advance: (ms: number) => {
			now += ms;
		},
		now: () => now,
		setEpoch: (value: number) => {
			epoch = value;
		},
	};
}

it("admits only opted-in PRs and starts a new process after a watched label is reapplied", async () => {
	const {
		poll,
		admissions,
		apiBaseUrl,
		processes,
		projects,
		direct,
		tagged,
		archived,
		client,
		list,
		sha,
		restarts,
		issueEventReads,
		labeled,
		setEpoch,
	} = fixture();
	await poll();
	expect(admissions).toEqual([
		`github-pr:${apiBaseUrl}:11:1:0`,
		`github-pr:${apiBaseUrl}:12:7:100`,
	]);
	const originalDirect = processes[0];
	direct.name = "renamed";
	direct.full_name = "acme/renamed";
	// The old coordinate is no longer discoverable, but the immutable ID still resolves.
	client.getRepository = async (_owner, name) =>
		name === "direct" ? { ...direct } : name === "tagged" ? tagged : archived;
	direct.ssh_url = "git@github.test:acme/renamed.git";
	direct.html_url = "https://github.test/acme/renamed";
	list[0].head.sha = sha(3);
	list[0].commits = 2;
	await poll();
	expect(restarts).toHaveLength(1);
	expect(JSON.parse(originalDirect.stateJson ?? "{}")).toMatchObject({
		cycle: 2,
		revision: { headSha: sha(3) },
	});
	expect(issueEventReads).toEqual([1, 7]);
	expect(projects.get(originalDirect.id)?.[0]).toMatchObject({
		repoLocator: direct.ssh_url,
		metadata: { githubPrReviewer: { owner: "acme", repo: "renamed", htmlUrl: direct.html_url } },
	});
	labeled.labels = [];
	await poll();
	expect(processes[1].lifecycleStatus).toBe("aborted");
	labeled.labels = [{ name: "review" }];
	setEpoch(120);
	await poll();
	expect(admissions.at(-1)).toBe(`github-pr:${apiBaseUrl}:12:7:120`);
	expect(processes).toHaveLength(3);
	labeled.merged = true;
	labeled.state = "closed";
	await poll();
	expect(processes[2].lifecycleStatus).toBe("completed");
	direct.owner.login = "other-org";
	await poll();
	expect(originalDirect.lifecycleStatus).toBe("aborted");
});

it("filters unrestricted label searches to listed repositories even when external reviews are enabled", async () => {
	const f = fixture();
	delete f.client.profile.allowedOrganization;
	const search = await f.client.searchPullRequests("review");
	f.client.searchPullRequests = async () => [
		...search,
		{ number: 10, repository_url: `${f.apiBaseUrl}/repos/acme/unrelated` },
	];
	await f.poll();
	expect(f.admissions).toEqual([
		`github-pr:${f.apiBaseUrl}:11:1:0`,
		`github-pr:${f.apiBaseUrl}:12:7:100`,
	]);
	f.config.reviewExternalContributors = true;
	await f.poll();
	expect(f.admissions.slice(2)).toEqual([`github-pr:${f.apiBaseUrl}:11:6:0`]);
});

it.each([
	"SSH",
	"GitHub",
])("requires dedicated %s credentials before admitting PRs", async (kind) => {
	const f = fixture();
	if (kind === "SSH") f.ssh.isReadOnly = () => false;
	else f.client.profile.reviewerOnly = false;
	expect(await f.poller.poll()).toMatchObject({ errors: [expect.stringContaining("dedicated")] });
	expect(f.admissions).toEqual([]);
});

it("does not relaunch a manually aborted PR at the same admission epoch", async () => {
	const f = fixture();
	await f.poll();
	f.processes[1].lifecycleStatus = "aborted";
	await f.poll();
	expect(f.processes).toHaveLength(2);
});

it("backs off transient startup failures, ignores a superseded error, and resets after success", async () => {
	const f = fixture();
	f.config.pollInterval = "1s";
	await f.poll();
	const p = f.processes[0];
	p.selectedTurnId = "announce";
	p.lifecycleStatus = "error";
	const park = (id: string, errorCode: string, reason: string) =>
		f.events.unshift({
			id,
			instanceId: p.id,
			eventType: "lifecycle_parked",
			createdAt: new Date(f.now()).toISOString(),
			data: { errorCode, reason, errorClass: "infrastructure", selectedTurnId: "announce" },
		});
	park("timeout-1", "startup_timeout", "Worker startup timed out");
	await f.poll(29_000);
	expect(f.retries).toEqual([]);
	await f.poll(1_000);
	expect(f.retries).toEqual([p.id]);
	park("timeout-2", "startup_timeout", "Worker startup timed out again");
	await f.poll(59_000);
	expect(f.retries).toHaveLength(1);
	await f.poll(1_000);
	expect(f.retries).toHaveLength(2);
	park("ssh-auth", "bootstrap_failed", "git fetch: Permission denied (publickey)");
	await f.poll(300_000);
	expect(f.retries).toHaveLength(2);
	p.selectedTurnId = AWAIT;
	p.lifecycleStatus = "waiting";
	await f.poll();
	expect(p.metadata?.[RETRY]).toBeNull();
	p.selectedTurnId = "announce";
	p.lifecycleStatus = "error";
	park("restart", "process_exited", "Worker exited before bootstrap completed");
	await f.poll(30_000);
	expect(f.retries).toHaveLength(3);
	f.list[0].state = "closed";
	await f.poll(300_000);
	expect(p.lifecycleStatus).toBe("aborted");
	expect(f.retries).toHaveLength(3);
});

it("skips unchanged heads and records a harmless rebase only after the active cycle settles", async () => {
	const f = fixture();
	await f.poll();
	const p = f.processes[0];
	const pr = f.list[0];
	f.client.pullRequestMergeBase = async () => {
		throw new Error("Unexpected snapshot read for the unchanged head");
	};
	pr.base.sha = f.sha(4);
	await f.poll();
	expect(p.metadata?.[OBSERVED]).toBeUndefined();
	const commits = f.client.listPullRequestCommits;
	f.client.listPullRequestCommits = async (owner, repo, number) =>
		number !== pr.number
			? commits(owner, repo, number)
			: [
					{
						sha: f.sha(5),
						parents: [{ sha: f.sha(4) }],
						commit: { author: null, message: "Change" },
					},
				];
	f.client.pullRequestMergeBase = async () => f.sha(4);
	pr.head.sha = f.sha(5);
	p.lifecycleStatus = "active";
	p.selectedTurnId = "publish";
	await f.poll();
	expect(p.metadata?.[OBSERVED]).toBeUndefined();
	p.lifecycleStatus = "waiting";
	p.selectedTurnId = AWAIT;
	await f.poll();
	expect(p.metadata?.[OBSERVED]).toMatchObject({ revision: { headSha: f.sha(5) } });
	expect(f.restarts).toHaveLength(0);
});
