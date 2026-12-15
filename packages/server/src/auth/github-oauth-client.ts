import type { AuthAuthorizationRequest, AuthCallbackRequest } from "./auth-client.js";
import type { ResolvedGithubProvider } from "./auth-config.js";
import { generateOpaqueToken } from "./auth-tokens.js";
import { githubJson, githubRequest, organizationMembership } from "./github-api.js";
import { LoginError } from "./login-error.js";

const GITHUB_AUTHORIZE_URL = "https://github.com/login/oauth/authorize";
const GITHUB_TOKEN_URL = "https://github.com/login/oauth/access_token";
const GITHUB_API_URL = "https://api.github.com";

export interface GithubOauthClient {
	createAuthorizationRequest(provider: ResolvedGithubProvider): Promise<AuthAuthorizationRequest>;
	exchangeCallback(input: AuthCallbackRequest<ResolvedGithubProvider>): Promise<{
		claims: Record<string, unknown> & { login: string; id: number };
		organizationMember: boolean;
	}>;
}

export function createGithubOauthClient(fetchImpl: typeof fetch = fetch): GithubOauthClient {
	return {
		async createAuthorizationRequest(provider) {
			const state = generateOpaqueToken();
			const redirectUrl = new URL(GITHUB_AUTHORIZE_URL);
			redirectUrl.searchParams.set("client_id", provider.client_id);
			redirectUrl.searchParams.set("redirect_uri", provider.redirect_uri);
			redirectUrl.searchParams.set("scope", provider.scopes.join(" "));
			redirectUrl.searchParams.set("state", state);
			return {
				state,
				// The persisted login-flow schema requires a verifier. GitHub OAuth Apps
				// authenticate this confidential client with its secret instead of PKCE.
				pkceVerifier: generateOpaqueToken(),
				redirectUrl: redirectUrl.toString(),
			};
		},

		async exchangeCallback({ provider, callbackUrl }) {
			const code = callbackUrl.searchParams.get("code");
			if (!code) throw new Error("GitHub OAuth callback did not include a code");

			const tokenResponse = await githubRequest(fetchImpl, GITHUB_TOKEN_URL, undefined, {
				method: "POST",
				headers: { "Content-Type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({
					client_id: provider.client_id,
					client_secret: provider.client_secret,
					code,
					redirect_uri: provider.redirect_uri,
				}).toString(),
			});
			const token = await githubJson(tokenResponse);
			if (typeof token.access_token !== "string" || !token.access_token)
				throw new LoginError("unavailable");
			const accessToken = token.access_token;
			const user = await githubJson(
				await githubRequest(fetchImpl, `${GITHUB_API_URL}/user`, accessToken),
			);
			const login = typeof user.login === "string" ? user.login.trim().toLowerCase() : "";
			if (
				!/^[a-z0-9][a-z0-9_-]*$/.test(login) ||
				typeof user.id !== "number" ||
				!Number.isSafeInteger(user.id) ||
				user.id < 1
			)
				throw new LoginError("unavailable");

			const organization = encodeURIComponent(provider.organization);
			const membership = await organizationMembership(
				await githubRequest(
					fetchImpl,
					`${GITHUB_API_URL}/user/memberships/orgs/${organization}`,
					accessToken,
				),
			);
			if (!membership && !provider.collaborators) {
				throw new LoginError("denied", "GitHub organization membership is not active");
			}
			return { claims: { ...user, login, id: user.id }, organizationMember: Boolean(membership) };
		},
	};
}
