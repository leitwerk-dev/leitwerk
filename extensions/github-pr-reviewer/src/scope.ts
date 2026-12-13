import type { GitHubPullRequest, GitHubRepository, GitHubReviewClient } from "@leitwerk-dev/github";
import {
	defineProcessWatcherSource,
	type LaunchPreparationCheck,
	parseProcessWatcherLaunchModelConfig,
} from "@leitwerk-dev/process-sdk";
import { parseDurationMs } from "@leitwerk-dev/watcher-utils";
import type { Revision } from "./revision.js";

/** @internal */
export const PROCESS_ID = "github_pr_reviewer_process";
/** @internal */
export const AWAIT = "await_revision";
/** @internal */
export const RETRY = "githubPrReviewerRetry";
/** @internal */
export const WATCHER_TICK_MS = 5_000;

/** @internal */
export interface ReviewerConfig {
	profile: string;
	sshCredentialRef: string;
	repositories: string[];
	tags: string[];
	renovateLogins: string[];
	reviewExternalContributors: boolean;
	pollInterval: string;
}

/** @internal */
export interface ReviewTarget {
	config: ReviewerConfig;
	apiBaseUrl: string;
	repositoryId: number;
	prNumber: number;
	tagAdmitted: boolean;
}

/** @internal */
export interface Admission {
	target: ReviewTarget;
	id: string;
	repository: GitHubRepository;
	pr: GitHubPullRequest;
	revision: Revision;
	sshCheck: LaunchPreparationCheck;
}

/** @internal */
export function record(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new Error("Expected an object");
	return value as Record<string, unknown>;
}

/** @internal */
export const source = defineProcessWatcherSource<ReviewerConfig, Admission>({
	id: "@leitwerk-dev/github-pr-reviewer.pr",
	label: "GitHub pull requests for review",
	parseConfig(raw) {
		const input = record(raw);
		const text = (key: string) => {
			const value = input[key];
			if (typeof value !== "string" || !value.trim())
				throw new Error(`GitHub PR reviewer requires ${key}`);
			return value.trim();
		};
		const list = (key: string, pattern: RegExp) => {
			const value = input[key] ?? [];
			if (
				!Array.isArray(value) ||
				value.some((entry) => typeof entry !== "string" || !pattern.test(entry.trim()))
			)
				throw new Error(`Invalid GitHub PR reviewer ${key}`);
			return [...new Set(value.map((entry: string) => entry.trim().toLowerCase()))];
		};
		if (typeof input.enabled !== "boolean") throw new Error("GitHub PR reviewer requires enabled");
		const repositories = list("repositories", /^[a-z\d-]+\/(?!\.{1,2}$)[a-z\d._-]+$/i);
		// biome-ignore lint/suspicious/noControlCharactersInRegex: reject control characters in Search qualifiers.
		const tags = list("tags", /^[^"\\\x00-\x1f]{1,50}$/u);
		if (input.enabled && !repositories.length && !tags.length)
			throw new Error("GitHub PR reviewer requires repositories or tags");
		if (
			input.review_external_contributors !== undefined &&
			typeof input.review_external_contributors !== "boolean"
		)
			throw new Error("review_external_contributors must be boolean");
		const pollInterval = input.poll_interval === undefined ? "60s" : text("poll_interval");
		if (parseDurationMs(pollInterval, -1) <= 0) throw new Error("poll_interval must be positive");
		return {
			enabled: input.enabled,
			launchModelConfig: parseProcessWatcherLaunchModelConfig(input.launch),
			config: {
				profile: input.enabled || input.profile !== undefined ? text("profile") : "",
				sshCredentialRef:
					input.enabled || input.ssh_credential_ref !== undefined ? text("ssh_credential_ref") : "",
				repositories,
				tags,
				pollInterval,
				reviewExternalContributors: input.review_external_contributors === true,
				renovateLogins: [
					"renovate[bot]",
					"renovate",
					"renovate-bot",
					...list("renovate_logins", /^[a-z\d_-]+(?:\[bot\])?$/i),
				],
			},
		};
	},
	presentConfig(config) {
		const scope = [
			...(config.repositories.length ? [`in ${config.repositories.join(", ")}`] : []),
			...(config.tags.length ? [`with any of the labels ${config.tags.join(", ")}`] : []),
		].join(" or ");
		const authors = config.reviewExternalContributors ? "" : " from authorized contributors";
		return {
			targetSummary:
				`Open, ready pull requests ${scope || "in the configured scope"}${authors}, up to 250 commits, excluding Renovate. ` +
				"Reopening a PR or renewing label opt-in after a review ends can start a new process.",
			pollInterval: config.pollInterval,
			schedulerTickMs: WATCHER_TICK_MS,
			details: [
				{ label: "GitHub profile", value: config.profile, format: "code" },
				{ label: "Read-only SSH profile", value: config.sshCredentialRef, format: "code" },
				{ label: "Excluded authors", value: config.renovateLogins.join(", "), format: "code" },
			],
		};
	},
});

/** @internal */
export function matchedTags(config: ReviewerConfig, pr: GitHubPullRequest) {
	return (pr.labels ?? [])
		.map(({ name }) => name.toLowerCase())
		.filter((label) => config.tags.includes(label));
}

/** @internal */
export function admissionId(target: ReviewTarget, epoch: number) {
	return `github-pr:${target.apiBaseUrl}:${target.repositoryId}:${target.prNumber}:${epoch}`;
}

/** @internal */
export async function eligibility(
	client: GitHubReviewClient,
	repo: GitHubRepository,
	pr: GitHubPullRequest,
	target: ReviewTarget,
	signal?: AbortSignal,
): Promise<"eligible" | "completed" | "aborted" | "paused"> {
	if (pr.merged) return "completed";
	if (
		pr.state !== "open" ||
		repo.archived ||
		(target.tagAdmitted && !matchedTags(target.config, pr).length)
	)
		return "aborted";
	const login = pr.user?.login;
	if (
		pr.draft !== false ||
		!Number.isInteger(pr.commits) ||
		(pr.commits ?? Infinity) > 250 ||
		!login ||
		target.config.renovateLogins.includes(login.toLowerCase())
	)
		return "paused";
	if (!target.config.reviewExternalContributors) {
		const allowed = client.profile.allowedOrganization
			? await client.isOrganizationMember(login, signal)
			: await client.isRepositoryCollaborator(repo.owner.login, repo.name, login, signal);
		if (!allowed) return "paused";
	}
	return "eligible";
}
