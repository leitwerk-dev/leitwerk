import type { RepositoryPullRequest } from "@leitwerk-dev/coding/repository-host";

/** @public */
export interface GitHubPullRequest extends RepositoryPullRequest {
	/** @internal */ draft?: boolean;
	/** @internal */ user?: {
		/** @internal */
		login: string;
	} | null;
	/** @internal */ labels?: Array<{
		/** @internal */
		name: string;
	}>;
	/** @internal */ commits?: number;
}

/** @internal */
export interface GitHubPullRequestCommit {
	/** @internal */ sha: string;
	/** @internal */ parents: Array<{
		/** @internal */
		sha: string;
	}>;
	/** @internal */ commit: {
		/** @internal */ author: {
			/** @internal */
			email: string;
			/** @internal */
			date: string;
		} | null;
		/** @internal */ message: string;
	};
}

/** @internal */
export interface GitHubReviewCommentInput {
	/** @internal */ path: string;
	/** @internal */ line: number;
	/** @internal */ side: "LEFT" | "RIGHT";
	/** @internal */ body: string;
}

/** @internal */
export interface GitHubReviewInput {
	/** @internal */ commit_id: string;
	/** @internal */ event: "APPROVE" | "REQUEST_CHANGES" | "COMMENT";
	/** @internal */ body: string;
	/** @internal */ comments?: GitHubReviewCommentInput[];
}

/** @internal */
export interface GitHubReview {
	/** @internal */ id: number;
	/** @internal */ body: string | null;
	/** @internal */ user: {
		/** @internal */
		login: string;
	} | null;
	/** @internal */ state: string;
}

/** @internal */
export interface GitHubReviewComment extends GitHubReviewCommentInput {
	/** @internal */ id: number;
	/** @internal */ node_id: string;
	/** @internal */ user: GitHubReview["user"];
	/** @internal */ in_reply_to_id?: number;
}

/** @internal */
export interface GitHubReviewThreadResolution {
	/** @internal */ id: string;
	/** @internal */ isResolved: boolean;
}

/** @internal */
export interface GitHubReviewThread extends GitHubReviewThreadResolution {
	/** @internal */ viewerCanResolve: boolean;
}

/** @internal */
export interface GitHubSearchPullRequest {
	/** @internal */ number: number;
	/** @internal */ repository_url: string;
}

/** @internal */
export interface GitHubSearchCursor {
	/** @internal */ chunk: number;
	/** @internal */ page: number;
}

/** @internal */
export interface GitHubTreeEntry {
	/** @internal */ path: string;
	/** @internal */ mode: string;
	/** @internal */ sha: string;
	/** @internal */ type: string;
}
