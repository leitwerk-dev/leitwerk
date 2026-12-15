import type { GithubAdmission } from "../db/github-admission-repo.js";
import type { RepositoryBundle } from "../db/repositories.js";
import type { ResolvedGithubProvider } from "./auth-config.js";
import { createGithubApp } from "./github-app.js";
import type { GithubOauthClient } from "./github-oauth-client.js";
import { LoginError } from "./login-error.js";

const RECHECK_MS = 5 * 60_000;
type Decision = "allowed" | "denied" | "unavailable";

/** @internal */
export interface GithubAccessLogger {
	warn(message: string): void;
	info(fields: Record<string, unknown>, message: string): void;
}

/** @internal */
export function createGithubAccess(
	provider: ResolvedGithubProvider,
	repo: RepositoryBundle["githubAdmissions"],
	fetchImpl?: typeof fetch,
	logger?: GithubAccessLogger,
) {
	const { organization, collaborators } = provider;
	const app = collaborators && createGithubApp(organization, collaborators, fetchImpl);
	const repository = collaborators?.repository ?? null;
	const validUntil = new Map<string, number>();
	const pending = new Map<string, Promise<Decision>>();
	const loginRemovals = new Set<Set<number>>();
	const superseded = new Set<string>();
	const disconnected = new Set<(actorId: string) => void>();
	function invalidate(actorId: string) {
		validUntil.delete(actorId);
		for (const close of disconnected) close(actorId);
	}
	function auditRevocations(tokens: ReturnType<typeof repo.revoke>) {
		for (const token of tokens)
			logger?.info(
				{
					event: "api_token_audit",
					operation: "token_revocation",
					source: "github_admission",
					ownerKind: "user",
					outcome: "accepted",
					...token,
				},
				"GitHub admission revoked an API token",
			);
	}
	function revoke(actorId: string) {
		invalidate(actorId);
		auditRevocations(repo.revoke(actorId));
	}
	function cancelLogins(userId: number) {
		for (const removed of loginRemovals) removed.add(userId);
	}

	// Remove stale credentials before accepting any requests, including on rollback.
	if (app) auditRevocations(repo.revokeUnbound());
	for (const grant of repo.active()) {
		if (
			grant.organization !== organization ||
			(grant.source === "collaborator" && grant.repository !== repository)
		)
			revoke(grant.actorId);
	}

	function accept(grant: GithubAdmission) {
		repo.save(grant);
		if (app) validUntil.set(grant.actorId, Date.now() + RECHECK_MS);
	}

	async function check(grant: GithubAdmission): Promise<Decision> {
		if (!app) return "denied";
		const { actorId, userId } = grant;
		let source: GithubAdmission["source"] | null;
		try {
			do {
				superseded.delete(actorId);
				source = await app.recheck(actorId.slice("github:".length), userId);
			} while (superseded.has(actorId));
		} catch {
			// A temporary outage blocks new work without destroying credentials.
			logger?.warn("GitHub admission check unavailable");
			invalidate(actorId);
			return "unavailable";
		} finally {
			pending.delete(actorId);
			superseded.delete(actorId);
		}
		if (!source) {
			logger?.warn("GitHub admission revoked");
			cancelLogins(userId);
			revoke(actorId);
			return "denied";
		}
		accept({ ...grant, repository, source });
		return "allowed";
	}

	function refresh(grant: GithubAdmission) {
		const actorId = grant.actorId;
		let work = pending.get(actorId);
		if (!work) {
			work = check(grant);
			pending.set(actorId, work);
		}
		return work;
	}

	function requireFreshCheck(grant: GithubAdmission) {
		validUntil.delete(grant.actorId);
		if (pending.has(grant.actorId)) superseded.add(grant.actorId);
		return refresh(grant);
	}

	return {
		organization,
		collaborators,
		validSignature: app?.validSignature,
		async admit(exchange: () => ReturnType<GithubOauthClient["exchangeCallback"]>) {
			// Start before OAuth observes membership. A first login has no saved
			// grant yet, and a removal check can finish before the response arrives.
			const removed = new Set<number>();
			loginRemovals.add(removed);
			try {
				const { claims, organizationMember } = await exchange();
				const { login, id: userId } = claims;
				const actorId = `github:${login}`;
				const source = organizationMember ? "organization" : await app?.collaborator(login, userId);
				const checking = pending.get(actorId);
				if (checking) {
					const decision = await checking;
					if (decision !== "allowed") throw new LoginError(decision);
				}
				if (removed.has(userId)) throw new LoginError("denied");
				const previous = repo.get(actorId);
				if (!source || (previous && previous.userId !== userId)) {
					// A denied callback may predate a successful login in another browser.
					if (previous && app) await requireFreshCheck(previous);
					else if (previous) revoke(actorId);
					throw new LoginError("denied");
				}
				accept({ actorId, userId, organization, repository, source });
				return claims;
			} finally {
				loginRemovals.delete(removed);
			}
		},
		async allows(actorId: string) {
			if (!app) return true;
			if ((validUntil.get(actorId) ?? 0) > Date.now()) return true;
			const grant = repo.get(actorId);
			return grant ? (await refresh(grant)) === "allowed" : false;
		},
		async sweep(signal?: AbortSignal) {
			if (!app) return;
			for (const [id, expiry] of validUntil) if (expiry <= Date.now()) validUntil.delete(id);
			for (const grant of repo.active()) {
				if (signal?.aborted) return;
				await refresh(grant);
			}
		},
		async removed(userId: number) {
			if (!app) return;
			cancelLogins(userId);
			// Invalidate every handle for this account before waiting on any one lookup.
			await Promise.all(repo.active(userId).map(requireFreshCheck));
		},
		onInvalidated(handler: (actorId: string) => void) {
			disconnected.add(handler);
			return () => disconnected.delete(handler);
		},
	};
}

/** @internal */
export type GithubAccess = ReturnType<typeof createGithubAccess>;
