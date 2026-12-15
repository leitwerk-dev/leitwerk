import {
	coreHostCapabilities,
	type LeitwerkExtensionModule,
	repositorySettingsIdentity,
	scopedSettingsCapability,
} from "@leitwerk-dev/process-sdk";
import {
	parseTicketCreationConfig,
	type TicketCreationConfig,
} from "@leitwerk-dev/ticket-creation/adapters";
import {
	type GitHubIntegration,
	type GitHubReviewIntegration,
	githubIntegration,
	githubReviewIntegration,
} from "./capability.js";
import { GitHubClient, parseGitHubProfiles } from "./client.js";
import { createGitHubProvider } from "./provider.js";
import { registerGitHubTicketCreation } from "./ticket-creation.js";
import { registerGitHubTools } from "./tools.js";

/** @internal */
const manifest = {
	id: "github",
	/** @internal */
	version: "0.1.9",
} as const;

/** @public */
const extension: LeitwerkExtensionModule = {
	manifest,
	setupServer(api, config) {
		const profiles = parseGitHubProfiles(config);
		const integration: GitHubReviewIntegration = {
			profiles: () => [...profiles.keys()],
			client(profile) {
				const value = profiles.get(profile);
				if (!value) throw new Error(`Unknown GitHub profile '${profile}'`);
				return new GitHubClient(value);
			},
		};
		api.provide(githubReviewIntegration, integration);
		setupGitHubIntegration(api, integration, {
			ticketCreation: parseTicketCreationConfig(config, "GitHub"),
		});
	},
};

export default extension;

/** Register shared discovery, tools and polling with an explicit integration. @public */
export function setupGitHubIntegration(
	api: Parameters<NonNullable<LeitwerkExtensionModule["setupServer"]>>[0],
	integration: GitHubIntegration,
	options: {
		/** @public */
		now?: () => number;
		/** @internal */
		ticketCreation?: TicketCreationConfig;
	} = {},
) {
	api.provide(githubIntegration, integration);
	const settings = api.get(scopedSettingsCapability);
	if (settings && !Array.isArray(settings))
		settings.registerDiscovery("repository", async () => {
			const subjects = [];
			for (const profile of integration.profiles?.() ?? []) {
				const client = integration.client(profile);
				for (const repo of await client.listRepositories()) {
					if (repo.id === undefined) continue;
					subjects.push({
						scopeType: "repository",
						identity: repositorySettingsIdentity(repo.html_url, repo.id),
						label: repo.full_name,
						aliases: [repo.ssh_url, ...(repo.clone_url ? [repo.clone_url] : [])],
					});
				}
			}
			return subjects;
		});
	const deps = api.get(coreHostCapabilities.serverSetup);
	if (!deps || Array.isArray(deps)) return;
	registerGitHubTools(api, integration);
	registerGitHubTicketCreation(
		api,
		integration,
		options.ticketCreation ?? { enabled: false, defaultLabels: [] },
	);
	return createGitHubProvider(deps, integration, options);
}

export { resolveGitHubProjectBinding } from "./binding.js";
export type {
	GitHubClientLike,
	GitHubIntegration,
	GitHubReviewClient,
	GitHubReviewIntegration,
} from "./capability.js";
export { githubIntegration, githubReviewIntegration } from "./capability.js";
export type {
	GitHubCheckSummary,
	GitHubGitIdentity,
	GitHubIssue,
	GitHubPullRequest,
	GitHubRepository,
} from "./client.js";
export {
	GitHubRepositoryScopeError,
	GitHubSearchThrottle,
	GitHubThreadResolutionForbidden,
} from "./client.js";
export {
	GITHUB_CHECKS_KIND,
	GITHUB_ISSUE_CANCELLED_KIND,
	GITHUB_PR_FEEDBACK_KIND,
	GITHUB_PR_STATE_KIND,
	GITHUB_PR_TERMINAL_KIND,
	githubExternal,
} from "./external.js";
export { githubIssueWatcherSource } from "./issue-watcher.js";
export type {
	GitHubPullRequestCommit,
	GitHubReview,
	GitHubReviewComment,
	GitHubReviewInput,
	GitHubSearchCursor,
	GitHubTreeEntry,
} from "./review-api.js";
