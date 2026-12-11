/** Common issue and pull-request response fields used by repository integrations. @public */
export interface RepositoryIssue {
	number: number;
	title: string;
	body: string | null;
	state: string;
	html_url: string;
	updated_at: string;
	user: {
		/** @public */
		login: string;
	};
	labels: Array<{
		/** @public */
		id: number;
		/** @public */
		name: string;
	}>;
}

/** @public */
export interface RepositoryPullRequest {
	number: number;
	/** @internal */
	title: string;
	/** @internal */
	body: string | null;
	/** @internal */
	state: string;
	merged: boolean;
	/** @internal */
	mergeable?: boolean | null;
	/** @internal */
	mergeable_state?: string | null;
	merge_commit_sha: string | null;
	html_url: string;
	head: {
		/** @internal */
		ref: string;
		/** @public */
		sha: string;
		/** @internal */
		repo?: RepositoryPullRequestRepository | null;
	};
	/** @internal */
	base: {
		/** @internal */
		ref: string;
		/** @internal */
		sha: string;
		/** @internal */
		repo?: RepositoryPullRequestRepository | null;
	};
}

/** @internal */
interface RepositoryPullRequestRepository {
	/** @internal */
	id: number;
	/** @internal */
	full_name: string;
}
