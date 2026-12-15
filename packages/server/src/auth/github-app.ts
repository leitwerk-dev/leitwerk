import { createHmac, createPrivateKey, sign, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import type { ResolvedGithubProvider } from "./auth-config.js";
import { githubJson, githubRequest, organizationMembership } from "./github-api.js";
import { LoginError } from "./login-error.js";

const api = "https://api.github.com";
type Collaborators = NonNullable<ResolvedGithubProvider["collaborators"]>;

function encode(value: object) {
	return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function readKey(path: string) {
	try {
		const key = createPrivateKey(readFileSync(path));
		if (key.asymmetricKeyType === "rsa") return key;
	} catch {
		// Avoid disclosing any key material in startup errors.
	}
	throw new Error("Cannot load the GitHub App RSA private key");
}

/** @internal */
export function createGithubApp(
	organization: string,
	config: Collaborators,
	fetchImpl: typeof fetch = fetch,
) {
	const key = readKey(config.private_key_file);
	const secret = readFileSync(config.webhook_secret_file, "utf8").trim();
	if (!secret) throw new Error("Missing GitHub webhook secret");
	const repository = `${organization}/${config.repository}`;
	let cached: { token: string; expires: number } | undefined;
	let pending: Promise<string> | undefined;

	function requireRepository({ repositories }: Record<string, unknown>) {
		const name =
			Array.isArray(repositories) && repositories.length === 1 && repositories[0]?.full_name;
		if (typeof name !== "string" || name.toLowerCase() !== repository.toLowerCase())
			throw new LoginError("unavailable");
	}

	async function issueToken() {
		const now = Math.floor(Date.now() / 1000);
		const header = encode({ alg: "RS256", typ: "JWT" });
		const claims = encode({ iat: now - 60, exp: now + 540, iss: String(config.app_id) });
		const body = `${header}.${claims}`;
		const signature = sign("RSA-SHA256", Buffer.from(body), key).toString("base64url");
		const response = await githubRequest(
			fetchImpl,
			`${api}/app/installations/${config.installation_id}/access_tokens`,
			`${body}.${signature}`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					repositories: [config.repository],
					permissions: { metadata: "read", members: "read" },
				}),
			},
		);
		const result = await githubJson(response, 201);
		const expires = typeof result.expires_at === "string" ? Date.parse(result.expires_at) : NaN;
		requireRepository(result);
		if (typeof result.token !== "string" || !result.token || !(expires > Date.now()))
			throw new LoginError("unavailable");
		cached = { token: result.token, expires };
		return result.token;
	}

	async function installationToken() {
		if (cached && cached.expires > Date.now() + 60_000) return cached.token;
		pending ??= issueToken().finally(() => {
			pending = undefined;
		});
		return pending;
	}

	async function get(path: string, credential?: string) {
		const token = credential ?? (await installationToken());
		const response = await githubRequest(fetchImpl, api + path, token);
		if (response.status === 401 && cached?.token === token) cached = undefined;
		return response;
	}

	async function collaborator(login: string) {
		const token = await installationToken();
		const response = await get(
			`/repos/${repository}/collaborators/${encodeURIComponent(login)}`,
			token,
		);
		if (response.status === 204) return true;
		if (response.status !== 404) throw new LoginError("unavailable");
		// GitHub also returns 404 when the installation loses repository access.
		// Check the same credential before treating this as a definitive removal.
		requireRepository(await githubJson(await get("/installation/repositories", token)));
		return false;
	}

	return {
		collaborator,
		validSignature(signature: unknown, body: Buffer) {
			return (
				typeof signature === "string" &&
				/^sha256=[a-f0-9]{64}$/.test(signature) &&
				timingSafeEqual(
					createHmac("sha256", secret).update(body).digest(),
					Buffer.from(signature.slice(7), "hex"),
				)
			);
		},
		async recheck(login: string, userId: number) {
			const name = encodeURIComponent(login);
			const membership = await organizationMembership(
				await get(`/orgs/${organization}/memberships/${name}`),
			);
			if (membership) {
				const user = membership.user;
				if (!user || typeof user !== "object" || !("id" in user) || !Number.isSafeInteger(user.id))
					throw new LoginError("unavailable");
				return user.id === userId ? ("organization" as const) : null;
			}
			if (!(await collaborator(login))) return null;
			// The collaborator response has no identity. A recycled handle must
			// never renew a previous account's credentials.
			const user = await githubJson(await get(`/users/${name}`));
			if (!Number.isSafeInteger(user.id)) throw new LoginError("unavailable");
			return user.id === userId ? ("collaborator" as const) : null;
		},
	};
}
