import type { GitHubClientLike, GitHubPullRequest, GitHubRepository } from "@leitwerk-dev/github";
import { IntegrationHttpError } from "@leitwerk-dev/process-sdk";

/** @internal */
export interface Revision {
	headSha: string;
	baseSha: string;
	mergeBaseSha: string;
	commits: Array<{ sha: string; parents: string[]; identity: string }>;
}

/** @internal */
export async function captureRevision(
	client: GitHubClientLike,
	repo: GitHubRepository,
	pr: GitHubPullRequest,
): Promise<Revision | null> {
	const owner = repo.owner.login;
	const [mergeBaseSha, commits] = await Promise.all([
		client.pullRequestMergeBase(owner, repo.name, pr.base.sha, pr.head.sha),
		client.listPullRequestCommits(owner, repo.name, pr.number),
	]);
	const latest = await client.getPullRequest(owner, repo.name, pr.number);
	if (
		latest.head.sha !== pr.head.sha ||
		latest.base.sha !== pr.base.sha ||
		latest.commits !== pr.commits ||
		latest.state !== pr.state ||
		latest.draft !== pr.draft ||
		commits.length !== pr.commits ||
		!commits.some(({ sha }) => sha === pr.head.sha)
	)
		return null;
	return {
		headSha: pr.head.sha,
		baseSha: pr.base.sha,
		mergeBaseSha,
		commits: commits.map(({ sha, parents, commit }) => ({
			sha,
			parents: parents.map((parent) => parent.sha),
			identity: JSON.stringify([
				commit.author?.email ?? null,
				commit.author?.date ?? null,
				commit.message,
			]),
		})),
	};
}

/** @internal */
export async function needsReview(
	previous: Revision,
	next: Revision,
	isBaseAncestor: (sha: string) => Promise<boolean>,
): Promise<boolean> {
	if (previous.headSha === next.headSha) return false;
	const old = new Set(previous.commits.map(({ sha }) => sha));
	const bySha = new Map(next.commits.map((commit) => [commit.sha, commit]));
	const additions = next.commits.filter(({ sha }) => !old.has(sha));
	// Base merges must follow the previous head on the first-parent chain, and
	// every incoming parent outside that chain must actually belong to the base.
	const chain = new Set<string>();
	let cursor = next.headSha;
	while (cursor !== previous.headSha && !chain.has(cursor)) {
		const merge = bySha.get(cursor);
		if (!merge || merge.parents.length < 2 || old.has(cursor)) break;
		chain.add(cursor);
		cursor = merge.parents[0];
	}
	if (cursor === previous.headSha && additions.every(({ sha }) => chain.has(sha))) {
		const incoming = new Set(additions.flatMap(({ parents }) => parents.slice(1)));
		const ancestry = await Promise.all([...incoming].map(isBaseAncestor));
		if (ancestry.every(Boolean)) return false;
	}
	if (
		next.mergeBaseSha === previous.mergeBaseSha ||
		next.commits.some(({ sha }) => sha === previous.headSha)
	)
		return true;
	// A rebase preserves author identity, date and message even when applying a
	// commit needs minor conflict resolution. Count occurrences, not just keys.
	const identities = new Map<string, number>();
	for (const { identity } of previous.commits)
		identities.set(identity, (identities.get(identity) ?? 0) + 1);
	return next.commits.some(({ identity }) => {
		const count = identities.get(identity) ?? 0;
		identities.set(identity, count - 1);
		return count <= 0;
	});
}

/** @internal */
export function requiresReview(
	client: GitHubClientLike,
	repo: GitHubRepository,
	previous: Revision,
	next: Revision,
) {
	return needsReview(previous, next, (sha) =>
		client.isAncestor(repo.owner.login, repo.name, sha, next.baseSha).catch((error: unknown) => {
			if (error instanceof IntegrationHttpError && error.status === 404) return false;
			throw error;
		}),
	);
}
