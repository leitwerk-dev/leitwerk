import { type Actor, ADMIN_ACTOR } from "@leitwerk-dev/domain";
import type { LeitwerkConfig } from "../config/config-types.js";
import type { ApiTokenOwner, RepositoryBundle } from "../db/repositories.js";
import { resolveApiTokenPolicy } from "./api-token-policy.js";
import {
	type ApiTokenService,
	createApiTokenService,
	tokenProviderBinding,
} from "./api-token-service.js";
import { createAuthClient } from "./auth-client.js";
import {
	isActorAllowedByConfig,
	type ResolvedAuthConfig,
	resolveAuthConfig,
} from "./auth-config.js";
import { generateOpaqueToken, hashOpaqueToken, isoFromNow } from "./auth-tokens.js";
import { createGithubAccess, type GithubAccess, type GithubAccessLogger } from "./github-access.js";
import type { GithubOauthClient } from "./github-oauth-client.js";
import { LoginError } from "./login-error.js";
import type { OidcClient } from "./oidc-client.js";
import type { OidcEvidence } from "./oidc-evidence.js";

export interface CreatedLoginFlow {
	cookieValue: string;
	redirectUrl: string;
	expiresAt: string;
}

export interface CompletedLogin {
	sessionCookieValue: string;
	actor: Actor;
	expiresAt: string;
}

export interface AuthSweepResult {
	sessions: number;
	loginFlows: number;
}

export interface AuthService {
	readonly config: ResolvedAuthConfig;
	readonly apiTokens: ApiTokenService;
	readonly githubAccess?: GithubAccess;
	startLogin(): Promise<CreatedLoginFlow>;
	completeLogin(input: { loginCookieValue: string; callbackUrl: URL }): Promise<CompletedLogin>;
	resolveSession(cookieValue: string | undefined): Promise<Actor | null>;
	/** @internal */
	tokenOwnerForSession(cookieValue: string | undefined): Promise<ApiTokenOwner | null>;
	userInformation(cookieValue: string | undefined): Promise<OidcEvidence | null>;
	logout(cookieValue: string | undefined): void;
	sweepExpiredAuthState(): AuthSweepResult;
	startExpiredAuthStateSweep(intervalMs?: number): () => Promise<void>;
}

const DEFAULT_AUTH_SWEEP_INTERVAL_MS = 5 * 60 * 1000;

export function createAuthService(input: {
	config: LeitwerkConfig;
	repos: Pick<
		RepositoryBundle,
		"authSessions" | "authLoginFlows" | "apiTokens" | "githubAdmissions"
	>;
	oidcClient?: OidcClient;
	githubClient?: GithubOauthClient;
	githubAppFetch?: typeof fetch;
	logger?: GithubAccessLogger;
}): AuthService {
	const auth = resolveAuthConfig(input.config);
	const provider = auth.providers[0];
	const githubAccess =
		auth.enabled && provider?.kind === "oauth2"
			? createGithubAccess(
					provider,
					input.repos.githubAdmissions,
					input.githubAppFetch,
					input.logger,
				)
			: undefined;
	const authClient = createAuthClient({
		oidc: input.oidcClient,
		github: input.githubClient,
		githubAccess,
	});
	const sweepExpiredAuthState = (): AuthSweepResult => ({
		sessions: input.repos.authSessions.deleteExpired(),
		loginFlows: input.repos.authLoginFlows.deleteExpired(),
	});
	sweepExpiredAuthState();

	async function resolveSessionRecord(cookieValue: string | undefined) {
		if (!auth.enabled || !cookieValue) return null;
		const idHash = hashOpaqueToken(cookieValue);
		const session = input.repos.authSessions.getValid(idHash);
		if (!session) return null;
		if (!isActorAllowedByConfig(session.actor, auth, session.oidcEvidence)) {
			input.repos.authSessions.delete(idHash);
			return null;
		}
		if (!githubAccess?.collaborators) return session;
		if (!(await githubAccess.allows(session.actor.id))) return null;
		return input.repos.authSessions.getValid(idHash);
	}

	return {
		config: auth,
		githubAccess,
		apiTokens: createApiTokenService({
			auth,
			githubAccess,
			policy: resolveApiTokenPolicy(input.config.auth?.api_tokens),
			repo: input.repos.apiTokens,
		}),
		async startLogin() {
			sweepExpiredAuthState();
			if (!auth.enabled || auth.providers.length === 0) {
				throw new Error("Authentication is not enabled");
			}
			const provider = auth.providers[0];
			const login = await authClient.createAuthorizationRequest(provider);
			const cookieValue = generateOpaqueToken();
			const expiresAt = isoFromNow(auth.loginFlowTtlMs);
			input.repos.authLoginFlows.create({
				idHash: hashOpaqueToken(cookieValue),
				providerId: provider.id,
				state: login.state,
				pkceVerifier: login.pkceVerifier,
				expiresAt,
			});
			return { cookieValue, redirectUrl: login.redirectUrl, expiresAt };
		},

		async completeLogin({ loginCookieValue, callbackUrl }) {
			sweepExpiredAuthState();
			if (!auth.enabled) {
				throw new Error("Authentication is not enabled");
			}
			const flowHash = hashOpaqueToken(loginCookieValue);
			const flow = input.repos.authLoginFlows.getValid(flowHash);
			if (!flow) {
				throw new LoginError("expired", "Login flow expired or was not found");
			}
			input.repos.authLoginFlows.delete(flowHash);
			const provider = auth.providers.find((p) => p.id === flow.providerId) ?? null;
			if (!provider) {
				throw new Error("Login provider is no longer configured");
			}
			if (callbackUrl.searchParams.get("state") !== flow.state) {
				throw new LoginError("expired", "Invalid authentication state");
			}
			if (callbackUrl.searchParams.has("error")) {
				throw new LoginError(
					callbackUrl.searchParams.get("error") === "access_denied" ? "cancelled" : "unavailable",
				);
			}
			const login = await authClient.exchangeCallback({
				provider,
				callbackUrl,
				state: flow.state,
				pkceVerifier: flow.pkceVerifier,
			});
			if (!isActorAllowedByConfig(login.actor, auth, login.oidcEvidence)) {
				throw new LoginError("denied", "Authenticated user does not satisfy admission policy");
			}
			const sessionCookieValue = generateOpaqueToken();
			const expiresAt = isoFromNow(auth.sessionTtlMs);
			input.repos.authSessions.create({
				idHash: hashOpaqueToken(sessionCookieValue),
				...login,
				expiresAt,
			});
			return { sessionCookieValue, actor: login.actor, expiresAt };
		},

		async resolveSession(cookieValue) {
			return (await resolveSessionRecord(cookieValue))?.actor ?? null;
		},

		async tokenOwnerForSession(cookieValue) {
			if (!auth.enabled)
				return { kind: "anonymous", id: "anonymous", actor: ADMIN_ACTOR, providerBinding: null };
			const session = await resolveSessionRecord(cookieValue);
			if (!session) return null;
			const provider = auth.providers.find((p) => p.id === session.actor.provider);
			if (!provider) return null;
			return {
				kind: "user",
				id: session.actor.id,
				actor: session.actor,
				providerBinding: tokenProviderBinding(provider),
				oidcEvidence: session.oidcEvidence,
				githubUserId: session.githubUserId,
			};
		},

		async userInformation(cookieValue) {
			return (await resolveSessionRecord(cookieValue))?.oidcEvidence ?? null;
		},

		logout(cookieValue) {
			if (cookieValue) {
				input.repos.authSessions.delete(hashOpaqueToken(cookieValue));
			}
		},

		sweepExpiredAuthState,

		startExpiredAuthStateSweep(intervalMs = DEFAULT_AUTH_SWEEP_INTERVAL_MS) {
			let running: Promise<void> | undefined;
			const controller = new AbortController();
			function refreshGithub() {
				if (!githubAccess?.collaborators || running) return;
				running = githubAccess
					.sweep(controller.signal)
					.catch(() => {
						input.logger?.warn("Failed to refresh GitHub admissions");
					})
					.finally(() => {
						running = undefined;
					});
			}
			refreshGithub();
			const timer = setInterval(() => {
				sweepExpiredAuthState();
				refreshGithub();
			}, intervalMs);
			timer.unref?.();
			return async () => {
				clearInterval(timer);
				controller.abort();
				await running;
			};
		},
	};
}
