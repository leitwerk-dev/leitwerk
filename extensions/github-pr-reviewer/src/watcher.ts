import { isTransientWorkerStartupCode, type ProcessInstance } from "@leitwerk-dev/domain";
import { createGitSshPreparationCheck, type GitSshIntegration } from "@leitwerk-dev/git-ssh";
import {
	type GitHubClientLike,
	type GitHubIntegration,
	type GitHubRepository,
	GitHubRepositoryScopeError,
	type GitHubSearchCursor,
	GitHubSearchThrottle,
} from "@leitwerk-dev/github";
import {
	type CoreServerSetupDeps,
	IntegrationHttpError,
	runProcessWatcherCheck,
} from "@leitwerk-dev/process-sdk";
import { createPollSchedule, emptyPollResult } from "@leitwerk-dev/watcher-utils";
import { captureRevision, requiresReview } from "./revision.js";
import {
	AWAIT,
	admissionId,
	PROCESS_ID,
	RETRY,
	type ReviewTarget,
	source,
	WATCHER_TICK_MS,
} from "./scope.js";
import { httpStatus, readTarget, recoverPublishedReview, reviewerClient } from "./server-tools.js";
import { initialState, paramsCodec, stateCodec } from "./state.js";

const live = (process: ProcessInstance) =>
	!["aborted", "completed"].includes(process.lifecycleStatus);
const errorText = (error: unknown) =>
	error instanceof Error ? error.message : "GitHub reviewer poll failed";
const retryDelay = (failures: number) => Math.min(300_000, 30_000 * 2 ** Math.min(failures, 4));

async function findRepository(client: GitHubClientLike, coords: string) {
	const [owner, name] = coords.split("/");
	try {
		return await client.getRepository(owner, name);
	} catch (error) {
		if (!httpStatus(error, 404) && !(error instanceof GitHubRepositoryScopeError)) throw error;
	}
}

interface SearchProgress {
	scope: string;
	tag: number;
	cursor?: GitHubSearchCursor;
	matches: Set<string>;
	matchError?: unknown;
}

/** @internal */
export function registerReviewerWatcher(
	deps: CoreServerSetupDeps,
	github: GitHubIntegration,
	ssh: GitSshIntegration,
	now = Date.now,
) {
	const due = createPollSchedule(now);
	const searchBackoff = new Map<string, { until: number; failures: number; error: unknown }>();
	const searchProgress = new Map<string, SearchProgress>();
	const verified = new Set<string>();
	return deps.polling.create({
		id: "github-pr-reviewer",
		defaultIntervalMs: WATCHER_TICK_MS,
		pollInterval: () => `${WATCHER_TICK_MS}ms`,
		isEnabled: () => true,
		async pollOnce() {
			const result = emptyPollResult();
			const watchers = deps.processWatchers?.listBySource(source) ?? [];
			for (const watcher of watchers) {
				if (!watcher.enabled) continue;
				const config = watcher.config;
				const watcherKey = `${watcher.processId}:${watcher.watcherId}`;
				if (!due(watcherKey, config.pollInterval)) continue;
				let client: GitHubClientLike;
				try {
					if (!ssh.isReadOnly?.(config.sshCredentialRef))
						throw new Error("GitHub reviewer requires a dedicated read_only git-ssh credential");
					client = reviewerClient(github, config.profile);
					if (!verified.has(config.profile)) {
						await client.resolveGitIdentity(config.profile);
						verified.add(config.profile);
					}
				} catch (error) {
					await runProcessWatcherCheck(deps, watcher, result, async () => {
						throw error;
					});
					continue;
				}

				const admitted = new Set<string | null>();
				const blocked = new Set<string>();
				const observed = new Map<
					string,
					{ target: ReviewTarget; current: Awaited<ReturnType<typeof readTarget>> }
				>();
				for (const process of deps.processes.listAll()) {
					if (process.processId !== PROCESS_ID) continue;
					admitted.add(process.externalId);
					if (!process.paramsJson || !live(process)) continue;
					try {
						const target = paramsCodec.parse(JSON.parse(process.paramsJson));
						if (target.apiBaseUrl !== client.profile.apiBaseUrl) continue;
						const id = admissionId(target, 0);
						blocked.add(id);
						if (target.config.profile !== config.profile) continue;
						const current = await readTarget(client, target);
						observed.set(id, { target, current });
						if (await reconcile(deps, client, process, target, current, now)) blocked.delete(id);
					} catch (error) {
						result.errors.push(`${process.externalId}: ${errorText(error)}`);
					}
				}

				await runProcessWatcherCheck(deps, watcher, result, async (check, result) => {
					const seen = new Map<string, boolean>();
					const admit = async (
						repository: GitHubRepository,
						number: number,
						search?: SearchProgress,
					) => {
						if (!repository.id || repository.archived) return;
						const target = {
							config,
							apiBaseUrl: client.profile.apiBaseUrl,
							repositoryId: repository.id,
							prNumber: number,
							tagAdmitted: !config.repositories.includes(repository.full_name.toLowerCase()),
						};
						const key = admissionId(target, 0);
						if (seen.has(key)) {
							if (seen.get(key)) search?.matches.add(key);
							return;
						}
						seen.set(key, false);
						try {
							const prior = observed.get(key);
							const current =
								prior?.target.tagAdmitted === target.tagAdmitted &&
								JSON.stringify(prior.target.config) === JSON.stringify(config)
									? prior.current
									: await readTarget(client, target);
							if (current.status !== "eligible") return;
							seen.set(key, true);
							search?.matches.add(key);
							check.matched(key);
							if (blocked.has(key)) {
								result.skipped.push(key);
								return;
							}
							const { repo, pr } = current;
							const epoch = await admissionEpoch(client, repo, target);
							const id = admissionId(target, epoch);
							if (admitted.has(id)) {
								result.skipped.push(id);
								return;
							}
							const revision = await captureRevision(client, repo, pr);
							if (!revision) return;
							const sshCheck = createGitSshPreparationCheck(
								"read",
								{
									sshCredentialRef: config.sshCredentialRef,
									repoLocator: repo.ssh_url,
									baseBranch: pr.base.ref,
									owner: repo.owner.login,
									repo: repo.name,
								},
								() => ssh,
							);
							await check
								.launchAndRecord(
									watcher,
									{ target, id, repository: repo, pr, revision, sshCheck },
									id,
								)
								.catch((error: unknown) => {
									result.errors.push(`${id}: ${errorText(error)}`);
								});
						} catch (error) {
							if (search) search.matchError ??= error;
							check.sourceFailed(error);
							result.errors.push(`${key}: ${errorText(error)}`);
						}
					};
					const explicit = new Map<string, GitHubRepository>();
					for (const coords of config.repositories) {
						try {
							const [owner, name] = coords.split("/");
							const repo = await client.getRepository(owner, name);
							if (repo.full_name.toLowerCase() !== coords) {
								check.sourceFailed(new IntegrationHttpError(404, "Configured repository moved"));
								continue;
							}
							if (repo.archived) continue;
							explicit.set(coords, repo);
							for (const pr of await client.listPullRequests(repo.owner.login, repo.name))
								await admit(repo, pr.number);
						} catch (error) {
							check.sourceFailed(error);
							result.errors.push(`${coords}: ${errorText(error)}`);
						}
					}
					const search = searchBackoff.get(config.profile);
					if (config.tags.length && search && search.until > now())
						check.sourceFailed(search.error);
					if (config.tags.length && (!search || search.until <= now())) {
						try {
							// Without an org qualifier, Search also returns unrelated public repos.
							const scoped = !client.profile.allowedOrganization;
							const repos = scoped ? new Map<string, GitHubRepository>() : explicit;
							if (scoped) {
								for (const repo of await client.listPullRequestRepositories())
									if (repo.id && !repo.archived) repos.set(repo.full_name.toLowerCase(), repo);
							}
							const repoNames = scoped ? [...repos.keys()].sort() : [];
							const scope = JSON.stringify([
								config,
								client.profile.apiBaseUrl,
								client.profile.allowedOrganization,
								repoNames,
							]);
							const saved = searchProgress.get(watcherKey);
							const progress: SearchProgress =
								saved?.scope === scope ? saved : { scope, tag: 0, matches: new Set() };
							searchProgress.set(watcherKey, progress);
							const prefix = `${client.profile.apiBaseUrl}/repos/`;
							while (progress.tag < config.tags.length) {
								const { items, next } = await client.searchPullRequests(
									config.tags[progress.tag],
									repoNames,
									progress.cursor,
								);
								for (const pr of items) {
									if (!pr.repository_url.startsWith(prefix)) continue;
									const coords = pr.repository_url.slice(prefix.length).toLowerCase();
									if (!/^[a-z\d-]+\/[a-z\d._-]+$/.test(coords)) continue;
									const repo =
										repos.get(coords) ??
										(scoped ? undefined : await findRepository(client, coords));
									if (!repo) continue;
									repos.set(coords, repo);
									await admit(repo, pr.number, progress);
								}
								progress.cursor = next;
								if (!next) progress.tag++;
							}
							for (const key of progress.matches) check.matched(key);
							if (progress.matchError !== undefined) check.sourceFailed(progress.matchError);
							searchProgress.delete(watcherKey);
							searchBackoff.delete(config.profile);
						} catch (error) {
							const failures = (search?.failures ?? 0) + 1;
							searchBackoff.set(config.profile, {
								failures,
								error,
								until:
									now() +
									Math.max(
										retryDelay(failures - 1),
										error instanceof GitHubSearchThrottle ? error.retryAfterMs : 0,
									),
							});
							check.sourceFailed(error);
							result.errors.push(errorText(error));
						}
					}
				});
			}
			return result;
		},
	});
}

async function admissionEpoch(
	client: GitHubClientLike,
	repo: GitHubRepository,
	target: ReviewTarget,
) {
	const events = await client.listIssueEvents(repo.owner.login, repo.name, target.prNumber);
	return events.reduce(
		(epoch, event) =>
			event.event === "reopened" ||
			(target.tagAdmitted &&
				event.event === "labeled" &&
				target.config.tags.includes(event.label?.name.toLowerCase() ?? ""))
				? Math.max(epoch, event.id)
				: epoch,
		0,
	);
}

async function reconcile(
	deps: CoreServerSetupDeps,
	client: GitHubClientLike,
	process: ProcessInstance,
	target: ReturnType<typeof paramsCodec.parse>,
	current: Awaited<ReturnType<typeof readTarget>>,
	now: () => number,
) {
	const projects = deps.projects.listByInstance(process.id);
	const project = projects.find(({ key }) => key === "repo");
	if (current.status === "completed" || current.status === "aborted") {
		return (
			await deps.commands.applyProcessObservation(process.id, {
				expected: process,
				lifecycleStatus: current.status,
			})
		).ok;
	}
	if (!("repo" in current) || !current.repo) return false;
	const { pr, repo } = current;
	if (
		project &&
		(project.repoLocator !== repo.ssh_url ||
			project.externalUrl !== pr.html_url ||
			project.baseBranch !== pr.base.ref)
	) {
		const refreshed = await deps.commands.applyProcessObservation(process.id, {
			expected: process,
			projectsJson: JSON.stringify(projects),
			project: {
				id: project.id,
				repoLocator: repo.ssh_url,
				baseBranch: pr.base.ref,
				externalUrl: pr.html_url,
			},
			preserveUpdatedAt: true,
		});
		if (!refreshed.ok || !refreshed.process) return false;
		process = refreshed.process;
	}
	if (current.status !== "eligible") return false;
	const state = process.stateJson
		? stateCodec.parse(JSON.parse(process.stateJson))
		: initialState(target);
	const previous = state.baseline ?? state.revision;
	const waiting = process.lifecycleStatus === "waiting" && process.selectedTurnId === AWAIT;
	const errored = process.lifecycleStatus === "error";
	const recovered = waiting && process.metadata?.[RETRY] != null;
	let baseline: typeof state.baseline;
	if ((waiting || errored) && (pr.head.sha !== previous.headSha || (waiting && state.pending))) {
		const next = await captureRevision(client, repo, pr);
		if (!next) return false;
		const orphanedError = errored && !next.commits.some(({ sha }) => sha === previous.headSha);
		if (state.pending || orphanedError || (await requiresReview(client, repo, previous, next))) {
			const accepted =
				errored && process.selectedTurnId === "publish" && state.report
					? await recoverPublishedReview(client, repo, pr.number, process.id, state)
					: null;
			const nextState = {
				cycle: state.cycle + 1,
				revision: next,
				open: accepted?.open ?? state.open,
			};
			if (waiting)
				await deps.commands.startProcess(process.id, "announce", {
					restart: {
						expected: {
							turnId: AWAIT,
							paramsJson: process.paramsJson,
							stateJson: process.stateJson,
						},
						stateJson: JSON.stringify(nextState),
					},
				});
			else if (errored)
				await deps.commands.applyProcessObservation(process.id, {
					expected: process,
					interrupt: {
						turnId: "announce",
						reason: "A newer PR revision superseded the failed review",
					},
					state: nextState,
				});
			return false;
		}
		// Leave the captured cycle alone until it has published or explicitly discarded its result.
		if (waiting) baseline = next;
	}
	if (baseline || recovered)
		await deps.commands.applyProcessObservation(process.id, {
			expected: process,
			...(baseline ? { state: { ...state, baseline } } : {}),
			...(recovered ? { metadata: { [RETRY]: null } } : {}),
			preserveUpdatedAt: true,
		});
	if (process.lifecycleStatus === "error") await retry(deps, process, state.cycle, now());
	return false;
}

const failureEvents = new Set(["turn_failed", "worker_failed", "lifecycle_parked"]);
const progressEvents = new Set([
	"turn_selected",
	"turn_outcome_recorded",
	"turn.prepared",
	"startup_retry_scheduled",
	"maintenance_interrupted",
]);
const maxRetries = 5;

async function retry(
	deps: CoreServerSetupDeps,
	process: ProcessInstance,
	cycle: number,
	now: number,
) {
	if (process.currentExecution?.kind === "worker_start") {
		const startup = await deps.commands.retryStartupAutomatically(
			process.id,
			process.currentExecution.id,
		);
		if (!startup.ok) {
			if (startup.code !== "retry_target_missing") return;
		} else if (startup.data && startup.data.status !== "blocked") {
			return;
		}
	}
	// Newest-first: never fall through a newer failure or execution boundary to an old episode.
	const event = deps.events
		.listByInstance(process.id, 30)
		.find(({ eventType }) => failureEvents.has(eventType) || progressEvents.has(eventType));
	if (!event || !failureEvents.has(event.eventType)) return;
	const { errorCode, reason, errorSummary, message, selectedTurnId, turnId } = event.data;
	if ((turnId ?? selectedTurnId) !== process.selectedTurnId) return;
	const details = String(reason ?? errorSummary ?? message ?? "");
	const permanent =
		/permission denied|authentication failed|host key verification failed|invalid pinned|merge base is not an ancestor|repository not found|couldn.t find remote ref/i;
	const transient =
		/Transient GitHub PR reviewer|rate.limit|timeout|timed out|network unreachable|network error|fetch failed|temporarily unavailable|overloaded|could not resolve host|connection reset|connection refused|ECONNRESET|EAI_AGAIN|HTTP (?:429|50[0234])/i;
	if (
		permanent.test(details) ||
		(!isTransientWorkerStartupCode(errorCode) && !transient.test(details))
	)
		return;
	const saved = process.metadata?.[RETRY] as
		| { cycle: number; turnId: string; count: number; nextAt: number }
		| undefined;
	const previous =
		saved?.cycle === cycle && saved.turnId === process.selectedTurnId ? saved : undefined;
	const count = previous?.count ?? 0;
	if (count >= maxRetries) return;
	const failureAt = Date.parse(event.createdAt);
	if (
		!Number.isFinite(failureAt) ||
		Math.max(previous?.nextAt ?? 0, failureAt + retryDelay(count)) > now
	)
		return;
	const observed = await deps.commands.applyProcessObservation(process.id, {
		expected: process,
		metadata: {
			[RETRY]: {
				cycle,
				turnId: process.selectedTurnId,
				count: count + 1,
				nextAt: now + retryDelay(count + 1),
			},
		},
		preserveUpdatedAt: true,
	});
	if (!observed.ok || !observed.process) return;
	const restarted = await deps.commands.retryProcess(process.id);
	if (!restarted.ok && restarted.stage !== "post_commit")
		await deps.commands.applyProcessObservation(process.id, {
			expected: observed.process,
			metadata: { [RETRY]: saved ?? null },
			preserveUpdatedAt: true,
		});
}
