import { createCapabilityToken } from "@leitwerk-dev/process-sdk";
import type { GitHubClient } from "./client.js";

/** Public contract shared by HTTP and local adapters. @public */
export type GitHubClientLike = Omit<
	GitHubClient,
	| "addReviewReply"
	| "createPullRequestReview"
	| "findOwnReviewThread"
	| "getCommitTree"
	| "getRepository"
	| "isRepositoryCollaborator"
	| "listPullRequestCommits"
	| "listPullRequestRepositories"
	| "listPullRequestReviews"
	| "listReviewComments"
	| "pullRequestMergeBase"
	| "resolveReviewThread"
	| "searchPullRequests"
>;

/** @internal */
export type GitHubReviewClient = Pick<GitHubClient, keyof GitHubClient>;

/** @public */
export interface GitHubIntegration {
	/** @public */
	profiles?(): readonly string[];
	/** An optional signal cancels the entire operation, including paginated requests. @public */
	client(profile: string, signal?: AbortSignal): GitHubClientLike;
}

/** @internal */
export interface GitHubReviewIntegration extends GitHubIntegration {
	/** @internal */
	client(profile: string, signal?: AbortSignal): GitHubReviewClient;
}

/** @public */
export const githubIntegration = createCapabilityToken<GitHubIntegration>(
	"@leitwerk-private/github.integration",
);

/** @internal */
export const githubReviewIntegration = createCapabilityToken<GitHubReviewIntegration>(
	"@leitwerk-private/github.review-integration",
);
