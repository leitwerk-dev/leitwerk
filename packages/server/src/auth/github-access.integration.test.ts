import { createHmac, generateKeyPairSync, verify } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import cookie from "@fastify/cookie";
import Fastify from "fastify";
import { assert, expect, it, onTestFinished, vi } from "vitest";
import WebSocket from "ws";
import { validateConfig } from "../config/config-loader.js";
import type { AuthGithubProviderConfig } from "../config/config-types.js";
import { createAllRepos } from "../db/repositories.js";
import { registerWebsocket } from "../server-bootstrap/register-websocket.js";
import { createWorkerWebSocketIpcManager } from "../supervisor/worker-websocket-ipc.js";
import { createOwnedInMemoryDatabase } from "../test-helpers/owned-test-deps.js";
import { createBroadcaster } from "../ws/broadcast.js";
import { createAuthService } from "./auth-service.js";
import { createTestSession, setCookieValues, testAuthConfig } from "./auth-test-helpers.js";
import { hashOpaqueToken } from "./auth-tokens.js";
import { createGithubOauthClient } from "./github-oauth-client.js";
import { registerAuthRoutes } from "./routes.js";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const hookSecret = "sample-signature-key-for-fake-github";
const organization = "leitwerk-dev";
const installation = { id: 55 };
const repository = { full_name: "leitwerk-dev/leitwerk" };
const member = { id: 42, login: "Alice" };
const actor = {
	kind: "user" as const,
	id: "github:alice",
	provider: "github",
	displayName: "alice",
};

function json(value: unknown, status = 200) {
	return new Response(JSON.stringify(value), {
		status,
		headers: { "content-type": "application/json" },
	});
}

async function setup(withSockets = false) {
	const dir = mkdtempSync(join(tmpdir(), "leitwerk-test-github-"));
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
	const collaborators = {
		repository: "leitwerk",
		app_id: 33,
		installation_id: installation.id,
		private_key_file: join(dir, "app.pem"),
		webhook_secret_file: join(dir, "hook"),
	};
	writeFileSync(
		collaborators.private_key_file,
		privateKey.export({ format: "pem", type: "pkcs1" }),
		{ mode: 0o600 },
	);
	writeFileSync(collaborators.webhook_secret_file, `${hookSecret}\n`, { mode: 0o600 });
	const provider: AuthGithubProviderConfig = {
		id: "github",
		kind: "oauth2",
		client_id: "client",
		client_secret: "oauth-secret",
		organization,
		collaborators,
	};
	const config = testAuthConfig({ auth: { providers: [provider] } });
	const repos = createAllRepos(createOwnedInMemoryDatabase());
	const state = {
		membership: 404 as number | "active" | "pending",
		collaboration: 204,
		userId: 42,
		login: member.login,
		scopedRepository: repository,
	};
	const fake = vi.fn<typeof fetch>(async (url, init) => {
		const path = new URL(String(url)).pathname;
		const membership = () =>
			typeof state.membership === "number"
				? json({}, state.membership)
				: json({
						state: state.membership,
						user: { ...member, id: state.userId },
						visibility: "private",
					});
		switch (path) {
			case "/login/oauth/access_token":
				return json({ access_token: "user-oauth-token" });
			case "/user":
				return json({ login: state.login, id: state.userId });
			case "/users/alice":
				return json({ ...member, id: state.userId });
			case "/user/memberships/orgs/leitwerk-dev":
			case "/orgs/leitwerk-dev/memberships/alice":
			case "/orgs/leitwerk-dev/memberships/bob":
				return membership();
			case "/app/installations/55/access_tokens":
				return json(
					{
						token: "installation-token",
						expires_at: new Date(Date.now() + 3600_000).toISOString(),
						repositories: [state.scopedRepository],
					},
					201,
				);
			case "/repos/leitwerk-dev/leitwerk/collaborators/alice":
			case "/repos/leitwerk-dev/leitwerk/collaborators/bob":
				return new Response(null, { status: state.collaboration });
			case "/installation/repositories":
				return json({ repositories: [state.scopedRepository] });
			default:
				throw new Error(`Unexpected GitHub request ${init?.method} ${path}`);
		}
	});
	function pause(endpoint: string) {
		const original = fake.getMockImplementation();
		assert(original);
		const started = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		fake.mockImplementation(async (url, init) => {
			const response = await original(url, init);
			if (new URL(String(url)).pathname === endpoint) {
				fake.mockImplementation(original);
				started.resolve();
				await resume.promise;
			}
			return response;
		});
		return { started, resume };
	}
	const logger = { warn: vi.fn(), info: vi.fn() };
	const restart = () =>
		createAuthService({
			config,
			repos,
			githubClient: createGithubOauthClient(fake),
			githubAppFetch: fake,
			logger,
		});
	const auth = restart();
	const app = Fastify();
	onTestFinished(async () => {
		await app.close();
	});
	await app.register(cookie);
	if (withSockets)
		await registerWebsocket(app, createBroadcaster(), createWorkerWebSocketIpcManager(), auth);
	registerAuthRoutes(app, auth);
	async function callback() {
		const start = await app.inject("/auth/login");
		const redirect = new URL(start.headers.location ?? "");
		expect(redirect.searchParams.get("scope")).toBe("read:org");
		const state = redirect.searchParams.get("state");
		return app.inject({
			url: `/auth/callback?code=private-code&state=${state}&repository=other&login=other`,
			headers: {
				accept: "text/html",
				cookie: setCookieValues(start.headers["set-cookie"])[0].split(";")[0],
			},
		});
	}
	async function credentials() {
		const response = await callback();
		expect(response.statusCode).toBe(302);
		const session = response.cookies.find((c) => c.name === "orch_test_session")?.value;
		assert(session);
		const owner = await auth.tokenOwnerForSession(session);
		assert(owner);
		const { secret } = auth.apiTokens.create(owner, "automation", null);
		return { session, owner, secret, headers: { cookie: `orch_test_session=${session}` } };
	}
	function webhook(event: string, body: object, secret = hookSecret) {
		const payload = JSON.stringify(body, null, 2);
		return app.inject({
			method: "POST",
			url: "/auth/github/webhook",
			payload,
			headers: {
				"content-type": "application/json",
				"x-github-event": event,
				"x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(payload).digest("hex")}`,
			},
		});
	}
	return {
		auth,
		app,
		restart,
		pause,
		logger,
		fake,
		state,
		config,
		provider,
		collaborators,
		repos,
		callback,
		credentials,
		webhook,
	};
}

it("allows a private active member without consulting the repository", async () => {
	const { state, fake, credentials, auth } = await setup();
	state.membership = "active";
	const { secret, session } = await credentials();
	expect(await auth.resolveSession(session)).toEqual(actor);
	expect((await auth.apiTokens.resolve(secret)).actor).toEqual(actor);
	expect(fake).toHaveBeenCalledTimes(3);
});

it("accepts only a confirmed collaborator on the configured repository using a scoped, signed App token", async () => {
	const { credentials, auth, fake, app, repos } = await setup();
	const { session, secret, headers } = await credentials();
	expect((await app.inject({ url: "/api/auth/me", headers })).json().actor).toEqual(actor);
	expect(repos.githubAdmissions.get(actor.id)).toMatchObject({
		actorId: actor.id,
		userId: 42,
		organization,
		repository: "leitwerk",
		source: "collaborator",
	});
	const issue = fake.mock.calls.find(([url]) =>
		String(url).endsWith("/app/installations/55/access_tokens"),
	)?.[1];
	expect(JSON.parse(String(issue?.body))).toEqual({
		repositories: ["leitwerk"],
		permissions: { metadata: "read", members: "read" },
	});
	const [header, payload, signature] =
		new Headers(issue?.headers).get("authorization")?.slice(7).split(".") ?? [];
	expect(JSON.parse(Buffer.from(header, "base64url").toString())).toMatchObject({ alg: "RS256" });
	const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
	expect(claims.iss).toBe("33");
	expect(claims.exp - claims.iat).toBeLessThanOrEqual(600);
	expect(
		verify(
			"RSA-SHA256",
			Buffer.from(`${header}.${payload}`),
			publicKey,
			Buffer.from(signature, "base64url"),
		),
	).toBe(true);
	const collab = fake.mock.calls.find(
		([url]) => url === "https://api.github.com/repos/leitwerk-dev/leitwerk/collaborators/alice",
	)?.[1];
	expect(new Headers(collab?.headers).get("authorization")).toBe("Bearer installation-token");
	auth.logout(session);
	expect(await auth.resolveSession(session)).toBeNull();
	expect((await auth.apiTokens.resolve(secret)).actor).toEqual(actor);
});

it("denies a first login if the collaborator handle changed owners after OAuth", async () => {
	const { callback, pause, state, repos } = await setup();
	const { started, resume } = pause("/repos/leitwerk-dev/leitwerk/collaborators/alice");
	const login = callback();
	await started.promise;
	state.userId = 43;
	resume.resolve();
	expect((await login).statusCode).toBe(403);
	expect(repos.githubAdmissions.get(actor.id)).toBeUndefined();
});

it("denies an old callback without revoking a newer login after access returns", async () => {
	const { callback, pause, state, credentials, auth } = await setup();
	state.collaboration = 404;
	const { started, resume } = pause("/repos/leitwerk-dev/leitwerk/collaborators/alice");
	const older = callback();
	await started.promise;
	state.collaboration = 204;
	const { session, secret } = await credentials();
	resume.resolve();
	expect((await older).statusCode).toBe(403);
	expect(await auth.resolveSession(session)).toEqual(actor);
	expect((await auth.apiTokens.resolve(secret)).actor).toEqual(actor);
});

it("keeps a delayed login from restoring access after a completed removal check", async () => {
	const { state, credentials, auth, pause, callback } = await setup();
	await credentials();
	const { started, resume } = pause("/repos/leitwerk-dev/leitwerk/collaborators/alice");
	const login = callback();
	await started.promise;
	state.collaboration = 404;
	await auth.githubAccess?.sweep();
	resume.resolve();
	expect((await login).statusCode).toBe(403);
});

it("requires fresh evidence for every handle when one account loses access", async () => {
	const { state, credentials, auth, pause } = await setup();
	state.membership = "active";
	const alice = await credentials();
	state.login = "Bob";
	const bob = await credentials();
	state.membership = 404;
	state.collaboration = 404;
	const { started, resume } = pause("/app/installations/55/access_tokens");
	const removal = auth.githubAccess?.removed(member.id);
	await started.promise;
	const requests = [alice, bob].map(({ session }) => auth.resolveSession(session));
	resume.resolve();
	expect(await Promise.all(requests)).toEqual([null, null]);
	await removal;
});

it.each([
	404,
	"pending",
] as const)("shows a denial for a non-collaborator with membership %s", async (membership) => {
	const { callback, state } = await setup();
	state.membership = membership;
	state.collaboration = 404;
	const result = await callback();
	expect(result.statusCode).toBe(403);
	expect(result.body).toContain("<h1>Access denied</h1>");
	expect(result.body).not.toContain("private-code");
	expect(result.cookies.some((c) => c.name === "orch_test_session")).toBe(false);
});

it.each([
	403, 429, 500, 200,
])("does not fall back after an ambiguous membership response (%i)", async (status) => {
	const { callback, state, fake } = await setup();
	state.membership = status;
	const result = await callback();
	expect(result.statusCode).toBe(503);
	expect(result.body).toContain("Sign-in is unavailable");
	expect(fake).toHaveBeenCalledTimes(3);
});

it.each([
	200, 400,
])("prompts a new sign-in for an expired GitHub verification code (HTTP %i)", async (status) => {
	const { callback, fake } = await setup();
	fake.mockResolvedValueOnce(
		json({ error: "bad_verification_code", error_description: "private error" }, status),
	);
	const response = await callback();
	expect(response.statusCode).toBe(403);
	expect(response.body).toContain("Start a new sign-in");
	expect(response.body).not.toContain("private error");
	expect(fake).toHaveBeenCalledTimes(1);
});

it.each([
	["incorrect_client_credentials", 200],
	["bad_verification_code", 503],
] as const)("keeps %s on HTTP %i distinct from an expired user code", async (error, status) => {
	const { callback, fake } = await setup();
	fake.mockResolvedValueOnce(json({ error }, status));
	const response = await callback();
	expect(response.statusCode).toBe(503);
	expect(response.body).toContain("Sign-in is unavailable");
});

it("fails closed for the wrong installation and treats a 200 collaborator response as inconclusive", async () => {
	const { state, callback, fake } = await setup();
	state.scopedRepository = { full_name: "other/leitwerk" };
	expect((await callback()).statusCode).toBe(503);
	expect(fake).toHaveBeenCalledTimes(4);
	state.scopedRepository = repository;
	state.collaboration = 200;
	expect((await callback()).statusCode).toBe(503);
});

it("rechecks once across concurrent requests, denies outages without deleting credentials, and revokes on removal", async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	onTestFinished(() => vi.useRealTimers());
	const { app, auth, credentials, fake, state, restart, logger } = await setup();
	const { headers, secret, session, owner } = await credentials();
	const bearer = { authorization: `Bearer ${secret}` };
	fake.mockClear();
	vi.setSystemTime(Date.now() + 300_001);
	state.membership = 503;
	const blocked = await Promise.all([auth.resolveSession(session), auth.apiTokens.resolve(secret)]);
	expect(blocked[0]).toBeNull();
	expect(blocked[1].actor).toBeNull();
	expect(fake).toHaveBeenCalledTimes(1);
	expect(auth.apiTokens.list(owner)[0].revokedAt).toBeNull();
	expect((await app.inject({ url: "/api/auth/tokens", headers })).statusCode).toBe(401);
	state.membership = 404;
	expect((await app.inject({ url: "/api/auth/me", headers: bearer })).statusCode).toBe(200);
	vi.setSystemTime(Date.now() + 300_001);
	state.collaboration = 404;
	await auth.githubAccess?.sweep();
	const revoked = auth.apiTokens.list(owner)[0];
	expect(revoked.revokedAt).not.toBeNull();
	expect(logger.info.mock.calls).toMatchObject([
		[
			{
				event: "api_token_audit",
				operation: "token_revocation",
				source: "github_admission",
				ownerId: actor.id,
				tokenId: revoked.id,
			},
			expect.any(String),
		],
	]);
	expect(JSON.stringify(logger.info.mock.calls)).not.toContain(secret);
	state.membership = "active";
	const restarted = restart();
	expect(await restarted.resolveSession(session)).toBeNull();
	expect((await restarted.apiTokens.resolve(secret)).actor).toBeNull();
});

it("blocks access without revoking credentials if the installation loses sight of the repository", async () => {
	const { auth, credentials, state, callback } = await setup();
	const { session, secret, owner } = await credentials();
	state.collaboration = 404;
	state.scopedRepository = { full_name: "other/leitwerk" };
	await auth.githubAccess?.sweep();
	expect(await auth.resolveSession(session)).toBeNull();
	expect((await auth.apiTokens.resolve(secret)).actor).toBeNull();
	expect((await callback()).statusCode).toBe(503);
	expect(auth.apiTokens.list(owner)[0].revokedAt).toBeNull();
	state.scopedRepository = repository;
	state.collaboration = 204;
	expect(await auth.resolveSession(session)).toEqual(actor);
	expect((await auth.apiTokens.resolve(secret)).actor).toEqual(actor);
});

it("rejects a token revoked while GitHub is verifying access", async () => {
	const { auth, credentials, pause, restart } = await setup();
	const { secret, owner } = await credentials();
	const { started, resume } = pause("/orgs/leitwerk-dev/memberships/alice");
	const checking = restart().apiTokens.resolve(secret);
	await started.promise;
	auth.apiTokens.revokeAll(owner);
	resume.resolve();
	expect((await checking).actor).toBeNull();
	expect(auth.apiTokens.list(owner)[0].lastUsedAt).toBeNull();
});

it("requires a signed removal from the configured installation and rechecks both relationships", async () => {
	const { webhook, auth, credentials, state, fake } = await setup();
	const { session, secret } = await credentials();
	const event = { action: "removed", member, installation, repository };
	fake.mockClear();
	expect((await webhook("member", event, "wrong-key")).statusCode).toBe(401);
	await webhook("member", { ...event, repository: { full_name: "leitwerk-dev/other" } });
	await webhook("member", { ...event, installation: { id: 123 } });
	expect(fake).not.toHaveBeenCalled();
	state.membership = "active";
	state.collaboration = 404;
	expect((await webhook("member", event)).statusCode).toBe(204);
	expect(fake).toHaveBeenCalledTimes(1);
	expect(await auth.resolveSession(session)).toEqual(actor);
	state.membership = 404;
	await webhook("organization", {
		action: "member_removed",
		membership: { user: member },
		organization: { login: organization },
		installation,
	});
	expect(await auth.resolveSession(session)).toBeNull();
	expect((await auth.apiTokens.resolve(secret)).actor).toBeNull();
});

it.each([
	{ organizationMember: true, existing: false },
	{ organizationMember: false, existing: false },
	{ organizationMember: true, existing: true },
	{ organizationMember: false, existing: true },
])("never admits a login using evidence from before a signed removal %j", async ({
	organizationMember,
	existing,
}) => {
	const { auth, credentials, callback, pause, state, webhook } = await setup();
	state.membership = organizationMember ? "active" : 404;
	const prior = existing ? await credentials() : undefined;
	const endpoint = organizationMember
		? "/user/memberships/orgs/leitwerk-dev"
		: "/repos/leitwerk-dev/leitwerk/collaborators/alice";
	const { started, resume } = pause(endpoint);
	const pending = callback();
	await started.promise;
	state.membership = 404;
	state.collaboration = 404;
	const delivery = organizationMember
		? await webhook("organization", {
				action: "member_removed",
				membership: { user: member },
				organization: { login: organization },
				installation,
			})
		: await webhook("member", { action: "removed", member, installation, repository });
	expect(delivery.statusCode).toBe(204);
	resume.resolve();
	const denied = await pending;
	expect(denied.statusCode).toBe(403);
	expect(denied.cookies.some((c) => c.name === "orch_test_session")).toBe(false);
	if (prior) {
		expect(await auth.resolveSession(prior.session)).toBeNull();
		expect((await auth.apiTokens.resolve(prior.secret)).actor).toBeNull();
	}
	state.membership = "active";
	expect((await callback()).statusCode).toBe(302);
});

it("reports an unavailable verification service when a concurrent refresh fails during login", async () => {
	const { auth, credentials, callback, fake, state } = await setup();
	const { owner } = await credentials();
	const pending = Promise.withResolvers<Response>();
	fake.mockReturnValueOnce(pending.promise);
	const sweep = auth.githubAccess?.sweep();
	state.membership = "active";
	const login = callback();
	await vi.waitFor(() =>
		expect(fake.mock.calls.at(-1)?.[0]).toBe(
			"https://api.github.com/user/memberships/orgs/leitwerk-dev",
		),
	);
	pending.resolve(json({}, 503));
	await sweep;
	const response = await login;
	expect(response.statusCode).toBe(503);
	expect(response.body).toContain("Sign-in is unavailable");
	expect(auth.apiTokens.list(owner)[0].revokedAt).toBeNull();
});

it("discards a positive check that was already running when a signed removal arrived", async () => {
	const { auth, credentials, fake, state } = await setup();
	const { session, secret } = await credentials();
	const first = Promise.withResolvers<Response>();
	fake.mockReturnValueOnce(first.promise);
	const sweep = auth.githubAccess?.sweep();
	const removal = auth.githubAccess?.removed(member.id);
	state.collaboration = 404;
	const checking = auth.apiTokens.resolve(secret);
	first.resolve(json({ state: "active", user: member }));
	await Promise.all([sweep, removal]);
	expect((await checking).actor).toBeNull();
	expect(await auth.resolveSession(session)).toBeNull();
});

it("validates the webhook secret before changing any existing credentials", async () => {
	const { repos, collaborators, restart } = await setup();
	const legacySession = createTestSession(repos, actor);
	writeFileSync(collaborators.webhook_secret_file, "\n");
	expect(() => restart()).toThrow("Missing GitHub webhook secret");
	expect(repos.authSessions.getValid(hashOpaqueToken(legacySession))?.actor).toEqual(actor);
});

it("closes a live browser socket when its owner loses access", async () => {
	const { app, credentials, config, state, webhook } = await setup(true);
	const { headers } = await credentials();
	const address = await app.listen({ host: "127.0.0.1", port: 0 });
	const socket = new WebSocket(`${address.replace("http://", "ws://")}/ws`, {
		headers: { ...headers, origin: config.server.base_url },
	});
	try {
		await once(socket, "message");
		const closed = once(socket, "close");
		state.collaboration = 404;
		await webhook("member", { action: "removed", member, installation, repository });
		await closed;
	} finally {
		socket.terminate();
	}
});

it("pins the numeric identity after restart and rejects a recycled login", async () => {
	const { credentials, restart, state } = await setup();
	const { session, secret } = await credentials();
	state.userId = 43;
	const restarted = restart();
	expect((await restarted.apiTokens.resolve(secret)).actor).toBeNull();
	expect(await restarted.resolveSession(session)).toBeNull();
});

it("revokes repository-only access on rollback, including tokens after re-enabling", async () => {
	const { credentials, provider, restart, collaborators } = await setup();
	const { session, secret } = await credentials();
	delete provider.collaborators;
	expect(await restart().resolveSession(session)).toBeNull();
	provider.collaborators = collaborators;
	expect((await restart().apiTokens.resolve(secret)).actor).toBeNull();
});

it.each([
	0, 1000,
])("keeps a legacy session and its tokens separate from a new sign-in %i ms later", async (delay) => {
	vi.useFakeTimers({ toFake: ["Date"] });
	onTestFinished(() => vi.useRealTimers());
	const { repos, provider, restart, collaborators, state } = await setup();
	delete provider.collaborators;
	const legacy = restart();
	const session = createTestSession(repos, actor);
	const owner = await legacy.tokenOwnerForSession(session);
	assert(owner);
	const { secret } = legacy.apiTokens.create(owner, "old", null);
	vi.setSystemTime(Date.now() + delay);
	state.membership = "active";
	const flow = await legacy.startLogin();
	const callbackUrl = new URL("https://leitwerk.example.test/auth/callback?code=login");
	callbackUrl.searchParams.set("state", new URL(flow.redirectUrl).searchParams.get("state") ?? "");
	const verified = await legacy.completeLogin({ loginCookieValue: flow.cookieValue, callbackUrl });
	const verifiedOwner = await legacy.tokenOwnerForSession(verified.sessionCookieValue);
	assert(verifiedOwner);
	const current = legacy.apiTokens.create(verifiedOwner, "new", null);
	const legacyOwner = await legacy.tokenOwnerForSession(session);
	assert(legacyOwner);
	const late = legacy.apiTokens.create(legacyOwner, "issued from old session", null);
	expect((await legacy.apiTokens.resolve(late.secret)).actor).toEqual(actor);
	provider.collaborators = collaborators;
	const enabled = restart();
	expect(await enabled.resolveSession(session)).toBeNull();
	expect((await enabled.apiTokens.resolve(secret)).actor).toBeNull();
	expect((await enabled.apiTokens.resolve(late.secret)).actor).toBeNull();
	expect(await enabled.resolveSession(verified.sessionCookieValue)).toEqual(actor);
	expect((await enabled.apiTokens.resolve(current.secret)).actor).toEqual(actor);
});

it("requires one repository name, positive IDs and server-side secret files", async () => {
	const { config, collaborators, provider } = await setup();
	config.pi.default_model_profile = "test";
	config.pi.model_profiles = [{ id: "test", provider: "test", model_id: "test" }];
	const errors = () => validateConfig(config as unknown as Record<string, unknown>);
	expect(errors()).toEqual([]);
	for (const invalid of [
		{ repository: "other/repo" },
		{ repository: ".." },
		{ installation_id: 0 },
		{ app_id: 0.1 },
		{ private_key_file: "" },
		{ webhook_secret_file: "relative" },
	]) {
		provider.collaborators = { ...collaborators, ...invalid };
		expect(errors().join("\n")).toContain("collaborators");
	}
});
