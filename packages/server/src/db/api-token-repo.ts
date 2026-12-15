import type { Actor } from "@leitwerk-dev/domain";
import type { ApiTokenMetadata } from "@leitwerk-dev/protocol/http-contracts";
import { and, desc, eq, gt, isNull, or } from "drizzle-orm";
import type { OidcEvidence } from "../auth/oidc-evidence.js";
import type { LeitwerkDb } from "./database.js";
import { apiTokens } from "./schema.js";

/** @internal */
export type TokenProviderBinding =
	| {
			/** @internal */
			id: string;
			/** @internal */
			kind: "oidc";
			/** @internal */
			issuer: string;
			/** @internal */
			identityClaim: string;
	  }
	| {
			/** @internal */
			id: string;
			/** @internal */
			kind: "oauth2";
			/** @internal */
			organization: string;
	  };
/** @internal */
export interface ApiTokenOwner {
	kind: "user" | "anonymous";
	id: string;
	actor: Actor;
	providerBinding: TokenProviderBinding | null;
	oidcEvidence?: OidcEvidence | null;
	githubUserId?: number | null;
}
/** @internal */
export interface ApiTokenRecord extends ApiTokenMetadata {
	secretHash: string;
	owner: ApiTokenOwner;
}
function record(row: typeof apiTokens.$inferSelect): ApiTokenRecord {
	const {
		ownerKind,
		ownerId,
		actorJson,
		providerBindingJson,
		oidcEvidenceJson,
		githubUserId,
		...fields
	} = row;
	return {
		...fields,
		owner: {
			oidcEvidence: oidcEvidenceJson ?? null,
			githubUserId,
			kind: ownerKind,
			id: ownerId,
			actor: actorJson,
			providerBinding: providerBindingJson ?? null,
		},
	};
}
function owned(owner: ApiTokenOwner) {
	return and(eq(apiTokens.ownerKind, owner.kind), eq(apiTokens.ownerId, owner.id));
}
/** @internal */
export function createApiTokenRepo(db: LeitwerkDb) {
	return {
		/** @internal */
		create({ owner, ...fields }: ApiTokenRecord): void {
			db.insert(apiTokens)
				.values({
					...fields,
					ownerKind: owner.kind,
					ownerId: owner.id,
					actorJson: owner.actor,
					oidcEvidenceJson: owner.oidcEvidence ?? null,
					githubUserId: owner.githubUserId ?? null,
					providerBindingJson: owner.providerBinding ?? null,
				})
				.run();
		},
		/** @internal */
		list(owner: ApiTokenOwner): ApiTokenRecord[] {
			return db
				.select()
				.from(apiTokens)
				.where(owned(owner))
				.orderBy(desc(apiTokens.createdAt))
				.all()
				.map(record);
		},
		/** @internal */
		findByHash(hash: string): ApiTokenRecord | null {
			const row = db.select().from(apiTokens).where(eq(apiTokens.secretHash, hash)).get();
			return row ? record(row) : null;
		},
		/** @internal */
		revoke(owner: ApiTokenOwner, id: string, at: string): boolean {
			const filter = and(owned(owner), eq(apiTokens.id, id));
			if (!db.select({ id: apiTokens.id }).from(apiTokens).where(filter).get()) return false;
			db.update(apiTokens)
				.set({ revokedAt: at })
				.where(and(filter, isNull(apiTokens.revokedAt)))
				.run();
			return true;
		},
		/** @internal */
		revokeAll(owner: ApiTokenOwner, at: string): number {
			const result = db
				.update(apiTokens)
				.set({ revokedAt: at })
				.where(and(owned(owner), isNull(apiTokens.revokedAt)))
				.run();
			return Number(result.changes);
		},
		/** @internal */
		revokeAnonymous(at: string): number {
			const result = db
				.update(apiTokens)
				.set({ revokedAt: at })
				.where(and(eq(apiTokens.ownerKind, "anonymous"), isNull(apiTokens.revokedAt)))
				.run();
			return Number(result.changes);
		},
		/** @internal */
		touchIfActive(id: string, at: string): boolean {
			const result = db
				.update(apiTokens)
				.set({ lastUsedAt: at })
				.where(
					and(
						eq(apiTokens.id, id),
						isNull(apiTokens.revokedAt),
						or(isNull(apiTokens.expiresAt), gt(apiTokens.expiresAt, at)),
					),
				)
				.run();
			return result.changes > 0;
		},
	};
}
