/** @internal */
export interface ApiTokenMetadata {
	id: string;
	prefix: string;
	name: string;
	createdAt: string;
	expiresAt: string | null;
	revokedAt: string | null;
	lastUsedAt: string | null;
}
/** @internal */
export interface ApiTokenPolicy {
	enabled: boolean;
	defaultTtlMs: number;
	maxTtlMs: number;
	allowNoExpiry: boolean;
}
/** @internal */
export interface ApiTokensResponseBody {
	tokens: ApiTokenMetadata[];
	policy: ApiTokenPolicy;
	csrfToken: string;
}
/** @internal */
export interface CreateApiTokenResponseBody {
	token: ApiTokenMetadata;
	secret: string;
}
