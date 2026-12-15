import { describe, expect, it } from "vitest";
import { getDefaultConfig } from "../config/config-loader.js";
import { createAllRepos } from "../db/repositories.js";
import { createOwnedInMemoryDatabase as createInMemoryDatabase } from "../test-helpers/owned-test-deps.js";
import { resolveAuthConfig } from "./auth-config.js";
import { createAuthService } from "./auth-service.js";
import { createTestOidcLogin, createTestSession, testAuthConfig } from "./auth-test-helpers.js";
import { hashOpaqueToken } from "./auth-tokens.js";
import type { GithubOauthClient } from "./github-oauth-client.js";

describe("auth config resolution", () => {
	it("keeps auth disabled when no provider is configured", () => {
		const resolved = resolveAuthConfig(getDefaultConfig());
		expect(resolved.enabled).toBe(false);
		expect(resolved.sessionCookieName).toBe("leitwerk_session");
	});

	it("keeps auth disabled unless explicitly enabled even when a provider is configured", () => {
		const config = testAuthConfig();
		if (config.auth) delete config.auth.enabled;

		const resolved = resolveAuthConfig(config);

		expect(resolved.enabled).toBe(false);
		expect(resolved.providers).toHaveLength(1);
	});

	it("derives provider defaults from server base_url", () => {
		const config = testAuthConfig({ baseUrl: "https://leitwerk.example.test/base" });
		const resolved = resolveAuthConfig(config);
		expect(resolved.enabled).toBe(true);
		expect(resolved.providers[0]).toMatchObject({
			redirect_uri: "https://leitwerk.example.test/auth/callback",
			identity_claim: "preferred_username",
			scopes: ["openid", "profile", "email"],
		});
		expect(resolved.secureCookies).toBe(true);
	});
});

describe("OIDC actor derivation", () => {
	it("uses the configured identity claim and namespaces the actor by provider", async () => {
		const { completeLogin } = createTestOidcLogin(
			testAuthConfig({ provider: { identity_claim: "email" } }),
			{
				idTokenClaims: {
					email: "alice",
					preferred_username: "wrong-default",
					sub: "wrong-sub",
					name: "Alice A.",
				},
			},
		);
		const { actor } = await completeLogin();
		expect(actor).toEqual({
			id: "identity:alice",
			kind: "user",
			provider: "identity",
			displayName: "Alice A.",
		});
	});

	it("rejects login when the identity claim is missing", async () => {
		const { completeLogin } = createTestOidcLogin(testAuthConfig(), {
			idTokenClaims: { sub: "123" },
		});
		await expect(completeLogin()).rejects.toThrow(
			"Authentication identity claim preferred_username was not present",
		);
	});
});

describe("auth service login flow", () => {
	it("creates a session for a GitHub organization member authenticated by its adapter", async () => {
		const config = getDefaultConfig();
		config.server.base_url = "https://leitwerk.example.test";
		config.auth = {
			enabled: true,
			providers: [
				{
					id: "github",
					kind: "oauth2",
					client_id: "client",
					client_secret: "secret",
					organization: "leitwerk-dev",
				},
			],
		};
		const githubClient: GithubOauthClient = {
			async createAuthorizationRequest() {
				return {
					state: "github-state",
					pkceVerifier: "unused",
					redirectUrl: "https://github.com/login/oauth/authorize",
				};
			},
			async exchangeCallback() {
				return { claims: { id: 21, login: "alice", name: "Alice" }, organizationMember: true };
			},
		};
		const repos = createAllRepos(createInMemoryDatabase());
		const service = createAuthService({ config, repos, githubClient });
		const flow = await service.startLogin();

		const completed = await service.completeLogin({
			loginCookieValue: flow.cookieValue,
			callbackUrl: new URL("https://leitwerk.example.test/auth/callback?code=c&state=github-state"),
		});

		expect(completed.actor).toMatchObject({
			id: "github:alice",
			provider: "github",
			displayName: "Alice",
		});
		expect(await service.resolveSession(completed.sessionCookieValue)).toEqual(completed.actor);
		expect(await service.userInformation(completed.sessionCookieValue)).toBeNull();
	});

	it("creates a session for an allowlisted OIDC identity and resolves it from the opaque cookie", async () => {
		const { auth, repos, completeLogin } = createTestOidcLogin(testAuthConfig(), {
			idTokenClaims: { sub: "subject-alice", preferred_username: "alice", name: "Alice" },
		});
		const completed = await completeLogin();

		expect(completed.actor.id).toBe("identity:alice");
		expect(await auth.resolveSession(completed.sessionCookieValue)).toMatchObject({
			id: "identity:alice",
			displayName: "Alice",
		});
		expect(repos.authSessions.getValid(completed.sessionCookieValue)).toBeNull();
	});

	it("rejects sessions for providers that are no longer configured", async () => {
		const repos = createAllRepos(createInMemoryDatabase());
		const service = createAuthService({ config: testAuthConfig(), repos });
		const rawSession = createTestSession(repos, {
			id: "codehost:alice",
			kind: "user",
			provider: "codehost",
		});

		expect(await service.resolveSession(rawSession)).toBeNull();
		expect(repos.authSessions.getValid(hashOpaqueToken(rawSession))).toBeNull();
	});

	it("sweeps expired session and login-flow rows", () => {
		const repos = createAllRepos(createInMemoryDatabase());
		const service = createAuthService({ config: testAuthConfig(), repos });
		repos.authSessions.create({
			idHash: hashOpaqueToken("expired-session"),
			actor: { id: "identity:alice", kind: "user", provider: "identity" },
			expiresAt: "2000-01-01T00:00:00.000Z",
		});
		repos.authLoginFlows.create({
			idHash: hashOpaqueToken("expired-flow"),
			providerId: "identity",
			state: "state",
			pkceVerifier: "verifier",
			expiresAt: "2000-01-01T00:00:00.000Z",
		});

		expect(service.sweepExpiredAuthState()).toEqual({ sessions: 1, loginFlows: 1 });
		expect(repos.authSessions.getValid(hashOpaqueToken("expired-session"))).toBeNull();
		expect(repos.authLoginFlows.getValid(hashOpaqueToken("expired-flow"))).toBeNull();
	});

	it("rejects non-allowlisted identities", async () => {
		const { completeLogin } = createTestOidcLogin(testAuthConfig(), {
			idTokenClaims: { sub: "subject-mallory", preferred_username: "mallory" },
		});
		await expect(completeLogin()).rejects.toThrow();
	});
});
