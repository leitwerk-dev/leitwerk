import { EventEmitter } from "node:events";
import { buildExtensionCatalogFromModules } from "@leitwerk-dev/extension-runtime/testing";
import { gitSshIntegration } from "@leitwerk-dev/git-ssh";
import {
	type GitHubClientLike,
	type GitHubPullRequest,
	githubIntegration,
} from "@leitwerk-dev/github";
import githubPrReviewer from "@leitwerk-dev/github-pr-reviewer";
import { coreHostCapabilities } from "@leitwerk-dev/process-sdk";
import { createPersistentIntegrationFixture } from "@leitwerk-dev/test-support/integration";
import { expect, it, onTestFinished, vi } from "vitest";

it("coordinates admission, automatic startup recovery, error interruption, and rename restarts against real ProcessEngine", async () => {
	const baseUrl = "https://github.test";
	const baseSha = "a".repeat(40);
	const repository = {
		id: 1,
		name: "service",
		full_name: "acme/service",
		owner: { login: "acme" },
		ssh_url: "git@github.test:acme/service.git",
		archived: false,
	};
	const pr: GitHubPullRequest = {
		number: 2,
		title: "Add feature",
		body: "Details",
		state: "open",
		draft: false,
		merged: false,
		merge_commit_sha: null,
		html_url: `${baseUrl}/acme/service/pull/2`,
		user: { login: "acme" },
		head: { ref: "feature", sha: baseSha },
		base: { ref: "main", sha: baseSha },
		commits: 0,
	};
	const commits: Awaited<ReturnType<GitHubClientLike["listPullRequestCommits"]>> = [];
	const addCommit = () => {
		const sha = String(commits.length + 1).repeat(40);
		commits.push({ sha, parents: [{ sha: pr.head.sha }], commit: { author: null, message: sha } });
		pr.commits = commits.length;
		pr.head.sha = sha;
		return sha;
	};
	addCommit();
	// Only GitHub reads are faked; process state and startup recovery use the real engine.
	const client = {
		profile: { apiBaseUrl: baseUrl, botLogin: "reviewer", reviewerOnly: true },
		resolveGitIdentity: async () => ({ login: "reviewer" }),
		getRepository: async () => repository,
		getRepositoryById: async (id: number) => {
			expect(id).toBe(repository.id);
			return repository;
		},
		listPullRequests: async () => [pr],
		getPullRequest: async () => pr,
		isRepositoryCollaborator: async () => true,
		listIssueEvents: async () => [],
		pullRequestMergeBase: async () => baseSha,
		listPullRequestCommits: async () => [...commits],
	} as unknown as GitHubClientLike;

	let poll: (() => Promise<unknown>) | undefined;
	let fakeNow = Date.now();
	const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
	onTestFinished(() => nowSpy.mockRestore());

	const storage = createPersistentIntegrationFixture("leitwerk-gh-reviewer-int-", (config) => {
		config.process_configs = {
			...config.process_configs,
			github_pr_reviewer_process: {
				watchers: {
					review: {
						enabled: true,
						profile: "reviewer",
						ssh_credential_ref: "reader",
						repositories: ["acme/service"],
						poll_interval: "1ms",
					},
				},
			},
		};
	});
	onTestFinished(() => storage.dispose());

	const harness = await storage.open({
		listen: false,
		inProcessWorkers: false,
		appOverrides: {
			// Hold spawned workers pending so the test drives startup failures deterministically.
			localWorkerSpawnImpl: () => {
				const child = new EventEmitter() as EventEmitter & {
					pid: number;
					killed: boolean;
					exitCode: number | null;
					signalCode: NodeJS.Signals | null;
					kill: (signal?: NodeJS.Signals) => boolean;
				};
				child.pid = 999_999;
				child.killed = false;
				child.exitCode = null;
				child.signalCode = null;
				child.kill = (signal = "SIGTERM") => {
					if (child.killed) return false;
					child.killed = true;
					child.signalCode = signal;
					queueMicrotask(() => child.emit("exit", null, signal));
					return true;
				};
				return child as never;
			},
		},
		extensionCatalog: buildExtensionCatalogFromModules([
			{
				manifest: { id: "github", version: "1.0.0" },
				setupServer(api) {
					api.provide(githubIntegration, {
						profiles: () => ["reviewer"],
						client: () => client,
					});
				},
			},
			{
				manifest: { id: "git-ssh", version: "1.0.0" },
				setupServer(api) {
					const core = api.get(coreHostCapabilities.serverSetup);
					if (core && !Array.isArray(core)) {
						core.polling = {
							create({ id, pollOnce }) {
								if (id === "github-pr-reviewer") poll = pollOnce;
								return { poll: pollOnce };
							},
						};
						core.repositoryCredentials.register({
							kind: "git_ssh",
							resolve: (ref) =>
								ref === "reader"
									? { privateKey: "test-key", knownHosts: "github.test ssh-ed25519 AAAA" }
									: null,
						});
					}
					api.provide(gitSshIntegration, {
						profiles: () => ["reader"],
						isReadOnly: (ref) => ref === "reader",
						preflight: async () => ({ ok: true }),
					});
				},
			},
			githubPrReviewer,
		]),
	});
	const deps = harness.ctx.deps;
	if (!poll) throw new Error("Expected github-pr-reviewer poller");

	// 1. Watcher admits the ready PR and creates a durable process + project.
	expect(await poll()).toMatchObject({ errors: [] });
	const created = deps.processes.listAll();
	expect(created).toHaveLength(1);
	const instanceId = created[0].id;
	expect(created[0]).toMatchObject({
		processId: "github_pr_reviewer_process",
		selectedTurnId: "announce",
	});
	expect(deps.projects.listByInstance(instanceId)).toHaveLength(1);
	const watchersResponse = await harness.ctx.app.inject({ url: "/api/watchers" });
	expect(watchersResponse.statusCode).toBe(200);
	expect(watchersResponse.json().watchers).toContainEqual(
		expect.objectContaining({
			processId: "github_pr_reviewer_process",
			watcherId: "review",
			status: "healthy",
			targetSummary: expect.stringContaining("acme/service"),
			recentChecks: [expect.objectContaining({ matched: 1, started: 1, error: null })],
		}),
	);

	// Resolve the initial waitFor(() => true) on announce so a real worker_start is reserved.
	await deps.turnWaitService?.evaluateAll();
	let proc = deps.processes.getById(instanceId);
	expect(proc?.lifecycleStatus).toBe("active");
	expect(proc?.currentExecution?.kind).toBe("worker_start");

	// 2. Transient startup failure (bootstrap_failed: startup_timeout) must use core automatic
	//    startup recovery (retrySource: "automatic") and stop after MAX_STARTUP_STARTS (3).
	for (let attempt = 1; attempt <= 3; attempt++) {
		const res = await deps.processEngine.recordWorkerFailure(instanceId, {
			errorCode: "startup_timeout",
			message: `Worker startup timed out (${attempt})`,
			errorClass: "infrastructure",
		});
		expect(res.ok).toBe(true);
		expect(deps.processes.getById(instanceId)?.lifecycleStatus).toBe("error");
		// Advance past exponential startup backoff (30s, 60s, 120s).
		fakeNow += 120_000;
		await poll();
	}
	const starts = deps.turnStarts.listByInstance(instanceId);
	expect(starts).toHaveLength(3);
	const retryEvents = deps.events
		.listByInstance(instanceId, 50)
		.filter((event) => event.eventType === "startup_retry_scheduled");
	expect(retryEvents).toHaveLength(2);
	expect(retryEvents.every((event) => event.data.retrySource === "automatic")).toBe(true);
	// Polling again after exhaustion must NOT reset the startup budget via retryProcess.
	fakeNow += 600_000;
	await poll();
	expect(deps.turnStarts.listByInstance(instanceId)).toHaveLength(3);
	expect(deps.processes.getById(instanceId)?.lifecycleStatus).toBe("error");

	// 3. A newer PR commit while errored interrupts via applyProcessObservation to announce.
	const secondSha = addCommit();
	fakeNow += 5_000;
	await poll();
	proc = deps.processes.getById(instanceId);
	expect(proc?.selectedTurnId).toBe("announce");
	expect(JSON.parse(proc?.stateJson ?? "{}")).toMatchObject({
		cycle: 2,
		revision: { headSha: secondSha },
	});

	// Let the interrupted turn's worker start settle before simulating a completed cycle.
	await vi.waitFor(() =>
		expect(deps.processes.getById(instanceId)?.lifecycleStatus).toBe("active"),
	);
	// A rename plus new work refreshes coordinates before the waiting process restarts.
	deps.processes.update(instanceId, {
		selectedTurnId: "await_revision",
		lifecycleStatus: "waiting",
		currentExecution: null,
	});
	repository.name = "service-renamed";
	repository.full_name = "acme/service-renamed";
	repository.ssh_url = "git@github.test:acme/service-renamed.git";
	pr.html_url = `${baseUrl}/acme/service-renamed/pull/${pr.number}`;
	const thirdSha = addCommit();
	fakeNow += 5_000;
	await poll();
	proc = deps.processes.getById(instanceId);
	expect(proc?.selectedTurnId).toBe("announce");
	expect(proc?.externalUrl).toBe(pr.html_url);
	expect(deps.projects.listByInstance(instanceId)[0]).toMatchObject({
		repoLocator: repository.ssh_url,
		externalUrl: pr.html_url,
	});
	expect(JSON.parse(proc?.stateJson ?? "{}")).toMatchObject({
		cycle: 3,
		revision: { headSha: thirdSha },
	});
});
