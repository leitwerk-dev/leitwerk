import type {
	GitHubPullRequest,
	GitHubRepository,
	GitHubReviewClient,
	GitHubTreeEntry,
} from "@leitwerk-dev/github";
import { IntegrationHttpError } from "@leitwerk-dev/process-sdk";

/** @internal */
export interface Revision {
	headSha: string;
	baseSha: string;
	mergeBaseSha: string;
	commits: Array<{ sha: string; parents: string[]; identity: string }>;
}

/** @internal */
export function matchesPullRequestRevision(
	pr: GitHubPullRequest,
	revision: Pick<Revision, "headSha" | "baseSha">,
) {
	return pr.head.sha === revision.headSha && pr.base.sha === revision.baseSha;
}

/** @internal */
export async function captureRevision(
	client: GitHubReviewClient,
	repo: GitHubRepository,
	pr: GitHubPullRequest,
	signal?: AbortSignal,
): Promise<Revision | null> {
	const owner = repo.owner.login;
	const [mergeBaseSha, commits] = await Promise.all([
		client.pullRequestMergeBase(owner, repo.name, pr.base.sha, pr.head.sha, signal),
		client.listPullRequestCommits(owner, repo.name, pr.number, signal),
	]);
	const latest = await client.getPullRequest(owner, repo.name, pr.number, signal);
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

async function needsReview(
	previous: Revision,
	next: Revision,
	isBaseAncestor: (sha: string) => Promise<boolean>,
	sameChange: () => Promise<boolean>,
): Promise<boolean> {
	if (previous.headSha === next.headSha)
		return previous.mergeBaseSha !== next.mergeBaseSha && !(await sameChange());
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
		if (ancestry.every(Boolean)) return !(await sameChange());
	}
	if (
		next.mergeBaseSha === previous.mergeBaseSha ||
		next.commits.some(({ sha }) => sha === previous.headSha)
	)
		return true;
	// Author identity, date and message identify candidates for content comparison.
	// Count occurrences so a repeated commit consumes a separate match.
	const identities = new Map<string, number>();
	for (const { identity } of previous.commits)
		identities.set(identity, (identities.get(identity) ?? 0) + 1);
	const changedIdentities = next.commits.some(({ identity }) => {
		const count = identities.get(identity) ?? 0;
		identities.set(identity, count - 1);
		return count <= 0;
	});
	return changedIdentities || !(await sameChange());
}

function treeDelta(base: GitHubTreeEntry[], head: GitHubTreeEntry[]) {
	// Object IDs and modes include binary changes and executable bits.
	const files = (entries: GitHubTreeEntry[]) =>
		new Map(
			entries
				.filter(({ type }) => type !== "tree")
				.map(({ path, mode, sha }) => [path, `${mode} ${sha}`]),
		);
	const before = files(base);
	const after = files(head);
	const changes = new Map<string, string>();
	for (const path of new Set([...before.keys(), ...after.keys()])) {
		const old = before.get(path);
		const current = after.get(path);
		if (old !== current) changes.set(path, JSON.stringify([old, current]));
	}
	return changes;
}

function unavailableEvidence(error: unknown, signal?: AbortSignal) {
	signal?.throwIfAborted();
	return (
		error instanceof IntegrationHttpError ||
		error instanceof TypeError ||
		(error instanceof Error && error.name === "TimeoutError")
	);
}

/** @internal */
export function requiresReview(
	client: GitHubReviewClient,
	repo: GitHubRepository,
	previous: Revision,
	next: Revision,
	signal?: AbortSignal,
) {
	const owner = repo.owner.login;
	const name = repo.name;
	const isBaseAncestor = (sha: string) =>
		client.isAncestor(owner, name, sha, next.baseSha, signal).catch((error: unknown) => {
			if (unavailableEvidence(error, signal)) return false;
			throw error;
		});
	return needsReview(previous, next, isBaseAncestor, async () => {
		const shas = [previous.mergeBaseSha, previous.headSha, next.mergeBaseSha, next.headSha];
		const reads = new Map(
			[...new Set(shas)].map((sha) => [sha, client.getCommitTree(owner, name, sha, signal)]),
		);
		try {
			const [oldBase, oldHead, newBase, newHead] = await Promise.all(
				shas.map((sha) => reads.get(sha)),
			);
			if (!oldBase || !oldHead || !newBase || !newHead) return false;
			const before = treeDelta(oldBase, oldHead);
			const after = treeDelta(newBase, newHead);
			return (
				before.size === after.size &&
				[...before].every(([path, delta]) => after.get(path) === delta)
			);
		} catch (error) {
			if (unavailableEvidence(error, signal)) return false;
			throw error;
		}
	});
}
