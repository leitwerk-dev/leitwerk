import {
	type PublicationState,
	patchPublicationState,
	publicationObject,
	readPublicationState,
} from "@leitwerk-dev/coding/repository-change-publication";
import type { RepositoryChangeState } from "@leitwerk-dev/coding/repository-change-state";
import {
	conflictEvidence,
	conflictKey,
	validateConflict,
} from "@leitwerk-dev/coding/repository-rebase";
import {
	type GitHubClientLike,
	type GitHubIntegration,
	type GitHubPullRequest,
	githubCheckEvidenceKey,
	resolveGitHubProjectBinding,
} from "@leitwerk-dev/github";
import type {
	CoreServerSetupDeps,
	CurrentStartupFailureEvidence,
	ProcessObservationUpdate,
	ServerExtensionAPI,
} from "@leitwerk-dev/process-sdk";
import {
	type GitHubRepoChangeParams,
	githubRepoChangeParamsCodec,
	isIssueOrigin,
} from "./params.js";

type Mode = "off" | "report" | "apply";
interface Policy {
	terminal: Mode;
	retry: Mode;
	applyFrom: number;
}
type Process = ProcessObservationUpdate["expected"];
const namespace = "githubRepoChange";

function rolloutTime(value: unknown): number {
	if (typeof value !== "string") return Number.NaN;
	const day = /^(\d{4}-\d{2}-\d{2})T.*(?:Z|[+-]\d\d:\d\d)$/.exec(value)?.[1];
	if (!day) return Number.NaN;
	// Date.parse normalizes some impossible days. Compare the local calendar
	// date separately so a valid time zone offset can still cross midnight.
	const midnight = Date.parse(day);
	if (!Number.isFinite(midnight) || new Date(midnight).toISOString().slice(0, 10) !== day)
		return Number.NaN;
	return Date.parse(value);
}

/** @internal */
export function parseStartupRecovery(raw: unknown): Policy {
	const value = publicationObject(raw).startup_recovery;
	if (value !== undefined && (!value || typeof value !== "object" || Array.isArray(value)))
		throw new Error("startup_recovery must be an object");
	const config = publicationObject(value);
	for (const key of Object.keys(config)) {
		if (!["terminal", "retry", "apply_from"].includes(key))
			throw new Error(`Unknown startup_recovery.${key}`);
	}
	function mode(key: string): Mode {
		const value = config[key];
		if (value === undefined) return "off";
		if (value === "off" || value === "report" || value === "apply") return value;
		throw new Error(`startup_recovery.${key} must be off, report or apply`);
	}
	const terminal = mode("terminal"),
		retry = mode("retry");
	const from = config.apply_from;
	const applyFrom = rolloutTime(from);
	if (
		(from !== undefined || terminal === "apply" || retry === "apply") &&
		!Number.isFinite(applyFrom)
	)
		throw new Error(
			"startup_recovery.apply_from must specify a timestamp with a time zone for automatic changes",
		);
	return { terminal, retry, applyFrom };
}

interface Tracking {
	signal: AbortSignal;
	process: Process;
	projectsJson: string;
	params: GitHubRepoChangeParams;
	state: RepositoryChangeState;
	current: PublicationState;
	prNumber: number;
	client: GitHubClientLike;
}

function tracked(
	deps: CoreServerSetupDeps,
	github: GitHubIntegration,
	process: Process,
	signal: AbortSignal,
): Tracking {
	const params = githubRepoChangeParamsCodec.parse(JSON.parse(process.paramsJson ?? "{}"));
	const state: RepositoryChangeState = JSON.parse(process.stateJson ?? "{}");
	const current = readPublicationState(state, namespace);
	const projects = deps.projects.listByInstance(process.id);
	const project = projects.find((p) => p.key === "repo");
	if (!project || projects.length !== 1) throw new Error("Missing GitHub project");
	const binding = resolveGitHubProjectBinding({ process, project });
	const { prNumber } = current;
	if (
		binding.profile !== params.githubProfile ||
		binding.owner !== params.owner ||
		binding.repo !== params.repo ||
		project.repoLocator !== params.repoLocator ||
		project.baseBranch !== params.baseBranch ||
		project.workBranch !== params.workBranch ||
		(isIssueOrigin(params) &&
			publicationObject(project.metadata?.github).issueNumber !== params.issueNumber) ||
		!prNumber ||
		!Number.isSafeInteger(prNumber) ||
		prNumber < 1 ||
		!current.prUrl ||
		!current.headSha ||
		current.stopped ||
		current.noChanges ||
		current.delivery.stage !== "awaiting" ||
		current.delivery.terminalPullRequest ||
		current.delivery.adjustment
	)
		throw new Error("Unverified GitHub publication");
	const client = github.client(binding.profile, signal);
	if (
		client.profile.reviewerOnly ||
		(client.profile.allowedOrganization &&
			client.profile.allowedOrganization.toLowerCase() !== params.owner.toLowerCase())
	)
		throw new Error("GitHub project is outside the configured profile");
	return {
		signal,
		process,
		projectsJson: JSON.stringify(projects),
		params,
		state,
		current,
		prNumber,
		client,
	};
}

async function readPullRequest(t: Tracking) {
	const { params, client, current, prNumber, process } = t;
	t.signal.throwIfAborted();
	const pr = await client.getPullRequest(params.owner, params.repo, prNumber, t.signal);
	t.signal.throwIfAborted();
	verifyRecoveryPullRequest(pr, params, process.id, current);
	return pr;
}

/** Recheck the same binding during observation and immediately before delivery. @internal */
export function verifyRecoveryPullRequest(
	pr: GitHubPullRequest,
	params: GitHubRepoChangeParams,
	processId: string,
	current: PublicationState,
) {
	const markers = pr.body
		?.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.startsWith("Leitwerk process:"));
	const repo = `${params.owner}/${params.repo}`.toLowerCase();
	const matchesRepository = (ref: unknown) => {
		const remote = publicationObject(ref).repo;
		// Lightweight adapters can omit the repository, but an explicit fork
		// or deleted repository cannot prove ownership of the work branch.
		return (
			remote === undefined || String(publicationObject(remote).full_name).toLowerCase() === repo
		);
	};
	if (
		pr.number !== current.prNumber ||
		pr.html_url !== current.prUrl ||
		pr.head.ref !== params.workBranch ||
		pr.base.ref !== params.baseBranch ||
		!matchesRepository(pr.head) ||
		!matchesRepository(pr.base) ||
		!/^[a-f0-9]{40,64}$/i.test(pr.head.sha) ||
		!/^[a-f0-9]{40,64}$/i.test(pr.base.sha) ||
		!["open", "closed"].includes(pr.state) ||
		typeof pr.merged !== "boolean" ||
		(pr.merged && pr.state !== "closed") ||
		markers?.length !== 1 ||
		markers[0] !== `Leitwerk process: ${processId}`
	)
		throw new Error("Unverified GitHub pull request");
}

type Decision =
	| { action: "deliver_merged" | "deliver_closed" | "rearm"; state: RepositoryChangeState }
	| { action: "blocked" | "exhausted" | "waiting" | "review" | "historical" | "retry" };

const freshForMs = 15 * 60_000;

function rearm(t: Tracking, pr: GitHubPullRequest): Decision {
	const { current } = t;
	const sameHead = pr.head.sha === current.headSha;
	// Feedback was consumed when the failed turn was selected. Let the normal
	// source rebuild its batch from the first still-unanswered item.
	const cursors = {
		conversationCursor: current.conversationCursor,
		reviewCursor: current.reviewCursor,
		inlineCursor: current.inlineCursor,
	};
	for (const { kind, id } of current.feedbackIds) {
		const key = `${kind}Cursor` as const;
		cursors[key] = Math.min(cursors[key], id - 1);
	}
	return {
		action: "rearm",
		state: patchPublicationState(t.state, namespace, {
			...cursors,
			feedbackIds: [],
			workBaselineSha: current.workBaselineSha ?? current.headSha,
			lastPublishedHeadSha: current.lastPublishedHeadSha ?? current.headSha,
			headSha: pr.head.sha,
			// Preserve consumed evidence from other repairs on this revision.
			pipeline: sameHead ? current.pipeline : null,
			conflict: null,
			lastConflictKey:
				sameHead && current.repairReason !== "rebase" ? current.lastConflictKey : null,
			repairReason: undefined,
			repairPending: false,
			pendingEvidence: null,
		}),
	};
}

async function repairStillNeeded(
	t: Tracking,
	pr: GitHubPullRequest,
): Promise<"same" | "changed" | "review" | "waiting"> {
	const { current, params, client, prNumber } = t;
	const { owner, repo } = params;
	if (current.repairReason === "rebase") {
		const previous = validateConflict(current.conflict, {
			owner,
			repo,
			prNumber,
			headSha: current.headSha ?? "",
			headBranch: params.workBranch,
			baseBranch: params.baseBranch,
		});
		if (previous.url !== current.prUrl || conflictKey(previous) !== current.lastConflictKey)
			return "review";
	}
	if (pr.head.sha !== current.headSha) return "changed";
	if (t.process.selectedTurnId === "repair_github_checks") {
		if (current.repairReason !== "ci" || !current.pipeline?.evidenceKey) return "review";
		const checks = await client.getCheckSummary(owner, repo, pr.head.sha);
		if (checks.headSha !== pr.head.sha) return "waiting";
		const key = githubCheckEvidenceKey(checks.headSha, checks.failed);
		return checks.status === "failure" && key === current.pipeline.evidenceKey ? "same" : "changed";
	}
	if (current.repairReason === "feedback" && current.feedbackIds.length) {
		const actionable = await client.listActionablePullRequestFeedback(owner, repo, prNumber);
		const active = current.feedbackIds.every(({ kind, id }) =>
			actionable.some((item) => item.kind === kind && item.id === id),
		);
		const newer = actionable.some((item) => item.id > current[`${item.kind}Cursor`]);
		return active && !newer ? "same" : "changed";
	}
	if (current.repairReason !== "rebase" || !current.conflict) return "review";
	if (pr.mergeable == null || !pr.mergeable_state || pr.mergeable_state === "unknown")
		return "waiting";
	const conflict = conflictEvidence({ owner, repo, prNumber, headSha: pr.head.sha }, pr, "github");
	if (!conflict) return "changed";
	// GitHub can report the previous base SHA while its mergeability is already behind.
	const tip = await client.getCommit(owner, repo, params.baseBranch);
	if (!/^[a-f0-9]{40,64}$/i.test(tip.sha)) return "review";
	conflict.baseSha = tip.sha;
	return conflictKey(conflict) === conflictKey(current.conflict) &&
		conflict.reason === current.conflict.reason
		? "same"
		: "changed";
}

function revisionChanged(before: GitHubPullRequest, after: GitHubPullRequest, rebase: boolean) {
	return (
		before.head.sha !== after.head.sha ||
		before.base.sha !== after.base.sha ||
		(rebase &&
			(before.mergeable !== after.mergeable || before.mergeable_state !== after.mergeable_state))
	);
}

async function observeOpen(
	t: Tracking,
	pr: GitHubPullRequest,
	start: CurrentStartupFailureEvidence,
	policy: Policy,
): Promise<Decision> {
	const { current, params, client } = t;
	const age = Date.now() - Date.parse(start.episodeStartedAt);
	if (!(age >= 0 && age < freshForMs)) return { action: "historical" };
	const { status } = start.automaticRetry;
	if (status === "exhausted") return { action: status };
	if (policy.retry === "off" || (status !== "ready" && status !== "waiting"))
		return { action: "blocked" };
	if (current.reconciliationRequired || current.pendingEvidence || current.delivery.feedbackResult)
		return { action: "review" };
	const { owner, repo } = params;
	if (isIssueOrigin(params)) {
		const source = await client.authorizedTrigger(
			owner,
			repo,
			params.issueNumber,
			params.triggerLabel,
			params.doneLabel,
		);
		if (
			!source ||
			source.issue.number !== params.issueNumber ||
			source.issue.html_url !== params.issueUrl
		)
			return { action: "review" };
	}
	const authorized = await readPullRequest(t);
	if (authorized.state === "closed") return terminal(t, authorized);
	const need = await repairStillNeeded(t, authorized);
	if (need === "waiting" || need === "review") return { action: need };
	// Check and feedback pagination can outlive the revision they describe.
	const fresh = await readPullRequest(t);
	if (fresh.state === "closed") return terminal(t, fresh);
	if (Date.now() - Date.parse(start.episodeStartedAt) >= freshForMs)
		return { action: "historical" };
	const rebase = current.repairReason === "rebase";
	if (
		need === "changed" ||
		revisionChanged(pr, authorized, rebase) ||
		revisionChanged(authorized, fresh, rebase)
	)
		return rearm(t, fresh);
	// A provider deadline governs retrying the same repair. Delivery can
	// inspect changed evidence without starting that repair again.
	return { action: status === "waiting" ? "waiting" : "retry" };
}

async function observe(
	t: Tracking,
	start: CurrentStartupFailureEvidence,
	policy: Policy,
): Promise<Decision> {
	const { params, client } = t;
	const pr = await readPullRequest(t);
	if (pr.state === "open" && !pr.merged) return observeOpen(t, pr, start, policy);
	if (isIssueOrigin(params)) {
		const issue = await client.getIssue(params.owner, params.repo, params.issueNumber);
		if (
			issue.number !== params.issueNumber ||
			issue.html_url !== params.issueUrl ||
			"pull_request" in issue
		)
			throw new Error("Unverified GitHub source");
	}
	// A closed, unmerged PR can reopen during the source lookup.
	if (!pr.merged) {
		const fresh = await readPullRequest(t);
		if (fresh.merged || fresh.state !== "closed" || fresh.head.sha !== pr.head.sha)
			return { action: "blocked" };
	}
	return terminal(t, pr);
}

function terminal(t: Tracking, pr: GitHubPullRequest): Decision {
	const terminalPullRequest = {
		number: pr.number,
		html_url: pr.html_url,
		merged: pr.merged,
		merge_commit_sha: pr.merge_commit_sha,
		recoveryHeadSha: pr.head.sha,
	};
	return {
		action: pr.merged ? "deliver_merged" : "deliver_closed",
		state: patchPublicationState(t.state, namespace, {
			pendingEvidence: null,
			delivery: { terminalPullRequest },
		}),
	};
}

interface Watch {
	startId: string;
	nextPoll: number;
	failures: number;
	lastAction?: string;
}

function modeFor(policy: Policy, start: CurrentStartupFailureEvidence, decision: Decision): Mode {
	const setting =
		decision.action === "deliver_merged" || decision.action === "deliver_closed"
			? policy.terminal
			: policy.retry;
	return setting === "apply" && !(Date.parse(start.episodeStartedAt) >= policy.applyFrom)
		? "report"
		: setting;
}

async function apply(
	deps: CoreServerSetupDeps,
	t: Tracking,
	start: CurrentStartupFailureEvidence,
	decision: Decision,
) {
	const { process, projectsJson } = t;
	const observation = {
		expected: process,
		projectsJson,
		...(decision.action === "retry" || decision.action === "rearm"
			? { expiresAt: Date.parse(start.episodeStartedAt) + freshForMs }
			: {}),
	};
	const result =
		decision.action === "retry"
			? await deps.commands.retryStartupAutomatically(process.id, start.startRecordId, {
					observation,
				})
			: "state" in decision
				? await deps.commands.applyProcessObservation(process.id, {
						...observation,
						state: decision.state,
						interrupt: {
							turnId: "deliver_change",
							reason:
								decision.action === "rearm"
									? "GitHub repair evidence changed"
									: "Tracked GitHub pull request reached a terminal state",
						},
					})
				: null;
	if (!result || result.ok) return decision.action;
	if (
		result.code === "model_unavailable" ||
		result.code === "model_stale" ||
		result.code === "turn_not_ready"
	)
		return "waiting";
	if (result.code === "observation_superseded" || result.code === "stale_turn_start")
		return "superseded";
	throw new Error("GitHub recovery was rejected");
}

/** @internal */
export function createStartupRecovery(
	deps: CoreServerSetupDeps,
	github: GitHubIntegration,
	policy: Policy,
	logger?: ServerExtensionAPI["logger"],
) {
	const watches = new Map<string, Watch>();
	return deps.polling.create({
		id: "github-repo-change-startup-recovery",
		isEnabled: () => policy.terminal !== "off" || policy.retry !== "off",
		pollInterval: () => "15s",
		async pollOnce(signal) {
			const errors: string[] = [];
			const due: Array<{ instanceId: string; watch: Watch }> = [];
			const active = new Set<string>();
			const processId = "github_repo_change_process";
			for (const {
				instanceId,
				startRecordId: startId,
				turnId,
			} of deps.listCurrentStartupFailures?.(processId) ?? []) {
				if (turnId !== "revise_from_pull_request_feedback" && turnId !== "repair_github_checks")
					continue;
				const existing = watches.get(instanceId);
				const watch =
					existing?.startId === startId ? existing : { startId, nextPoll: Date.now(), failures: 0 };
				active.add(instanceId);
				watches.set(instanceId, watch);
				if (watch.nextPoll <= Date.now()) due.push({ instanceId, watch });
			}
			for (const id of watches.keys()) if (!active.has(id)) watches.delete(id);
			// Limit work per tick and prefer the longest overdue observations.
			due.sort((a, b) => a.watch.nextPoll - b.watch.nextPoll);
			for (const { instanceId, watch } of due.slice(0, 10)) {
				if (signal?.aborted) break;
				watch.nextPoll = Date.now() + 30_000;
				const context = { instanceId, startRecordId: watch.startId };
				try {
					const process = deps.processes.getById(instanceId);
					const start = deps.inspectCurrentStartupFailure?.(instanceId);
					if (
						process?.processId !== processId ||
						process.currentExecution?.kind !== "worker_start" ||
						process.currentExecution.id !== watch.startId ||
						!start ||
						start.startRecordId !== watch.startId ||
						start.turnId !== process.selectedTurnId
					)
						continue;
					const timeout = AbortSignal.timeout(30_000);
					const readSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
					const t = tracked(deps, github, process, readSignal);
					const decision = await observe(t, start, policy);
					readSignal.throwIfAborted();
					const mode = modeFor(policy, start, decision);
					const action = mode === "apply" ? await apply(deps, t, start, decision) : decision.action;
					watch.failures = 0;
					// Revisit historical reports slowly. Never crowd out new failures
					// with repeated reads of a PR already known to be terminal.
					if (
						action === "historical" ||
						(mode !== "apply" && (action === "deliver_merged" || action === "deliver_closed"))
					)
						watch.nextPoll = Date.now() + 15 * 60_000;
					const deadline = Date.parse(start.automaticRetry.nextRetryAt ?? "");
					if (action === "waiting" && Number.isFinite(deadline))
						watch.nextPoll = Math.min(watch.nextPoll, Math.max(Date.now(), deadline));
					if (watch.lastAction === action || mode === "off") continue;
					watch.lastAction = action;
					const fields = {
						...context,
						prNumber: t.prNumber,
						action,
						mode,
						starts: start.automaticRetry.starts,
						episodeAgeMs: Date.now() - Date.parse(start.episodeStartedAt),
					};
					if (action === "exhausted" || action === "review" || action === "blocked")
						logger?.warn?.(fields, "GitHub startup recovery needs attention");
					else logger?.info?.(fields, "GitHub startup recovery");
				} catch (error) {
					if (signal?.aborted) break;
					const status = publicationObject(error).status;
					const reason =
						typeof status === "number" && Number.isInteger(status)
							? `http_${status}`
							: "unverified";
					const delay = Math.min(750_000, 30_000 * 2 ** Math.min(watch.failures++, 5));
					watch.nextPoll = Date.now() + Math.round(delay * (1 + Math.random() * 0.2));
					if (watch.lastAction !== reason) {
						watch.lastAction = reason;
						errors.push(`${instanceId}:recovery_${reason}`);
						logger?.warn?.(
							{ ...context, reason, nextPoll: watch.nextPoll },
							"GitHub startup recovery could not verify the request",
						);
					}
				}
			}
			return { errors };
		},
	});
}
