import type { GithubAdmission } from "../db/github-admission-repo.js";
import type { RepositoryBundle } from "../db/repositories.js";
import type { ResolvedGithubProvider } from "./auth-config.js";
import { createGithubApp } from "./github-app.js";
import { LoginError } from "./login-error.js";

const RECHECK_MS = 5 * 60_000;

/** @internal */
export function createGithubAccess(
	provider: ResolvedGithubProvider,
	repo: RepositoryBundle["githubAdmissions"],
	fetchImpl?: typeof fetch,
	logger?: { warn(message: string): void },
) {
	const { organization, collaborators } = provider;
	const app = collaborators && createGithubApp(organization, collaborators, fetchImpl);
	const repository = collaborators?.repository ?? null;
	const validUntil = new Map<string, number>();
	const pending = new Map<string, Promise<boolean>>();
	const recheckAfterRemoval = new Set<string>();
	const disconnected = new Set<(actorId: string) => void>();
	function invalidate(actorId: string) {
		validUntil.delete(actorId);
		for (const close of disconnected) close(actorId);
	}
	function revoke(actorId: string) {
		invalidate(actorId);
		repo.revoke(actorId);
	}

	// Remove stale credentials before accepting any requests, including on rollback.
	if (app) repo.revokeUnbound();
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

	async function check(grant: GithubAdmission) {
		if (!app) return false;
		const { actorId, userId } = grant;
		let source: GithubAdmission["source"] | null;
		try {
			// A removal received during an in-flight lookup supersedes its answer.
			do {
				recheckAfterRemoval.delete(actorId);
				source = await app.recheck(actorId.slice("github:".length), userId);
			} while (recheckAfterRemoval.has(actorId));
		} catch {
			// A temporary outage blocks new work without destroying credentials.
			logger?.warn("GitHub admission check unavailable");
			invalidate(actorId);
			return false;
		}
		if (!source) {
			logger?.warn("GitHub admission revoked");
			revoke(actorId);
			return false;
		}
		accept({ ...grant, repository, source });
		return true;
	}

	function refresh(grant: GithubAdmission) {
		const actorId = grant.actorId;
		let work = pending.get(actorId);
		if (!work) {
			work = check(grant).finally(() => {
				pending.delete(actorId);
				recheckAfterRemoval.delete(actorId);
			});
			pending.set(actorId, work);
		}
		return work;
	}

	return {
		organization,
		collaborators,
		validSignature: app?.validSignature,
		async admit(login: string, userId: number, member: boolean) {
			const actorId = `github:${login}`;
			const source = member
				? "organization"
				: (await app?.collaborator(login))
					? "collaborator"
					: null;
			const checking = pending.get(actorId);
			if (checking && !(await checking)) throw new LoginError("denied");
			const previous = repo.get(actorId);
			if (!source || (previous && previous.userId !== userId)) {
				if (previous) revoke(actorId);
				throw new LoginError("denied");
			}
			accept({ actorId, userId, organization, repository, source });
		},
		async allows(actorId: string) {
			if (!app) return true;
			if ((validUntil.get(actorId) ?? 0) > Date.now()) return true;
			const grant = repo.get(actorId);
			return grant ? refresh(grant) : false;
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
			for (const grant of repo.active()) {
				if (grant.userId !== userId) continue;
				// A signed removal is a reason to check both relationships again.
				// Never grant access based on a webhook payload.
				const { actorId } = grant;
				validUntil.delete(actorId);
				if (pending.has(actorId)) recheckAfterRemoval.add(actorId);
				await refresh(grant);
			}
		},
		onInvalidated(handler: (actorId: string) => void) {
			disconnected.add(handler);
			return () => disconnected.delete(handler);
		},
	};
}

/** @internal */
export type GithubAccess = ReturnType<typeof createGithubAccess>;
