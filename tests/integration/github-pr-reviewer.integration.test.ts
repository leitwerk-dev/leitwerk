import { EventEmitter } from "node:events";
import { mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildExtensionCatalogFromModules } from "@leitwerk-dev/extension-runtime/testing";
import { gitSshIntegration } from "@leitwerk-dev/git-ssh";
import { githubIntegration } from "@leitwerk-dev/github";
import { LocalGitHubAdapter } from "@leitwerk-dev/github/testing";
import githubPrReviewer from "@leitwerk-dev/github-pr-reviewer";
import {
	type CoreServerSetupDeps,
	coreHostCapabilities,
	type LeitwerkExtensionModule,
} from "@leitwerk-dev/process-sdk";
import { createPersistentIntegrationFixture } from "@leitwerk-dev/test-support/integration";
import { expect, it, onTestFinished, vi } from "vitest";

it("coordinates admission, automatic startup recovery, error interruption, and rename restarts against real ProcessEngine", async () => {
	const adapterRoot = mkdtempSync(path.join(tmpdir(), "gh-reviewer-int-"));
	onTestFinished(() => rmSync(adapterRoot, { recursive: true, force: true }));
	const adapter = new LocalGitHubAdapter({
		root: adapterRoot,
		baseUrl: "https://github.test",
		botLogin: "reviewer",
		reviewerOnly: true,
		seeds: [{ owner: "acme", name: "service" }],
	});
	const seeded = adapter.repo("acme", "service");
	const git = (args: string[]) => adapter.git.run(seeded.repository.ssh_url, args);
	const commitOnFeature = (parent: string, message: string) => {
		const tree = git(["rev-parse", `${parent}^{tree}`]);
		const sha = git(["commit-tree", tree, "-p", parent, "-m", message]);
		git(["update-ref", "refs/heads/feature", sha]);
		return sha;
	};
	commitOnFeature("main", "Initial feature");
	const pr = await adapter.client().createPullRequest("acme", "service", {
		title: "Add feature",
		body: "Details",
		head: "feature",
		base: "main",
	});
	seeded.pulls[0].user = { login: "acme" };

	let pollReviewer: (() => Promise<unknown>) | undefined;
	const tappedReviewer: LeitwerkExtensionModule = {
		...githubPrReviewer,
		setupServer(api, config) {
			const originalRequire = api.require.bind(api);
			const wrappedApi = {
				...api,
				require(token: unknown) {
					const value = originalRequire(token as never);
					if (token !== coreHostCapabilities.serverSetup) return value;
					const core = value as CoreServerSetupDeps;
					return {
						...core,
						polling: {
							...core.polling,
							create(registration) {
								const registered = core.polling.create(registration);
								if (registration.id === "github-pr-reviewer") pollReviewer = registered.poll;
								return registered;
							},
						},
					} satisfies CoreServerSetupDeps;
				},
			} as typeof api;
			githubPrReviewer.setupServer?.(wrappedApi, config);
		},
	};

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
						client: () => adapter.client(),
					});
				},
			},
			{
				manifest: { id: "git-ssh", version: "1.0.0" },
				setupServer(api) {
					const core = api.get(coreHostCapabilities.serverSetup);
					if (core && !Array.isArray(core)) {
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
			tappedReviewer,
		]),
	});
	const deps = harness.ctx.deps;
	if (!pollReviewer) throw new Error("Expected github-pr-reviewer poller");
	const poll = async () => {
		await new Promise((resolve) => setTimeout(resolve, 5));
		return pollReviewer?.();
	};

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

	// Resolve the initial waitFor(() => true) on announce so a real worker_start is reserved.
	await deps.turnWaitService?.evaluateAll();
	let proc = deps.processes.getById(instanceId);
	expect(proc?.lifecycleStatus).toBe("active");
	expect(proc?.currentExecution?.kind).toBe("worker_start");

	// 2. Transient startup failure (bootstrap_failed: startup_timeout) must use core automatic
	//    startup recovery (retrySource: "automatic") and stop after MAX_STARTUP_STARTS (3).
	let fakeNow = Date.now();
	const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
	onTestFinished(() => nowSpy.mockRestore());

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
	const secondSha = commitOnFeature("feature", "Follow-up fix");
	fakeNow += 5_000;
	await poll();
	proc = deps.processes.getById(instanceId);
	expect(proc?.selectedTurnId).toBe("announce");
	expect(JSON.parse(proc?.stateJson ?? "{}")).toMatchObject({
		cycle: 2,
		revision: { headSha: secondSha },
	});

	// 4. Waiting on await_revision: repo rename + new commit refreshes project coordinates and
	//    restarts cleanly via CAS startProcess.
	deps.processes.update(instanceId, {
		selectedTurnId: "await_revision",
		lifecycleStatus: "waiting",
		currentExecution: null,
	});
	const renamedRepoPath = path.join(adapterRoot, "service-renamed.git");
	renameSync(seeded.repository.ssh_url, renamedRepoPath);
	seeded.repository.name = "service-renamed";
	seeded.repository.full_name = "acme/service-renamed";
	seeded.repository.ssh_url = renamedRepoPath;
	seeded.pulls[0].html_url = `https://github.test/acme/service-renamed/pull/${pr.number}`;
	const thirdSha = commitOnFeature("feature", "After rename");
	fakeNow += 5_000;
	await poll();
	proc = deps.processes.getById(instanceId);
	expect(proc?.selectedTurnId).toBe("announce");
	expect(proc?.externalUrl).toBe(seeded.pulls[0].html_url);
	expect(deps.projects.listByInstance(instanceId)[0]).toMatchObject({
		repoLocator: seeded.repository.ssh_url,
		externalUrl: seeded.pulls[0].html_url,
	});
	expect(JSON.parse(proc?.stateJson ?? "{}")).toMatchObject({
		cycle: 3,
		revision: { headSha: thirdSha },
	});
});
