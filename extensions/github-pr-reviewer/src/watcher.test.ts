import type { ProcessEvent, ProcessInstance, ProcessProject } from "@leitwerk-dev/domain";
import type { GitSshIntegration } from "@leitwerk-dev/git-ssh";
import {
	type GitHubClientLike,
	type GitHubPullRequest,
	type GitHubRepository,
	GitHubRepositoryScopeError,
	GitHubSearchThrottle,
} from "@leitwerk-dev/github";
import {
	buildProcessWatchers,
	type CoreServerSetupDeps,
	IntegrationHttpError,
} from "@leitwerk-dev/process-sdk";
import { createTestServerSetupCapability } from "@leitwerk-dev/test-support";
import { expect, it } from "vitest";
import { process as reviewProcess } from "./process.js";
import { type Admission, AWAIT, PROCESS_ID, RETRY, source } from "./scope.js";
import { initialState, stateCodec } from "./state.js";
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
		searchPullRequests: async () => ({
			items: [labeled, unlabeled, archivedPr].map(({ number }) => ({
				number,
				repository_url: `${apiBaseUrl}/repos/acme/${number === 9 ? "archived" : "tagged"}`,
			})),
		}),
		getCommitTree: async (_owner: string, _name: string, commit: string) =>
			[sha(2), sha(5)].includes(commit)
				? [{ path: "feature.ts", type: "blob", mode: "100644", sha: sha(8) }]
				: [],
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
	const restarts: string[] = [];
	const projects = new Map<string, ProcessProject[]>();
	const events: ProcessEvent[] = [];
	const retries: string[] = [];
	const startupRetries: Array<{ instanceId: string; startRecordId: string }> = [];
	const missingStartup = async () => ({ ok: false, code: "retry_target_missing", process: null });
	let startupRecovery: CoreServerSetupDeps["commands"]["retryStartupAutomatically"] =
		missingStartup;
	const watcher = { enabled: true, config, watcherId: "review", processId: PROCESS_ID };
	const definition = buildProcessWatchers(reviewProcess)?.watchers.get(watcher.watcherId);
	const startWatcher: CoreServerSetupDeps["launchRuns"]["startWatcher"] = async (
		_,
		event,
		{ idempotencyKey },
	) => {
		admissions.push(idempotencyKey);
		expect((event as Admission).id).toBe(idempotencyKey);
		const launch = await definition?.resolveLaunchConfig(event, {});
		if (!launch) throw new Error("Missing review launch config");
		const id = String(processes.length);
		const process = {
			id,
			processId: launch.processId,
			externalId: launch.externalId,
			lifecycleStatus: "waiting",
			selectedTurnId: AWAIT,
			paramsJson: JSON.stringify(launch.params),
			stateJson: JSON.stringify(initialState(launch.params)),
		} as ProcessInstance;
		projects.set(
			id,
			(launch.projects ?? []).map((p) => ({ ...p, id }) as ProcessProject),
		);
		processes.push(process);
		return { launchRunId: id, process, error: null, committedNewProcess: true };
	};
	let retryResult: Awaited<ReturnType<CoreServerSetupDeps["commands"]["retryProcess"]>> = {
		ok: true,
	};
	const checks: Array<{ matched: number | null; started: number | null; error: string | null }> =
		[];
	const deps = createTestServerSetupCapability({
		watcherChecks: {
			begin: () => ({ started: () => {}, finish: (check) => checks.push(check) }),
		},
		processWatchers: { listBySource: () => [watcher] },
		processes: {
			listAll: () => processes,
			getById: (id: string) => processes.find((candidate) => candidate.id === id) ?? null,
		},
		projects: { listByInstance: (id: string) => projects.get(id) ?? [] },
		events: { listByInstance: () => events },
		launchRuns: { startWatcher },
		commands: {
			applyProcessObservation: async (
				id: string,
				input: Parameters<CoreServerSetupDeps["commands"]["applyProcessObservation"]>[1],
			) => {
				const index = processes.findIndex((candidate) => candidate.id === id);
				const current = processes[index];
				if (!current || input.expected.externalUrl !== current.externalUrl)
					return { ok: false, code: "observation_superseded", process: null };
				const next = { ...current };
				if (input.state) next.stateJson = JSON.stringify(input.state);
				if (input.lifecycleStatus) next.lifecycleStatus = input.lifecycleStatus;
				if (input.metadata) next.metadata = { ...next.metadata, ...input.metadata };
				if (input.project) {
					expect(input.projectsJson).toBe(JSON.stringify(projects.get(id)));
					Object.assign(projects.get(id)?.[0] ?? {}, input.project);
					next.externalUrl = input.project.externalUrl;
				}
				processes[index] = next;
				return { ok: true, process: next };
			},
			retryStartupAutomatically: async (instanceId: string, startRecordId: string) => {
				startupRetries.push({ instanceId, startRecordId });
				return startupRecovery(instanceId, startRecordId);
			},
			retryProcess: async (id: string) => {
				retries.push(id);
				return retryResult;
			},
			startProcess: async (id, turn, opts) => {
				const restart = opts?.restart;
				if (!restart) throw new Error("Expected a waiting restart");
				const process = processes[Number(id)];
				expect(process.stateJson).toBe(restart.expected.stateJson);
				expect(turn).toBe("announce");
				process.stateJson = restart.stateJson;
				restarts.push(id);
				return { ok: true };
			},
		},
	} as unknown as Partial<CoreServerSetupDeps>);
	const ssh = { isReadOnly: () => true } as unknown as GitSshIntegration;
	let now = 0;
	const poller = registerReviewerWatcher(deps, { client: () => client }, ssh, () => now);
	const pollWithErrors = async (advance = 60_000) => {
		now += advance;
		return poller.poll();
	};
	const poll = async (advance = 60_000) => {
		const result = await pollWithErrors(advance);
		expect(result).toMatchObject({ errors: [] });
		return result;
	};
	const forceRebase = (base: number, head: number) => {
		const pr = list[0];
		const commits = client.listPullRequestCommits;
		pr.base.sha = sha(base);
		pr.head.sha = sha(head);
		client.pullRequestMergeBase = async () => pr.base.sha;
		client.listPullRequestCommits = async (owner, repo, number) =>
			number === pr.number
				? [
						{
							sha: pr.head.sha,
							parents: [{ sha: pr.base.sha }],
							commit: { author: null, message: "Change" },
						},
					]
				: commits(owner, repo, number);
	};
	return {
		admissions,
		apiBaseUrl,
		checks,
		forceRebase,
		archived,
		client,
		config,
		direct,
		issueEventReads,
		labeled,
		list,
		poll,
		pollWithErrors,
		poller,
		processes,
		projects,
		restarts,
		retries,
		setRetryResult: (result: typeof retryResult) => {
			retryResult = result;
		},
		startupRetries,
		setStartupRecovery: (fn: typeof startupRecovery = missingStartup) => {
			startupRecovery = fn;
		},
		events,
		sha,
		ssh,
		tagged,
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
	list[0].html_url = "https://github.test/acme/renamed/pull/1";
	list[0].head.sha = sha(3);
	list[0].commits = 2;
	await poll();
	expect(restarts).toHaveLength(1);
	expect(JSON.parse(processes[0].stateJson ?? "{}")).toMatchObject({
		cycle: 2,
		revision: { headSha: sha(3) },
	});
	expect(issueEventReads).toEqual([1, 7]);
	expect(projects.get(originalDirect.id)?.[0]).toMatchObject({
		repoLocator: direct.ssh_url,
		externalUrl: list[0].html_url,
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
	expect(processes[0].lifecycleStatus).toBe("aborted");
});

it("filters unrestricted label searches to listed repositories even when external reviews are enabled", async () => {
	const f = fixture();
	delete f.client.profile.allowedOrganization;
	const search = await f.client.searchPullRequests("review");
	const searchCalls: Array<readonly string[] | undefined> = [];
	f.client.searchPullRequests = async (_tag, repositories) => {
		searchCalls.push(repositories);
		return {
			items: [
				...search.items,
				{ number: 10, repository_url: `${f.apiBaseUrl}/repos/acme/unrelated` },
			],
		};
	};
	await f.poll();
	expect(searchCalls).toEqual([["acme/direct", "acme/tagged"]]);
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

it("backs off transient turn failures, delegates startup recovery, and resets after success", async () => {
	const f = fixture();
	f.config.pollInterval = "1s";
	await f.poll();
	const current = () => f.processes[0];
	current().selectedTurnId = "announce";
	current().lifecycleStatus = "error";
	current().currentExecution = { kind: "worker_start", id: "tsr_1" };
	const park = (id: string, errorCode: string, reason: string) =>
		f.events.unshift({
			id,
			instanceId: current().id,
			eventType: "lifecycle_parked",
			createdAt: new Date(f.now()).toISOString(),
			data: { errorCode, reason, errorClass: "infrastructure", selectedTurnId: "announce" },
		});
	// Core startup recovery owns transient startup failures and must not be reset by retryProcess.
	const startupStatus = (status: "waiting" | "blocked") => async () => ({
		ok: true,
		process: current(),
		data: { starts: 1, maxStarts: 3, status, reason: status, nextRetryAt: null },
	});
	f.setStartupRecovery(startupStatus("waiting"));
	park("startup-core", "startup_timeout", "Worker startup timed out");
	await f.poll(60_000);
	expect(f.startupRetries).toEqual([{ instanceId: current().id, startRecordId: "tsr_1" }]);
	expect(f.retries).toEqual([]);
	expect(current().metadata?.[RETRY]).toBeUndefined();

	// Accepted-turn failures return retry_target_missing from startup recovery and use watcher backoff.
	f.setStartupRecovery();
	park("timeout-1", "startup_timeout", "Worker startup timed out");
	await f.poll(29_000);
	expect(f.retries).toEqual([]);
	await f.poll(1_000);
	expect(f.retries).toEqual([current().id]);
	park("timeout-2", "startup_timeout", "Worker startup timed out again");
	await f.poll(59_000);
	expect(f.retries).toHaveLength(1);
	await f.poll(1_000);
	expect(f.retries).toHaveLength(2);
	park("ssh-auth", "bootstrap_failed", "git fetch: Permission denied (publickey)");
	await f.poll(300_000);
	expect(f.retries).toHaveLength(2);
	// Transient bootstrap checkout errors blocked by core startup policy still retry with backoff.
	f.setStartupRecovery(startupStatus("blocked"));
	park("git-reset", "bootstrap_failed", "git fetch: Connection reset by peer");
	await f.poll(120_000);
	expect(f.retries).toHaveLength(3);
	current().selectedTurnId = AWAIT;
	current().lifecycleStatus = "waiting";
	await f.poll();
	expect(current().metadata?.[RETRY]).toBeNull();
	f.setStartupRecovery();
	current().selectedTurnId = "announce";
	current().lifecycleStatus = "error";
	park("restart", "process_exited", "Worker exited during turn");
	await f.poll(30_000);
	expect(f.retries).toHaveLength(4);
	f.list[0].state = "closed";
	await f.poll(300_000);
	expect(current().lifecycleStatus).toBe("aborted");
	expect(f.retries).toHaveLength(4);
});

it("skips unchanged heads and records a harmless rebase only after the active cycle settles", async () => {
	const f = fixture();
	await f.poll();
	const current = () => f.processes[0];
	const state = () => stateCodec.parse(JSON.parse(current().stateJson ?? "null"));
	const pr = f.list[0];
	f.client.pullRequestMergeBase = async () => {
		throw new Error("Unexpected snapshot read for the unchanged head");
	};
	pr.base.sha = f.sha(4);
	await f.poll();
	expect(state().baseline).toBeUndefined();
	f.forceRebase(4, 5);
	current().lifecycleStatus = "active";
	current().selectedTurnId = "publish";
	await f.poll();
	expect(state().baseline).toBeUndefined();
	current().lifecycleStatus = "waiting";
	current().selectedTurnId = AWAIT;
	// Also rename the repository in the same poll to verify coordinate refresh + baseline update both pass CAS.
	f.direct.ssh_url = "git@github.test:acme/renamed-direct.git";
	pr.html_url = "https://github.test/acme/renamed-direct/pull/1";
	await f.poll();
	expect(current().externalUrl).toBe(pr.html_url);
	expect(state()).toMatchObject({
		revision: { headSha: f.sha(2) },
		baseline: { headSha: f.sha(5) },
	});
	expect(f.restarts).toHaveLength(0);
});

it("restarts a superseded review and interrupts an errored process after a pure force-rebase", async () => {
	const f = fixture();
	await f.poll();
	const current = () => f.processes[0];
	const original = stateCodec.parse(JSON.parse(current().stateJson ?? "null"));
	// Simulate publish discarding a force-rebased cycle (superseded -> await_revision with pending=true).
	current().stateJson = JSON.stringify({ ...original, pending: true });
	f.forceRebase(4, 5);
	await f.poll();
	expect(f.restarts).toEqual([current().id]);
	expect(stateCodec.parse(JSON.parse(current().stateJson ?? "null"))).toMatchObject({
		cycle: 2,
		revision: { headSha: f.sha(5) },
	});
	// Now park in error and force-rebase again: watcher should interrupt with the new head, not retry sha(5).
	current().lifecycleStatus = "error";
	current().selectedTurnId = "announce";
	f.forceRebase(6, 7);
	await f.poll();
	expect(stateCodec.parse(JSON.parse(current().stateJson ?? "null"))).toMatchObject({
		cycle: 3,
		revision: { headSha: f.sha(7) },
	});
	expect(f.retries).toEqual([]);
});

it("admits results before a rate limit and includes them in the completed Search check", async () => {
	const f = fixture();
	f.config.repositories = [];
	const cursor = { chunk: 1, page: 1 };
	const requests: unknown[] = [];
	f.client.searchPullRequests = async (_label, _repos, from) => {
		requests.push(from);
		if (!from)
			return {
				items: [{ number: 7, repository_url: `${f.apiBaseUrl}/repos/acme/tagged` }],
				next: cursor,
			};
		if (requests.length === 2) throw new GitHubSearchThrottle(60_000);
		return { items: [] };
	};
	await f.poller.poll();
	expect(f.admissions).toEqual([`github-pr:${f.apiBaseUrl}:12:7:100`]);
	expect(f.checks.at(-1)).toMatchObject({
		matched: null,
		started: 1,
		error: expect.stringContaining("rate limit"),
	});
	await f.poll();
	expect(requests).toEqual([undefined, cursor, cursor]);
	expect(f.checks.at(-1)).toEqual({ matched: 1, started: 0, error: null });
});

it.each([
	"getRepository",
	"listPullRequests",
] as const)("reports an unavailable configured repository when %s returns 404", async (method) => {
	const f = fixture();
	f.config.tags = [];
	f.client[method] = async () => {
		throw new IntegrationHttpError(404, "private source diagnostic");
	};
	await f.pollWithErrors();
	expect(f.admissions).toEqual([]);
	expect(f.checks.at(-1)).toMatchObject({
		matched: null,
		started: null,
		error: expect.stringContaining("Source not found"),
	});
	expect(f.checks.at(-1)?.error).not.toContain("private source diagnostic");
});

it("recovers accepted blocking findings before replacing a failed publication", async () => {
	const f = fixture();
	await f.poll();
	const process = f.processes[0];
	const state = stateCodec.parse(JSON.parse(process.stateJson ?? "null"));
	const finding = {
		id: "finding",
		category: "Correctness",
		severity: "MAJOR",
		title: "Missing result",
		detail: "The function has a branch without a result.",
		suggestion: "Return the computed value.",
		path: "app.ts",
		line: 1,
		side: "RIGHT",
	};
	process.stateJson = JSON.stringify({
		...state,
		report: { complete: true, findings: [finding], testGaps: [], priorFindingResolutions: [] },
	});
	process.selectedTurnId = "publish";
	process.lifecycleStatus = "error";
	const receipt = `<!-- leitwerk-review:${process.id}:1:${state.revision.headSha}:`;
	let reads = 0;
	f.client.listPullRequestReviews = async () => {
		if (++reads === 1) throw new IntegrationHttpError(503, "GitHub unavailable");
		return [
			{
				id: 8,
				state: "CHANGES_REQUESTED",
				user: { login: "reviewer" },
				body: `${receipt}review -->`,
			},
		];
	};
	f.client.listReviewComments = async () => [
		{
			id: 9,
			node_id: "comment-9",
			path: finding.path,
			line: finding.line,
			side: "RIGHT",
			user: { login: "reviewer" },
			body: `${receipt}finding:finding -->`,
		},
	];
	f.client.createPullRequestReview = async () => {
		throw new Error("Supersession performs no review writes");
	};
	f.forceRebase(4, 5);
	expect(await f.pollWithErrors()).toMatchObject({
		errors: [expect.stringContaining("GitHub unavailable")],
	});
	expect(f.processes[0].stateJson).toBe(process.stateJson);
	await f.poll();
	expect(JSON.parse(f.processes[0].stateJson ?? "null")).toMatchObject({
		cycle: 2,
		open: [{ ...finding, commentId: 9, commentNodeId: "comment-9" }],
	});
});

it("leaves retry budget available when the engine rejects the restart", async () => {
	const f = fixture();
	await f.poll();
	const process = f.processes[0];
	process.lifecycleStatus = "error";
	process.selectedTurnId = "publish";
	f.events.unshift({
		eventType: "turn_failed",
		data: { errorSummary: "Transient GitHub PR reviewer failure", turnId: "publish" },
		createdAt: new Date(f.now()).toISOString(),
	} as ProcessEvent);
	f.setRetryResult({ ok: false, code: "retry_target_missing" });
	await f.poll();
	expect(f.retries).toHaveLength(1);
	expect(f.processes[0].metadata?.[RETRY]).toBeNull();
	f.setRetryResult({ ok: true });
	await f.poll();
	expect(f.retries).toHaveLength(2);
	expect(f.processes[0].metadata?.[RETRY]).toMatchObject({ count: 1, turnId: "publish" });
});
