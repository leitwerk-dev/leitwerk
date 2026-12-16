import {
	parseRepositoryIssueWatcherConfig,
	presentRepositoryIssueWatcherConfig,
	type RepositoryIssueWatcherConfig,
} from "@leitwerk-dev/coding/repository-host";
import {
	defineProcessWatcherSource,
	type ProcessWatcherPresentation,
} from "@leitwerk-dev/process-sdk";
import type { GitHubIssue, GitHubRepository } from "./client.js";

export const githubPollTickMs = 5_000;

/** @public */
export interface GitHubIssueWatcherConfig extends RepositoryIssueWatcherConfig {
	/** @internal */
	planLabel?: string;
}

/** @public */
export interface GitHubIssueWatcherEvent {
	authorization: {
		/** @internal */
		actor: string;
		/** @internal */
		eventId: number;
	};
	profile: string;
	repository: GitHubRepository;
	issue: GitHubIssue;
	/** @internal */
	planLabel?: string;
	/** @public */
	labels: {
		/** @public */
		trigger: string;
		/** @public */
		done: string;
	};
}

/** @internal */
export function presentGitHubIssueWatcherConfig(
	config: GitHubIssueWatcherConfig,
	organization?: string,
): ProcessWatcherPresentation {
	const presentation = presentRepositoryIssueWatcherConfig(config, organization);
	if (config.planLabel) {
		presentation.targetSummary += `. The “${config.planLabel}” label starts plan review`;
		presentation.details.push({ label: "Plan label", value: config.planLabel });
	}
	return { ...presentation, schedulerTickMs: githubPollTickMs };
}

/** @public */
export const githubIssueWatcherSource = defineProcessWatcherSource<
	GitHubIssueWatcherConfig,
	GitHubIssueWatcherEvent
>({
	id: "@leitwerk-public/github.issue",
	label: "GitHub issue",
	parseConfig(raw) {
		const parsed = parseRepositoryIssueWatcherConfig(raw, "github_issue", true);
		const plan = (raw as { labels: { plan?: unknown } }).labels.plan;
		if (plan === undefined) return parsed;
		if (typeof plan !== "string" || !plan.trim())
			throw new Error("labels.plan must be a non-empty string");
		const planLabel = plan.trim();
		if (Object.values(parsed.config.labels).includes(planLabel))
			throw new Error("Plan, trigger and done labels must differ");
		return { ...parsed, config: { ...parsed.config, planLabel } };
	},
	presentConfig: presentGitHubIssueWatcherConfig,
});
