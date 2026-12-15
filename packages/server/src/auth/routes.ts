import type { AuthMeResponseBody } from "@leitwerk-dev/protocol/http-contracts";
import type { FastifyInstance } from "fastify";
import { registerApiTokenRoutes } from "./api-token-routes.js";
import type { AuthService } from "./auth-service.js";
import { authenticateRequest, hasAuthorization } from "./fastify-auth.js";
import { registerGithubWebhook } from "./github-webhook.js";
import { LoginError } from "./login-error.js";
import { sendLoginError } from "./login-error-page.js";

function cookieMaxAgeSeconds(expiresAt: string): number {
	return Math.max(0, Math.floor((new Date(expiresAt).getTime() - Date.now()) / 1000));
}

function cookieOptions(input: { secure: boolean; maxAge: number }) {
	return {
		httpOnly: true,
		secure: input.secure,
		sameSite: "lax" as const,
		path: "/",
		maxAge: input.maxAge,
	};
}

export function registerAuthRoutes(app: FastifyInstance, auth: AuthService): void {
	registerApiTokenRoutes(app, auth);
	if (auth.githubAccess) registerGithubWebhook(app, auth.githubAccess);
	app.get("/api/auth/user-information", async (request, reply) => {
		reply.header("Cache-Control", "no-store");
		if (hasAuthorization(request))
			return reply.code(401).send({ error: "Session access required" });
		const information = await auth.userInformation(
			request.cookies?.[auth.config.sessionCookieName],
		);
		if (!information) return reply.code(401).send({ error: "OIDC session required" });
		return reply.send(information);
	});
	app.get("/api/auth/me", async (request, reply) => {
		const actor = await authenticateRequest(auth, request);
		if (!actor) {
			return reply
				.code(401)
				.send({ authEnabled: auth.config.enabled, actor: null } satisfies AuthMeResponseBody);
		}
		return reply.send({
			authEnabled: auth.config.enabled,
			actor,
			userInformationAvailable:
				!request.headers.authorization &&
				auth.config.providers.some(
					(provider) => provider.kind === "oidc" && provider.id === actor.provider,
				),
		} satisfies AuthMeResponseBody);
	});

	app.get("/auth/login", async (request, reply) => {
		if (!auth.config.enabled) {
			return reply.redirect("/");
		}
		try {
			const login = await auth.startLogin();
			reply.setCookie(
				auth.config.loginFlowCookieName,
				login.cookieValue,
				cookieOptions({
					secure: auth.config.secureCookies,
					maxAge: cookieMaxAgeSeconds(login.expiresAt),
				}),
			);
			return reply.redirect(login.redirectUrl);
		} catch {
			app.log.warn("Failed to start login");
			return sendLoginError(request, reply, 503, "Login is temporarily unavailable", "unavailable");
		}
	});

	// The default request log includes the URL with the OAuth code and state.
	app.get("/auth/callback", { logLevel: "warn" }, async (request, reply) => {
		if (!auth.config.enabled) {
			return reply.redirect("/");
		}
		const loginCookieValue = request.cookies?.[auth.config.loginFlowCookieName];
		if (!loginCookieValue) {
			return sendLoginError(request, reply, 400, "Missing login cookie", "expired");
		}
		try {
			const login = await auth.completeLogin({
				loginCookieValue,
				callbackUrl: new URL(request.url, auth.config.providers[0].redirect_uri),
			});
			reply.clearCookie(auth.config.loginFlowCookieName, { path: "/" });
			reply.setCookie(
				auth.config.sessionCookieName,
				login.sessionCookieValue,
				cookieOptions({
					secure: auth.config.secureCookies,
					maxAge: cookieMaxAgeSeconds(login.expiresAt),
				}),
			);
			return reply.redirect("/");
		} catch (error) {
			const reason = error instanceof LoginError ? error.reason : "failed";
			app.log.warn({ reason }, "Failed to complete login");
			reply.clearCookie(auth.config.loginFlowCookieName, { path: "/" });
			return sendLoginError(
				request,
				reply,
				reason === "unavailable" ? 503 : 403,
				"Login failed",
				reason,
			);
		}
	});

	app.post("/auth/logout", async (request, reply) => {
		auth.logout(request.cookies?.[auth.config.sessionCookieName]);
		reply.clearCookie(auth.config.sessionCookieName, { path: "/" });
		return reply.send({ ok: true });
	});
}
