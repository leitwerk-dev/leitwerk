import { asUnknownRecord } from "@leitwerk-dev/domain";
import {
	type CoreServerSetupDeps,
	createPollSchedule,
	defineProcessWatcherSource,
	type emptyPollResult,
	parseDurationMs,
	parseProcessWatcherLaunchModelConfig,
	runDueProcessWatcherChecks,
} from "@leitwerk-dev/process-sdk";
import type { GitLabIntegration } from "./capability.js";
import type { GitLabIssue, GitLabProject } from "./client.js";
import { type GitLabSelection, parseGitLabSelection, selectGitLabProjects } from "./selection.js";
export const gitlabPollTickMs = 5_000;

/** @public */
export interface GitLabIssueWatcherConfig extends GitLabSelection {
	profile: string;
	/** @public */ gitSshProfile?: string;
	pollInterval: string;
	labels: {
		/** @public */ trigger: string /** @public */;
		/** @public */
		done: string;
		/** @public */
		plan?: string;
	};
}
/** @public */
export interface GitLabIssueWatcherEvent {
	profile: string;
	/** @public */ gitSshProfile?: string;
	repository: GitLabProject;
	issue: GitLabIssue;
	/** @internal */
	planLabel?: string;
	labels: {
		/** @public */ trigger: string /** @public */;
		/** @public */
		done: string;
		/** @public */
		plan?: string;
	};
}
/** @public */
export const gitlabIssueExternalId = (origin: string, projectId: number, iid: number) =>
	`gitlab:${origin}:${projectId}#${iid}`;
/** @public */
export const gitlabIssueWatcherSource = defineProcessWatcherSource<
	GitLabIssueWatcherConfig,
	GitLabIssueWatcherEvent
>({
	id: "@leitwerk-dev/gitlab.issue",
	label: "GitLab issue",
	parseConfig(raw) {
		const c = asUnknownRecord(raw);
		if (!c || typeof c.enabled !== "boolean") throw new Error("GitLab watcher requires enabled");
		const text = (value: unknown, name: string) => {
			if (typeof value !== "string" || !value.trim())
				throw new Error(`GitLab watcher requires ${name}`);
			return value.trim();
		};
		const labels = asUnknownRecord(c.labels) ?? {};
		const trigger = text(labels.trigger, "labels.trigger");
		const done = text(labels.done, "labels.done");
		const plan = labels.plan === undefined ? undefined : text(labels.plan, "labels.plan");
		if (
			trigger === done ||
			trigger.includes(",") ||
			done.includes(",") ||
			(plan && (plan === trigger || plan === done || plan.includes(",")))
		)
			throw new Error("GitLab trigger/done labels must be distinct and contain no comma");
		const pollInterval = text(c.poll_interval ?? "30s", "poll_interval");
		if (parseDurationMs(pollInterval, -1) <= 0) throw new Error("Invalid GitLab polling interval");
		return {
			enabled: c.enabled,
			config: {
				...parseGitLabSelection(c),
				profile: text(c.profile, "profile"),
				...(typeof c.git_ssh_profile === "string" ? { gitSshProfile: c.git_ssh_profile } : {}),
				pollInterval,
				labels: { trigger, done, ...(plan ? { plan } : {}) },
			},
			launchModelConfig: parseProcessWatcherLaunchModelConfig(c.launch),
		};
	},
	presentConfig(c) {
		const included = [
			c.allAccessible ? "accessible projects" : "",
			c.projects.include.join(", "),
			c.groups.include.length ? `groups ${c.groups.include.join(", ")} and their subgroups` : "",
		]
			.filter(Boolean)
			.join(", ");
		const excluded = [
			...c.projects.exclude,
			...c.groups.exclude.map((group) => `group ${group} and its subgroups`),
		];
		const scope = excluded.length ? `${included} (excluding ${excluded.join(", ")})` : included;
		return {
			targetSummary: `Open issues in non-archived ${scope} labeled “${c.labels.trigger}”${c.labels.plan ? ` or “${c.labels.plan}” for plan review` : ""}, without “${c.labels.done}”`,
			pollInterval: c.pollInterval,
			schedulerTickMs: gitlabPollTickMs,
			details: [
				{ label: "Profile", value: c.profile },
				{ label: "Scope", value: `${scope}; non-archived projects only` },
				{ label: "Trigger label", value: c.labels.trigger },
				{ label: "Excluded label", value: c.labels.done },
				...(c.labels.plan ? [{ label: "Plan review label", value: c.labels.plan }] : []),
				...(c.gitSshProfile ? [{ label: "Git SSH profile", value: c.gitSshProfile }] : []),
			],
		};
	},
});
/** @public */
export function createGitLabIssueDiscovery(
	deps: CoreServerSetupDeps,
	integration: GitLabIntegration,
	now: () => number,
) {
	const due = createPollSchedule(now);
	return async (result: ReturnType<typeof emptyPollResult>) => {
		await runDueProcessWatcherChecks(
			deps,
			deps.processWatchers?.listBySource(gitlabIssueWatcherSource) ?? [],
			due,
			result,
			async (watcher, check, result) => {
				const c = watcher.config;
				const selectedTrigger = (issue: GitLabIssue) =>
					c.labels.plan && issue.labels.includes(c.labels.plan) ? c.labels.plan : c.labels.trigger;
				const eligible = (issue: GitLabIssue) =>
					issue.state === "opened" &&
					issue.labels.includes(selectedTrigger(issue)) &&
					!issue.labels.includes(c.labels.done);
				const client = integration.client(c.profile);
				for (const repository of await selectGitLabProjects(client, c))
					for (const issue of await client.listIssues(repository.id)) {
						if (!eligible(issue)) continue;
						const id = gitlabIssueExternalId(client.baseUrl, repository.id, issue.iid);
						check.matched(id);
						if (deps.processes.listAll().some((p) => p.externalId === id)) {
							result.skipped.push(id);
							continue;
						}
						const guarded = {
							...watcher,
							async resolveLaunchAttempt(...args: Parameters<typeof watcher.resolveLaunchAttempt>) {
								const attempt = await watcher.resolveLaunchAttempt(...args);
								if (!attempt) return null;
								return {
									...attempt,
									preparationChecks: [
										...attempt.preparationChecks,
										{
											id: "gitlab-issue-eligibility",
											label: "Recheck GitLab source issue",
											async run() {
												const fresh = await client.getIssue(repository.id, issue.iid);
												if (!eligible(fresh))
													throw new Error("GitLab source issue eligibility changed before launch");
											},
										},
									],
								};
							},
						};
						await check.launchAndRecord(
							guarded,
							{
								profile: c.profile,
								gitSshProfile: c.gitSshProfile,
								repository,
								issue,
								labels: c.labels,
								...(selectedTrigger(issue) === c.labels.plan ? { planLabel: c.labels.plan } : {}),
							},
							id,
							() => `${id}:launch_failed`,
						);
					}
			},
		);
	};
}
