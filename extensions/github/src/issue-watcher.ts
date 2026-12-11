import {
	defineProcessWatcherSource,
	parseRepositoryIssueWatcherConfig,
	presentRepositoryIssueWatcherConfig,
	type RepositoryIssueWatcherConfig,
} from "@leitwerk-dev/process-sdk";
import type { GitHubIssue, GitHubRepository } from "./client.js";

/** @public */
export interface GitHubIssueWatcherConfig extends RepositoryIssueWatcherConfig {
	/** @internal */
	planLabel?: string;
}

/** @public */
export interface GitHubIssueWatcherEvent {
	/** @public */
	authorization: {
		/** @internal */
		actor: string;
		/** @internal */
		eventId: number;
	};
	/** @public */
	profile: string;
	/** @public */
	repository: GitHubRepository;
	/** @public */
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
	presentConfig(config) {
		const presentation = presentRepositoryIssueWatcherConfig(config);
		if (config.planLabel)
			presentation.details.push({ label: "Plan label", value: config.planLabel });
		return presentation;
	},
});
