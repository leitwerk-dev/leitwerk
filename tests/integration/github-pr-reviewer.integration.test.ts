import { EventEmitter } from "node:events";
import { buildExtensionCatalogFromModules } from "@leitwerk-dev/extension-runtime/testing";
import { gitSshIntegration } from "@leitwerk-dev/git-ssh";
import {
	type GitHubPullRequest,
	type GitHubReviewClient,
	githubReviewIntegration,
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
	const commits: Awaited<ReturnType<GitHubReviewClient["listPullRequestCommits"]>> = [];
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
		getPullRequest: async (owner: string, name: string, number: number) => {
			expect({ owner, name, number }).toEqual({
				owner: repository.owner.login,
				name: repository.name,
				number: pr.number,
			});
			return structuredClone(pr);
		},
		isRepositoryCollaborator: async () => true,
		listIssueEvents: async () => [],
		pullRequestMergeBase: async () => baseSha,
		listPullRequestCommits: async () => [...commits],
	} as unknown as GitHubReviewClient;

	let poll: (() => Promise<unknown>) | undefined;
	let fakeNow = Date.now();
	let spawnCount = 0;
	vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
	onTestFinished(() => vi.useRealTimers());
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
		listen: true,
		inProcessWorkers: false,
		appOverrides: {
			// Hold spawned workers pending so the test drives startup failures deterministically.
			localWorkerSpawnImpl: () => {
				spawnCount++;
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
					api.provide(githubReviewIntegration, {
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

	const waitForAnnounceStart = (expectedSpawnCount: number) =>
		vi.waitFor(() => {
			const proc = deps.processes.getById(instanceId);
			expect(proc).toMatchObject({ selectedTurnId: "announce", lifecycleStatus: "active" });
			if (proc?.currentExecution?.kind !== "worker_start")
				throw new Error("Expected announce worker start");
			const start = deps.turnStarts.getById(proc.currentExecution.id);
			if (start?.state.kind !== "starting") throw new Error("Expected reserved announce start");
			expect(spawnCount).toBe(expectedSpawnCount);
			return start;
		});

	// 2. Transient startup failure (bootstrap_failed: startup_timeout) must use core automatic
	//    startup recovery (retrySource: "automatic") and stop after MAX_STARTUP_STARTS (4).
	for (let attempt = 1; attempt <= 4; attempt++) {
		await waitForAnnounceStart(attempt);
		const res = await deps.processEngine.recordWorkerFailure(instanceId, {
			errorCode: "startup_timeout",
			message: `Worker startup timed out (${attempt})`,
			errorClass: "infrastructure",
		});
		expect(res.ok).toBe(true);
		expect(deps.processes.getById(instanceId)?.lifecycleStatus).toBe("error");
		// Polling supplies evidence; only a supervisor tick can act on it.
		fakeNow += 150_000;
		expect(await poll()).toMatchObject({ errors: [] });
		expect(spawnCount).toBe(attempt);
		await vi.advanceTimersByTimeAsync(5000);
	}
	const starts = deps.turnStarts.listByInstance(instanceId);
	expect(starts).toHaveLength(4);
	const retryEvents = deps.events
		.listByInstance(instanceId, 50)
		.filter((event) => event.eventType === "startup_retry_scheduled");
	expect(retryEvents).toHaveLength(3);
	expect(retryEvents.every((event) => event.data.retrySource === "automatic")).toBe(true);
	// Polling again after exhaustion must NOT reset the startup budget via retryProcess.
	fakeNow += 600_000;
	expect(await poll()).toMatchObject({ errors: [] });
	await vi.advanceTimersByTimeAsync(5000);
	expect(deps.turnStarts.listByInstance(instanceId)).toHaveLength(4);
	expect(deps.processes.getById(instanceId)?.lifecycleStatus).toBe("error");

	// 3. A newer PR commit while errored interrupts via applyProcessObservation to announce.
	const secondSha = addCommit();
	fakeNow += 5_000;
	expect(await poll()).toMatchObject({ errors: [] });
	let proc = deps.processes.getById(instanceId);
	expect(proc?.selectedTurnId).toBe("announce");
	expect(JSON.parse(proc?.stateJson ?? "{}")).toMatchObject({
		cycle: 2,
		revision: { headSha: secondSha },
	});

	// The spawned worker acknowledges its start and reports a paused PR.
	const start = await waitForAnnounceStart(5);
	const lease = deps.leases.getByInstance(instanceId);
	if (!lease) throw new Error("Expected announce worker lease");
	expect(
		deps.leases.compareAndSetBootstrapReceipt(lease.id, {
			kind: "automatic",
			startRecordId: start.id,
			workerLeaseId: lease.id,
			receiptEpoch: "test",
			readyAt: new Date().toISOString(),
		}),
	).toBe("stored");
	expect(
		await deps.processEngine.acceptWorkerTurnStart(instanceId, {
			startRecordId: start.id,
			proposedTurnRecordId: start.proposedTurnRecordId,
			workerLeaseId: lease.id,
		}),
	).toMatchObject({ ok: true });
	const paused = await deps.processEngine.recordTurnOutcome(instanceId, {
		instanceId,
		turnId: "announce",
		turnRecordId: start.proposedTurnRecordId,
		turnType: "automatic",
		outcome: "paused",
		params: {},
	});
	expect(paused.ok, paused.ok ? undefined : paused.message).toBe(true);
	expect(deps.processes.getById(instanceId)).toMatchObject({
		selectedTurnId: "await_revision",
		lifecycleStatus: "waiting",
		currentExecution: null,
	});

	// A rename plus new work refreshes coordinates before the waiting process restarts.
	repository.name = "service-renamed";
	repository.full_name = "acme/service-renamed";
	repository.ssh_url = "git@github.test:acme/service-renamed.git";
	pr.html_url = `${baseUrl}/acme/service-renamed/pull/${pr.number}`;
	const thirdSha = addCommit();
	fakeNow += 5_000;
	expect(await poll()).toMatchObject({ errors: [] });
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
