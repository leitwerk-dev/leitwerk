import { and, eq, exists, gt, isNull, notExists, or, type SQL, sql } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
import type { LeitwerkDb } from "./database.js";
import { now } from "./repo-helpers.js";
import { apiTokens, authSessions, githubAdmissions } from "./schema.js";

/** @internal */
export type GithubAdmission = Omit<typeof githubAdmissions.$inferSelect, "boundAt">;

/** @internal */
export function createGithubAdmissionRepo(db: LeitwerkDb) {
	const githubSession = and(
		eq(authSessions.actorProvider, "github"),
		isNull(authSessions.oidcEvidenceJson),
	);
	const githubToken = and(
		eq(apiTokens.ownerKind, "user"),
		isNull(apiTokens.revokedAt),
		sql`json_extract(${apiTokens.providerBindingJson}, '$.kind') = 'oauth2'`,
	);

	const unbound = (actor: SQLiteColumn, user: SQLiteColumn) =>
		notExists(
			db
				.select()
				.from(githubAdmissions)
				.where(and(eq(githubAdmissions.actorId, actor), eq(githubAdmissions.userId, user))),
		);

	// Keep the identity pin across revocations. A recycled login must never inherit it.
	function revoke(sessions: SQL, tokens: SQL) {
		return db.transaction(() => {
			db.delete(authSessions).where(and(githubSession, sessions)).run();
			return db
				.update(apiTokens)
				.set({ revokedAt: now() })
				.where(and(githubToken, tokens))
				.returning({
					tokenId: apiTokens.id,
					ownerId: apiTokens.ownerId,
					timestamp: apiTokens.revokedAt,
				})
				.all();
		});
	}

	return {
		get(actorId: string) {
			return db.select().from(githubAdmissions).where(eq(githubAdmissions.actorId, actorId)).get();
		},
		save(grant: GithubAdmission) {
			const { organization, repository, source } = grant;
			db.insert(githubAdmissions)
				.values({ ...grant, boundAt: now() })
				.onConflictDoUpdate({
					target: githubAdmissions.actorId,
					set: { organization, repository, source },
				})
				.run();
		},
		active(userId?: number) {
			const at = now();
			const account = userId === undefined ? undefined : eq(githubAdmissions.userId, userId);
			const sessions = db
				.select()
				.from(authSessions)
				.where(
					and(
						githubSession,
						eq(authSessions.actorId, githubAdmissions.actorId),
						gt(authSessions.expiresAt, at),
					),
				);
			const tokens = db
				.select()
				.from(apiTokens)
				.where(
					and(
						githubToken,
						eq(apiTokens.ownerId, githubAdmissions.actorId),
						or(isNull(apiTokens.expiresAt), gt(apiTokens.expiresAt, at)),
					),
				);
			return db
				.select()
				.from(githubAdmissions)
				.where(and(account, or(exists(sessions), exists(tokens))))
				.all();
		},
		revokeUnbound() {
			return revoke(
				unbound(authSessions.actorId, authSessions.githubUserId),
				unbound(apiTokens.ownerId, apiTokens.githubUserId),
			);
		},
		revoke(actorId: string) {
			return revoke(eq(authSessions.actorId, actorId), eq(apiTokens.ownerId, actorId));
		},
	};
}
