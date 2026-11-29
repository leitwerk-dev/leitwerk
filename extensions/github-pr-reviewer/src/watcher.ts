import type { ProcessInstance } from "@leitwerk-dev/domain";
import { createGitSshPreparationCheck, type GitSshIntegration } from "@leitwerk-dev/git-ssh";
import {
	type GitHubClientLike,
	type GitHubIntegration,
	type GitHubRepository,
	GitHubRepositoryScopeError,
	GitHubSearchThrottle,
} from "@leitwerk-dev/github";
import type { CoreServerSetupDeps } from "@leitwerk-dev/process-sdk";
import { emptyPollResult, parseDurationMs } from "@leitwerk-dev/watcher-utils";
import { captureRevision, requiresReview } from "./revision.js";
import {
	AWAIT,
	admissionId,
	OBSERVED,
	PROCESS_ID,
	RETRY,
	type ReviewTarget,
	source,
} from "./scope.js";
import { httpStatus, readTarget } from "./server-tools.js";
import { initialState, observedRevision, paramsCodec, stateCodec } from "./state.js";

const live = (process: ProcessInstance) =>
	!["aborted", "completed"].includes(process.lifecycleStatus);
const errorText = (error: unknown) =>
	error instanceof Error ? error.message : "GitHub reviewer poll failed";
const retryDelay = (failures: number) => Math.min(300_000, 30_000 * 2 ** Math.min(failures, 4));

/** @internal */
export function registerReviewerWatcher(
	deps: CoreServerSetupDeps,
	github: GitHubIntegration,
	ssh: GitSshIntegration,
	now = Date.now,
) {
	const due = new Map<string, number>();
	const searchBackoff = new Map<string, { until: number; failures: number }>();
	const verified = new Set<string>();
	return deps.polling.create({
		id: "github-pr-reviewer",
		defaultIntervalMs: 5_000,
		pollInterval: () => "5s",
		isEnabled: () => true,
		async pollOnce() {
			const result = emptyPollResult();
			const watchers = deps.processWatchers?.listBySource(source) ?? [];
			for (const watcher of watchers) {
				if (!watcher.enabled) continue;
				const config = watcher.config;
				const watcherKey = `${watcher.processId}:${watcher.watcherId}`;
				if ((due.get(watcherKey) ?? 0) > now()) continue;
				due.set(watcherKey, now() + parseDurationMs(config.pollInterval, 60_000));
				try {
					if (!ssh.isReadOnly?.(config.sshCredentialRef))
						throw new Error("GitHub reviewer requires a dedicated read_only git-ssh credential");
					const client = github.client(config.profile);
					if (!client.profile.reviewerOnly)
						throw new Error("GitHub reviewer requires a dedicated reviewer_only GitHub profile");
					if (!verified.has(config.profile)) {
						await client.resolveGitIdentity(config.profile);
						verified.add(config.profile);
					}
					const blocked = new Set<string>();
					for (const process of deps.processes.listAll()) {
						if (process.processId !== PROCESS_ID || !process.paramsJson || !live(process)) continue;
						const target = paramsCodec.parse(JSON.parse(process.paramsJson));
						if (target.apiBaseUrl !== client.profile.apiBaseUrl) continue;
						const id = admissionId(target, 0);
						blocked.add(id);
						if (target.config.profile !== config.profile) continue;
						try {
							if (await reconcile(deps, github, process, target, now)) blocked.delete(id);
						} catch (error) {
							result.errors.push(`${id}: ${errorText(error)}`);
						}
					}
					const seen = new Set<string>();
					const admit = async (
						repository: GitHubRepository,
						number: number,
						tagAdmitted: boolean,
					) => {
						if (!repository.id || repository.archived) return;
						const target = {
							config,
							apiBaseUrl: client.profile.apiBaseUrl,
							repositoryId: repository.id,
							prNumber: number,
							tagAdmitted,
						};
						const key = admissionId(target, 0);
						if (blocked.has(key) || seen.has(key)) return;
						seen.add(key);
						try {
							const current = await readTarget(github, target);
							if (current.status !== "eligible") return;
							const { repo, pr } = current;
							const epoch = await admissionEpoch(client, repo, target);
							const id = admissionId(target, epoch);
							if (
								deps.processes
									.listAll()
									.some((p) => p.processId === PROCESS_ID && p.externalId === id)
							)
								return;
							const revision = await captureRevision(client, repo, pr);
							if (!revision) return;
							const guardedWatcher = {
								...watcher,
								async resolveLaunchAttempt(
									...args: Parameters<typeof watcher.resolveLaunchAttempt>
								) {
									const attempt = await watcher.resolveLaunchAttempt(...args);
									if (!attempt) return null;
									return {
										...attempt,
										preparationChecks: [
											...attempt.preparationChecks,
											createGitSshPreparationCheck(
												"read",
												{
													sshCredentialRef: config.sshCredentialRef,
													repoLocator: repo.ssh_url,
													baseBranch: pr.base.ref,
													owner: repo.owner.login,
													repo: repo.name,
												},
												() => ssh,
											),
										],
									};
								},
							};
							const launched = await deps.launchRuns.startWatcher(
								guardedWatcher,
								{ target, id, repository: repo, pr, revision },
								{ idempotencyKey: id },
							);
							if (launched.error) result.errors.push(`${id}: ${launched.error}`);
							else if (launched.process) result.created.push(id);
						} catch (error) {
							result.errors.push(`${key}: ${errorText(error)}`);
						}
					};
					for (const coords of config.repositories) {
						const [owner, name] = coords.split("/");
						try {
							const repo = await client.getRepository(owner, name);
							if (repo.archived || repo.full_name.toLowerCase() !== coords) continue;
							for (const pr of await client.listPullRequests(repo.owner.login, repo.name))
								await admit(repo, pr.number, false);
						} catch (error) {
							if (!httpStatus(error, 404) && !(error instanceof GitHubRepositoryScopeError))
								result.errors.push(`${coords}: ${errorText(error)}`);
						}
					}
					const search = searchBackoff.get(config.profile);
					if (config.tags.length && (!search || search.until <= now())) {
						try {
							// Without an org qualifier, Search also returns unrelated public repos.
							const scoped = !client.profile.allowedOrganization;
							const repos = new Map<string, GitHubRepository>();
							if (scoped) {
								for (const repo of await client.listPullRequestRepositories())
									if (repo.id && !repo.archived) repos.set(repo.full_name.toLowerCase(), repo);
							}
							for (const tag of config.tags)
								for (const pr of await client.searchPullRequests(tag)) {
									const prefix = `${client.profile.apiBaseUrl}/repos/`;
									if (!pr.repository_url.startsWith(prefix)) continue;
									const coords = pr.repository_url.slice(prefix.length).toLowerCase();
									if (!/^[a-z\d-]+\/[a-z\d._-]+$/.test(coords)) continue;
									let repo = repos.get(coords);
									if (!repo) {
										if (scoped) continue;
										const [owner, name] = coords.split("/");
										try {
											repo = await client.getRepository(owner, name);
										} catch (error) {
											if (httpStatus(error, 404) || error instanceof GitHubRepositoryScopeError)
												continue;
											throw error;
										}
										repos.set(coords, repo);
									}
									await admit(
										repo,
										pr.number,
										!config.repositories.includes(repo.full_name.toLowerCase()),
									);
								}
							searchBackoff.delete(config.profile);
						} catch (error) {
							const failures = (search?.failures ?? 0) + 1;
							searchBackoff.set(config.profile, {
								failures,
								until:
									now() +
									Math.max(
										retryDelay(failures - 1),
										error instanceof GitHubSearchThrottle ? error.retryAfterMs : 0,
									),
							});
							result.errors.push(errorText(error));
						}
					}
				} catch (error) {
					result.errors.push(errorText(error));
				}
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
	github: GitHubIntegration,
	process: ProcessInstance,
	target: ReturnType<typeof paramsCodec.parse>,
	now: () => number,
) {
	const projects = deps.projects.listByInstance(process.id);
	const project = projects.find(({ key }) => key === "repo");
	const current = await readTarget(github, target);
	if (current.status === "completed" || current.status === "aborted") {
		return (
			await deps.commands.applyProcessObservation(process.id, {
				expected: process,
				lifecycleStatus: current.status,
			})
		).ok;
	}
	if (!("repo" in current) || !current.repo) return false;
	const { pr, repo, client } = current;
	if (
		project &&
		(project.repoLocator !== repo.ssh_url ||
			project.externalUrl !== pr.html_url ||
			project.baseBranch !== pr.base.ref ||
			JSON.stringify(project.metadata?.githubPrReviewer) !==
				JSON.stringify({
					repositoryId: target.repositoryId,
					owner: repo.owner.login,
					repo: repo.name,
					htmlUrl: repo.html_url,
				}))
	) {
		const refreshed = await deps.commands.applyProcessObservation(process.id, {
			expected: process,
			projectsJson: JSON.stringify(projects),
			externalUrl: pr.html_url,
			project: {
				id: project.id,
				repoLocator: repo.ssh_url,
				baseBranch: pr.base.ref,
				externalUrl: pr.html_url,
				metadata: {
					...project.metadata,
					githubPrReviewer: {
						repositoryId: target.repositoryId,
						owner: repo.owner.login,
						repo: repo.name,
						htmlUrl: repo.html_url,
					},
				},
			},
			preserveUpdatedAt: true,
		});
		if (!refreshed.ok) return false;
	}
	if (current.status !== "eligible") return false;
	const state = process.stateJson
		? stateCodec.parse(JSON.parse(process.stateJson))
		: initialState(target);
	const observation = process.metadata?.[OBSERVED];
	const previous = observedRevision(observation, state);
	const waiting = process.lifecycleStatus === "waiting" && process.selectedTurnId === AWAIT;
	const recovered = waiting && process.metadata?.[RETRY] != null;
	if (pr.head.sha !== previous.headSha || (waiting && state.pending)) {
		const next = await captureRevision(client, repo, pr);
		if (!next) return false;
		if (state.pending || (await requiresReview(client, repo, previous, next))) {
			if (waiting)
				await deps.commands.startProcess(process.id, "announce", {
					restart: {
						expected: {
							turnId: AWAIT,
							paramsJson: process.paramsJson,
							stateJson: process.stateJson,
							metadata: { [OBSERVED]: observation },
						},
						stateJson: JSON.stringify({ cycle: state.cycle + 1, revision: next, open: state.open }),
					},
				});
			else if (process.lifecycleStatus === "error")
				await deps.commands.applyProcessObservation(process.id, {
					expected: process,
					interrupt: {
						turnId: "announce",
						reason: "A newer PR revision superseded the failed review",
					},
					state: { cycle: state.cycle + 1, revision: next, open: state.open },
				});
			return false;
		}
		// Leave the captured cycle alone until it has published or explicitly discarded its result.
		if (waiting) {
			await deps.commands.applyProcessObservation(process.id, {
				expected: process,
				metadata: {
					[OBSERVED]: { cycle: state.cycle, revision: next },
					...(recovered ? { [RETRY]: null } : {}),
				},
				preserveUpdatedAt: true,
			});
			return false;
		}
	}
	if (recovered)
		await deps.commands.applyProcessObservation(process.id, {
			expected: process,
			metadata: { [RETRY]: null },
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
// Known infrastructure failures also used by the core startup retry policy.
const startupFailures = new Set([
	"startup_timeout",
	"spawn_error",
	"worker_spawn_failed",
	"worker_adoption_failed",
	"process_exited",
]);
const maxRetries = 5;

async function retry(
	deps: CoreServerSetupDeps,
	process: ProcessInstance,
	cycle: number,
	now: number,
) {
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
		/Transient GitHub PR reviewer|rate.limit|timeout|timed out|network unreachable|network error|fetch failed|temporarily unavailable|overloaded|ECONNRESET|EAI_AGAIN|HTTP (?:429|50[0234])/i;
	if (
		permanent.test(details) ||
		(!startupFailures.has(String(errorCode)) && !transient.test(details))
	)
		return;
	const saved = process.metadata?.[RETRY] as
		| { failureId: string; cycle: number; turnId: string; count: number; nextAt: number }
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
				failureId: event.id,
				cycle,
				turnId: process.selectedTurnId,
				count: count + 1,
				nextAt: now + retryDelay(count + 1),
			},
		},
		preserveUpdatedAt: true,
	});
	if (observed.ok) await deps.commands.retryProcess(process.id);
}
