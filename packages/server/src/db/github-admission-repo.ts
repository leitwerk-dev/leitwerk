import { and, eq, exists, gt, gte, isNull, notExists, or, sql } from "drizzle-orm";
import type { LeitwerkDb } from "./database.js";
import { now } from "./repo-helpers.js";
import { apiTokens, authSessions, githubAdmissions } from "./schema.js";

/** @internal */
export type GithubAdmission = Omit<typeof githubAdmissions.$inferSelect, "boundAt">;

/** @internal */
export function createGithubAdmissionRepo(db: LeitwerkDb) {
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
		active() {
			const at = now();
			return db
				.select()
				.from(githubAdmissions)
				.where(
					or(
						exists(
							db
								.select()
								.from(authSessions)
								.where(
									and(
										eq(authSessions.actorId, githubAdmissions.actorId),
										gt(authSessions.expiresAt, at),
									),
								),
						),
						exists(
							db
								.select()
								.from(apiTokens)
								.where(
									and(
										eq(apiTokens.ownerKind, "user"),
										eq(apiTokens.ownerId, githubAdmissions.actorId),
										isNull(apiTokens.revokedAt),
										or(isNull(apiTokens.expiresAt), gt(apiTokens.expiresAt, at)),
									),
								),
						),
					),
				)
				.all();
		},
		// Old GitHub credentials contain only a mutable login. Never let a new
		// sign-in silently attach an unverified credential to a numeric ID.
		revokeUnbound() {
			db.transaction(() => {
				db.delete(authSessions)
					.where(
						and(
							eq(authSessions.actorProvider, "github"),
							isNull(authSessions.oidcEvidenceJson),
							notExists(
								db
									.select()
									.from(githubAdmissions)
									.where(
										and(
											eq(githubAdmissions.actorId, authSessions.actorId),
											gte(authSessions.createdAt, githubAdmissions.boundAt),
										),
									),
							),
						),
					)
					.run();
				db.update(apiTokens)
					.set({ revokedAt: now() })
					.where(
						and(
							eq(apiTokens.ownerKind, "user"),
							isNull(apiTokens.revokedAt),
							sql`json_extract(${apiTokens.providerBindingJson}, '$.kind') = 'oauth2'`,
							notExists(
								db
									.select()
									.from(githubAdmissions)
									.where(
										and(
											eq(githubAdmissions.actorId, apiTokens.ownerId),
											gte(apiTokens.createdAt, githubAdmissions.boundAt),
										),
									),
							),
						),
					)
					.run();
			});
		},
		revoke(actorId: string) {
			db.transaction(() => {
				db.delete(authSessions)
					.where(and(eq(authSessions.actorId, actorId), isNull(authSessions.oidcEvidenceJson)))
					.run();
				db.update(apiTokens)
					.set({ revokedAt: now() })
					.where(
						and(
							eq(apiTokens.ownerKind, "user"),
							eq(apiTokens.ownerId, actorId),
							isNull(apiTokens.revokedAt),
							sql`json_extract(${apiTokens.providerBindingJson}, '$.kind') = 'oauth2'`,
						),
					)
					.run();
				// Keep the identity pin across a revocation. A later owner of the
				// same login must not inherit the original actor's account.
			});
		},
	};
}
