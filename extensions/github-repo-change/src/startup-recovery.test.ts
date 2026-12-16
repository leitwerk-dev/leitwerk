import { readPublicationState } from "@leitwerk-dev/coding/repository-change-publication";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createStartupRecovery, parseStartupRecovery } from "./startup-recovery.js";

const head = "1".repeat(40);
const base = "2".repeat(40);
const next = "3".repeat(40);
const now = Date.parse("2026-12-01T10:00:00Z");
const enabled = { terminal: "apply", retry: "apply", apply_from: "2026-11-30T00:00:00Z" };

function fixture(config: Record<string, unknown> = enabled) {
	vi.useFakeTimers({ now });
	const params = {
		origin: "issue",
		owner: "team",
		repo: "repo",
		githubProfile: "work",
		sshCredentialRef: "work",
		issueNumber: 10,
		issueUrl: "https://github.test/team/repo/issues/10",
		triggerLabel: "use-leitwerk",
		doneLabel: "leitwerk-done",
		baseBranch: "main",
		workBranch: "feature",
		repoLocator: "git@github.test:team/repo",
		prompt: "Test",
	};
	const issue = {
		number: 10,
		html_url: params.issueUrl,
		state: "open",
		labels: [{ name: "use-leitwerk" }],
	};
	const pr = {
		number: 11,
		state: "closed",
		merged: true,
		merge_commit_sha: next,
		html_url: "https://github.test/team/repo/pull/11",
		body: "Leitwerk process: original",
		head: { ref: "feature", sha: next },
		base: { ref: "main", sha: base },
		mergeable: true,
		mergeable_state: "behind",
	};
	const conflict = {
		owner: "team",
		repo: "repo",
		prNumber: 11,
		headBranch: "feature",
		baseBranch: "main",
		headSha: head,
		baseSha: base,
		reason: "behind",
		url: pr.html_url,
	};
	const remote = {
		headSha: head,
		prNumber: 11,
		prUrl: pr.html_url,
		repairReason: "rebase",
		conflict,
		lastConflictKey: JSON.stringify(["team", "repo", 11, head, base]),
		delivery: { stage: "awaiting", issueLinked: true },
	};
	const process = {
		id: "original",
		processId: "github_repo_change_process",
		currentExecution: { kind: "worker_start", id: "start" },
		lifecycleStatus: "error",
		selectedTurnId: "revise_from_pull_request_feedback",
		paramsJson: JSON.stringify(params),
		stateJson: JSON.stringify({ extensionState: { githubRepoChange: remote } }),
	};
	const project = {
		instanceId: process.id,
		key: "repo",
		repoLocator: params.repoLocator,
		baseBranch: "main",
		workBranch: "feature",
		metadata: { github: { profile: "work", owner: "team", repo: "repo", issueNumber: 10 } },
	};
	const evidence = {
		startRecordId: "start",
		turnId: process.selectedTurnId,
		code: "provider_startup_transient",
		episodeStartedAt: new Date(now - 62_000).toISOString(),
		automaticRetry: {
			status: "ready",
			starts: 1,
			maxStarts: 3,
			nextRetryAt: new Date(now - 30_000).toISOString(),
		},
	};
	const commands = {
		applyProcessObservation: vi.fn().mockResolvedValue({ ok: true }),
		retryStartupAutomatically: vi.fn().mockResolvedValue({ ok: true, data: { status: "retried" } }),
	};
	const client = {
		profile: { allowedOrganization: "team" },
		getPullRequest: vi.fn().mockImplementation(async () => structuredClone(pr)),
		getIssue: vi.fn().mockResolvedValue(issue),
		authorizedTrigger: vi.fn().mockResolvedValue({ issue, eventId: 1, actor: "dev" }),
		getCommit: vi.fn().mockResolvedValue({ sha: base }),
		getCheckSummary: vi.fn(),
		listActionablePullRequestFeedback: vi.fn(),
	};
	const logger = { info: vi.fn(), warn: vi.fn() };
	const inspectCurrentStartupFailure = vi.fn().mockReturnValue(evidence);
	const deps = {
		processes: { getById: () => process },
		listCurrentStartupFailures: () => [
			{
				instanceId: process.id,
				turnId: process.selectedTurnId,
				startRecordId: process.currentExecution.id,
			},
		],
		projects: { listByInstance: () => [project] },
		commands,
		inspectCurrentStartupFailure,
		polling: {
			create: ({ pollOnce }: { pollOnce: (signal?: AbortSignal) => Promise<unknown> }) => ({
				poll: () => pollOnce(shutdown.signal),
			}),
		},
	};
	const shutdown = new AbortController();
	const createClient = vi.fn((_profile: string, _signal?: AbortSignal) => client);
	const service = createStartupRecovery(
		deps as never,
		{ client: createClient } as never,
		parseStartupRecovery({ startup_recovery: config }),
		logger,
	);
	return {
		process,
		project,
		issue,
		pr,
		remote,
		evidence,
		inspectCurrentStartupFailure,
		client,
		createClient,
		commands,
		logger,
		shutdown,
		poll: () => service.poll(),
		open() {
			pr.state = "open";
			pr.merged = false;
			pr.head.sha = head;
		},
	};
}

afterEach(() => vi.useRealTimers());

describe("GitHub repair startup recovery", () => {
	it("cancels a pending GitHub read during shutdown without scheduling delivery", async () => {
		const f = fixture();
		const pending = Promise.withResolvers<never>();
		f.client.getPullRequest.mockImplementationOnce(
			(_owner, _repo, _number, signal: AbortSignal) => {
				signal.addEventListener("abort", () => pending.reject(signal.reason), { once: true });
				return pending.promise;
			},
		);
		const polling = f.poll();
		const signal = f.client.getPullRequest.mock.calls[0][3];
		expect(signal.aborted).toBe(false);
		expect(f.createClient.mock.calls[0][1]?.aborted).toBe(false);
		f.shutdown.abort();
		await expect(polling).resolves.toEqual({ errors: [] });
		expect(signal.aborted).toBe(true);
		expect(f.createClient.mock.calls[0][1]?.aborted).toBe(true);
		expect(f.client.getIssue).not.toHaveBeenCalled();
		expect(f.commands.applyProcessObservation).not.toHaveBeenCalled();
		expect(f.logger.warn).not.toHaveBeenCalled();
	});

	it("backs off repeated read failures without logging remote secrets and later detects the merge", async () => {
		const f = fixture();
		f.client.getPullRequest
			.mockRejectedValueOnce(new Error("secret-token"))
			.mockRejectedValueOnce(new Error("secret-token"));
		await f.poll();
		await f.poll();
		expect(f.client.getPullRequest).toHaveBeenCalledTimes(1);
		expect(f.commands.applyProcessObservation).not.toHaveBeenCalled();
		vi.advanceTimersByTime(40_000);
		await f.poll();
		vi.advanceTimersByTime(40_000);
		await f.poll();
		expect(f.client.getPullRequest).toHaveBeenCalledTimes(2);
		expect(f.logger.warn).toHaveBeenCalledTimes(1);
		expect(JSON.stringify(f.logger.warn.mock.calls)).not.toContain("secret-token");
		vi.advanceTimersByTime(40_000);
		await f.poll();
		expect(f.commands.applyProcessObservation).toHaveBeenCalledOnce();
	});

	it("alerts once at exhaustion and keeps watching for PR closure", async () => {
		const f = fixture();
		f.open();
		f.evidence.automaticRetry.status = "exhausted";
		for (let i = 0; i < 3; i++) {
			await f.poll();
			vi.advanceTimersByTime(40_000);
		}
		expect(f.logger.warn).toHaveBeenCalledTimes(1);
		expect(f.client.getCommit).not.toHaveBeenCalled();
		expect(f.client.authorizedTrigger).not.toHaveBeenCalled();
		f.pr.state = "closed";
		await f.poll();
		expect(f.commands.applyProcessObservation).toHaveBeenCalledOnce();
	});

	it("defaults to off and requires an explicit cutoff before applying changes", () => {
		expect(parseStartupRecovery(undefined)).toMatchObject({ terminal: "off", retry: "off" });
		expect(() => parseStartupRecovery({ startup_recovery: { terminal: "apply" } })).toThrow(
			/apply_from/,
		);
		expect(() => parseStartupRecovery({ startup_recovery: { retry: "automatic" } })).toThrow(
			/retry/,
		);
		const policy = (apply_from: string) =>
			parseStartupRecovery({ startup_recovery: { ...enabled, apply_from } });
		expect(() => policy("2026-02-29T10:00:00Z")).toThrow(/apply_from/);
		expect(() => policy("2026-04-31T23:00:00-03:00")).toThrow(/apply_from/);
		expect(policy("2028-02-29T23:00:00-03:00").applyFrom).toBe(Date.UTC(2028, 2, 1, 2));
	});
	it("keeps historical and separately disabled actions read-only", async () => {
		for (const config of [
			{ ...enabled, terminal: "off" },
			{ ...enabled, apply_from: "2026-12-01T10:00:00Z" },
		]) {
			const f = fixture(config);
			await f.poll();
			expect(f.commands.applyProcessObservation).not.toHaveBeenCalled();
		}
		const f = fixture({ ...enabled, retry: "off" });
		f.open();
		await f.poll();
		expect(f.commands.retryStartupAutomatically).not.toHaveBeenCalled();
	});
	it.each([
		"feedback",
		"ci",
	])("retries %s only while the original evidence is still actionable", async (reason) => {
		for (const unchanged of [true, false]) {
			const f = fixture();
			f.open();
			if (reason === "ci") f.evidence.turnId = f.process.selectedTurnId = "repair_github_checks";
			const repair =
				reason === "ci"
					? { pipeline: { headSha: head, status: "failure", evidenceKey: `${head}:run` } }
					: {
							feedbackIds: [
								{ kind: "conversation", id: 12 },
								{ kind: "conversation", id: 15 },
							],
							conversationCursor: 15,
						};
			f.process.stateJson = JSON.stringify({
				extensionState: {
					githubRepoChange: {
						...f.remote,
						conflict: null,
						repairReason: reason,
						...repair,
					},
				},
			});
			f.client.getCheckSummary.mockResolvedValue({
				headSha: head,
				status: "failure",
				failed: [{ url: unchanged ? "run" : "other" }],
			});
			f.client.listActionablePullRequestFeedback.mockResolvedValue(
				unchanged ? repair.feedbackIds : [{ kind: "conversation", id: 15 }],
			);
			await f.poll();
			if (unchanged) expect(f.commands.retryStartupAutomatically).toHaveBeenCalledOnce();
			else {
				expect(f.commands.retryStartupAutomatically).not.toHaveBeenCalled();
				const state = f.commands.applyProcessObservation.mock.calls[0][1].state;
				expect(readPublicationState(state, "githubRepoChange")).toMatchObject({
					pipeline: repair.pipeline ?? null,
					feedbackIds: [],
					...(reason === "feedback" ? { conversationCursor: 11 } : {}),
				});
			}
		}
	});

	it.each([
		"push",
		"merge",
	])("rechecks the PR after a %s during check pagination", async (change) => {
		const f = fixture();
		f.open();
		f.evidence.turnId = f.process.selectedTurnId = "repair_github_checks";
		const pipeline = { headSha: head, status: "failure", evidenceKey: `${head}:run` };
		f.process.stateJson = JSON.stringify({
			extensionState: {
				githubRepoChange: { ...f.remote, conflict: null, repairReason: "ci", pipeline },
			},
		});
		f.client.getCheckSummary.mockImplementationOnce(async () => {
			if (change === "push") f.pr.head.sha = next;
			else {
				f.pr.state = "closed";
				f.pr.merged = true;
			}
			return { headSha: head, status: "failure", failed: [{ url: "run" }] };
		});
		await f.poll();
		expect(f.commands.retryStartupAutomatically).not.toHaveBeenCalled();
		const observation = f.commands.applyProcessObservation.mock.calls[0][1];
		const state = readPublicationState(observation.state, "githubRepoChange");
		if (change === "push") expect(state).toMatchObject({ headSha: next, pipeline: null });
		else expect(state.delivery.terminalPullRequest).toMatchObject({ merged: true });
	});

	it("retains a consumed CI failure when a conflict resolves on the same head", async () => {
		const f = fixture();
		f.open();
		f.pr.mergeable_state = "clean";
		const pipeline = { headSha: head, status: "failure", evidenceKey: `${head}:run` };
		f.process.stateJson = JSON.stringify({
			extensionState: { githubRepoChange: { ...f.remote, pipeline, ciRecoveryCycles: 1 } },
		});
		await f.poll();
		const observation = f.commands.applyProcessObservation.mock.calls[0][1];
		expect(readPublicationState(observation.state, "githubRepoChange")).toMatchObject({
			pipeline,
			ciRecoveryCycles: 1,
		});
	});

	it("keeps the consumed CI failure when only the base changes during authorization", async () => {
		const f = fixture();
		f.open();
		f.evidence.turnId = f.process.selectedTurnId = "repair_github_checks";
		const pipeline = { headSha: head, status: "failure", evidenceKey: `${head}:run` };
		f.process.stateJson = JSON.stringify({
			extensionState: {
				githubRepoChange: { ...f.remote, conflict: null, repairReason: "ci", pipeline },
			},
		});
		f.client.authorizedTrigger.mockImplementationOnce(async () => {
			f.pr.base.sha = next;
			return { issue: f.issue };
		});
		f.client.getCheckSummary.mockResolvedValue({
			headSha: head,
			status: "failure",
			failed: [{ url: "run" }],
		});
		await f.poll();
		expect(f.commands.retryStartupAutomatically).not.toHaveBeenCalled();
		const observation = f.commands.applyProcessObservation.mock.calls[0][1];
		expect(readPublicationState(observation.state, "githubRepoChange").pipeline).toMatchObject(
			pipeline,
		);
	});

	it("rechecks feedback added during authorization before retrying an unchanged head", async () => {
		const f = fixture();
		f.open();
		const feedbackIds = [{ kind: "conversation", id: 12 }];
		f.process.stateJson = JSON.stringify({
			extensionState: {
				githubRepoChange: {
					...f.remote,
					conflict: null,
					repairReason: "feedback",
					feedbackIds,
					conversationCursor: 12,
				},
			},
		});
		f.client.listActionablePullRequestFeedback.mockResolvedValue(feedbackIds);
		f.client.authorizedTrigger.mockImplementationOnce(async () => {
			f.client.listActionablePullRequestFeedback.mockResolvedValue([
				...feedbackIds,
				{ kind: "conversation", id: 13 },
			]);
			return { issue: f.issue };
		});
		await f.poll();
		expect(f.commands.retryStartupAutomatically).not.toHaveBeenCalled();
		expect(f.commands.applyProcessObservation).toHaveBeenCalledOnce();
	});

	it.each([
		"head",
		"resolved",
		"unchanged",
		"cancelled",
	])("checks changed evidence during a long provider delay (%s)", async (change) => {
		const f = fixture();
		f.open();
		f.evidence.automaticRetry.status = "waiting";
		f.evidence.automaticRetry.nextRetryAt = new Date(now + 20 * 60_000).toISOString();
		if (change === "head" || change === "cancelled") f.pr.head.sha = next;
		if (change === "resolved") f.pr.mergeable_state = "clean";
		if (change === "cancelled") f.client.authorizedTrigger.mockResolvedValue(null);
		await f.poll();
		expect(f.commands.retryStartupAutomatically).not.toHaveBeenCalled();
		if (change === "head" || change === "resolved") {
			expect(f.commands.applyProcessObservation).toHaveBeenCalledWith(
				"original",
				expect.objectContaining({
					expiresAt: now + 838_000,
					interrupt: expect.objectContaining({ turnId: "deliver_change" }),
				}),
			);
		} else expect(f.commands.applyProcessObservation).not.toHaveBeenCalled();
	});

	it("delivers a merge that races with an open PR check", async () => {
		const f = fixture();
		f.client.getPullRequest.mockResolvedValueOnce({
			...f.pr,
			merged: false,
			state: "open",
			head: { ref: "feature", sha: head },
		});
		await f.poll();
		expect(f.commands.retryStartupAutomatically).not.toHaveBeenCalled();
		expect(f.commands.applyProcessObservation).toHaveBeenCalledOnce();
		expect(
			readPublicationState(
				f.commands.applyProcessObservation.mock.calls[0][1].state,
				"githubRepoChange",
			).delivery.terminalPullRequest?.merged,
		).toBe(true);
	});
	it("rechecks pending mergeability on the final tick of an open PR's retry window", async () => {
		const f = fixture();
		f.open();
		f.evidence.episodeStartedAt = new Date(now - 880_000).toISOString();
		f.pr.mergeable_state = "unknown";
		await f.poll();
		expect(f.commands.retryStartupAutomatically).not.toHaveBeenCalled();
		f.pr.mergeable_state = "behind";
		vi.advanceTimersByTime(15_000);
		await f.poll();
		expect(f.commands.retryStartupAutomatically).toHaveBeenCalledWith("original", "start", {
			observation: expect.objectContaining({ expiresAt: now + 20_000 }),
		});
	});

	it("asks the engine to retry only after revalidating the source, PR and live base tip", async () => {
		const f = fixture();
		f.open();
		await f.poll();
		expect(f.client.authorizedTrigger).toHaveBeenCalledWith(
			"team",
			"repo",
			10,
			"use-leitwerk",
			"leitwerk-done",
		);
		expect(f.client.getCommit).toHaveBeenCalledWith("team", "repo", "main");
		expect(f.commands.retryStartupAutomatically).toHaveBeenCalledWith("original", "start", {
			observation: {
				expected: f.process,
				projectsJson: JSON.stringify([f.project]),
				expiresAt: now + 838_000,
			},
		});
		expect(f.commands.applyProcessObservation).not.toHaveBeenCalled();
	});

	it.each([
		"head",
		"base",
		"resolved",
	])("rearms delivery when %s changed instead of retrying stale evidence", async (change) => {
		const f = fixture();
		f.open();
		if (change === "head") f.pr.head.sha = next;
		if (change === "base") f.client.getCommit.mockResolvedValue({ sha: next });
		if (change === "resolved") f.pr.mergeable_state = "clean";
		await f.poll();
		expect(f.commands.retryStartupAutomatically).not.toHaveBeenCalled();
		expect(f.commands.applyProcessObservation).toHaveBeenCalledOnce();
		const observation = f.commands.applyProcessObservation.mock.calls[0][1];
		expect(observation.interrupt.turnId).toBe("deliver_change");
		expect(observation.expiresAt).toBe(now + 838_000);
		expect(readPublicationState(observation.state, "githubRepoChange")).toMatchObject({
			headSha: f.pr.head.sha,
			workBaselineSha: head,
			conflict: null,
			lastConflictKey: null,
			pendingEvidence: null,
			delivery: { stage: "awaiting", terminalPullRequest: null },
		});
	});

	it.each([
		"cancelled",
		"unresolved",
		"exhausted",
		"blocked",
		"old",
		"not due",
		"accepted",
		"different project",
		"different process",
		"ambiguous process",
		"foreign head",
		"contradictory status",
		"mismatched branch",
		"mismatched conflict",
		"operator",
	])("suppresses further coding when %s", async (reason) => {
		const f = fixture();
		f.open();
		if (reason === "cancelled") f.client.authorizedTrigger.mockResolvedValue(null);
		if (reason === "unresolved") f.pr.mergeable_state = "unknown";
		if (reason === "exhausted" || reason === "blocked") f.evidence.automaticRetry.status = reason;
		if (reason === "old") f.evidence.episodeStartedAt = new Date(now - 3600_000).toISOString();
		if (reason === "not due") f.evidence.automaticRetry.status = "waiting";
		if (reason === "accepted") f.inspectCurrentStartupFailure.mockReturnValue(null);
		if (reason === "different project") f.project.metadata.github.profile = "other";
		if (reason === "different process") f.pr.body = "Leitwerk process: somebody-else";
		if (reason === "ambiguous process") f.pr.body += "\nLeitwerk process: somebody-else";
		if (reason === "foreign head") Object.assign(f.pr.head, { repo: { full_name: "fork/repo" } });
		if (reason === "contradictory status") f.pr.merged = true;
		if (reason === "mismatched branch" || reason === "mismatched conflict") {
			if (reason === "mismatched branch") f.remote.conflict.headBranch = "other";
			else f.remote.lastConflictKey = "other";
			f.process.stateJson = JSON.stringify({ extensionState: { githubRepoChange: f.remote } });
		}
		if (reason === "operator") f.process.selectedTurnId = "ci_operator_action";
		await f.poll();
		expect(f.commands.applyProcessObservation).not.toHaveBeenCalled();
		expect(f.commands.retryStartupAutomatically).not.toHaveBeenCalled();
	});
	it.each([
		true,
		false,
	])("delivers a closed PR with a different head and supersedes pending evidence (merged %s)", async (merged) => {
		const f = fixture();
		f.pr.merged = merged;
		f.evidence.code = "bootstrap_failed";
		f.evidence.automaticRetry.status = "blocked";
		f.process.stateJson = JSON.stringify({
			extensionState: { githubRepoChange: { ...f.remote, pendingEvidence: { kind: "cancelled" } } },
		});
		f.issue.labels = [];
		await f.poll();
		expect(f.commands.applyProcessObservation).toHaveBeenCalledWith(
			"original",
			expect.objectContaining({
				expected: f.process,
				projectsJson: JSON.stringify([f.project]),
				interrupt: expect.objectContaining({ turnId: "deliver_change" }),
			}),
		);
		expect(f.commands.applyProcessObservation.mock.calls[0][1].expiresAt).toBeUndefined();
		const nextState = readPublicationState(
			f.commands.applyProcessObservation.mock.calls[0][1].state,
			"githubRepoChange",
		);
		expect(nextState.pendingEvidence).toBeNull();
		expect(nextState.delivery.terminalPullRequest).toMatchObject({ number: 11, merged });
		expect(f.commands.retryStartupAutomatically).not.toHaveBeenCalled();
	});

	it("reports historical terminal decisions without scheduling a turn", async () => {
		const f = fixture({ terminal: "report" });
		await f.poll();
		vi.advanceTimersByTime(60_000);
		await f.poll();
		expect(f.client.getPullRequest).toHaveBeenCalledOnce();
		expect(f.logger.info).toHaveBeenCalledWith(
			expect.objectContaining({
				instanceId: "original",
				action: "deliver_merged",
				mode: "report",
				episodeAgeMs: 62_000,
			}),
			expect.any(String),
		);
		expect(f.commands.applyProcessObservation).not.toHaveBeenCalled();
		expect(f.commands.retryStartupAutomatically).not.toHaveBeenCalled();
	});
});
