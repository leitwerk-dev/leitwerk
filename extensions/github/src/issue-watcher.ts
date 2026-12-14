import {
	parseRepositoryIssueWatcherConfig,
	presentRepositoryIssueWatcherConfig,
	type RepositoryIssueWatcherConfig,
} from "@leitwerk-dev/coding/repository-host";
import { defineProcessWatcherSource } from "@leitwerk-dev/process-sdk";
import type { GitHubIssue, GitHubRepository } from "./client.js";

export const githubPollTickMs = 5_000;

/** @public */
export interface GitHubIssueWatcherConfig extends RepositoryIssueWatcherConfig {}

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
	parseConfig: (raw) => parseRepositoryIssueWatcherConfig(raw, "github_issue", true),
	presentConfig: (config) => ({
		...presentRepositoryIssueWatcherConfig(config),
		schedulerTickMs: githubPollTickMs,
	}),
});
