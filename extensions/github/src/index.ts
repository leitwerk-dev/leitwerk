import { registerRepositoryDiscovery } from "@leitwerk-dev/coding/repository-host";
import {
	coreHostCapabilities,
	type LeitwerkExtensionModule,
	type ServerExtensionAPI,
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
			client(profile, signal) {
				const value = profiles.get(profile);
				if (!value) throw new Error(`Unknown GitHub profile '${profile}'`);
				return new GitHubClient(value, signal);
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
	api: ServerExtensionAPI,
	integration: GitHubIntegration,
	options: {
		/** @public */
		now?: () => number;
		/** @internal */
		ticketCreation?: TicketCreationConfig;
	} = {},
) {
	api.provide(githubIntegration, integration);
	registerRepositoryDiscovery(api, integration);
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
	GitHubFeedbackItem,
	GitHubGitIdentity,
	GitHubIssue,
	GitHubPullRequest,
	GitHubRepository,
} from "./client.js";
export { githubFeedbackVersion, matchesGitHubPullRequest } from "./client.js";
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
	githubCheckEvidenceKey,
	githubExternal,
} from "./external.js";
export type { GitHubFeedbackEvent } from "./feedback-batch.js";
export { type GitHubIssueWatcherEvent, githubIssueWatcherSource } from "./issue-watcher.js";
export type {
	GitHubPullRequestCommit,
	GitHubReview,
	GitHubReviewComment,
	GitHubReviewInput,
	GitHubSearchCursor,
	GitHubTreeEntry,
} from "./review-api.js";
