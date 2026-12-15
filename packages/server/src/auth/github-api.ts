import { asUnknownRecord } from "@leitwerk-dev/domain";
import { LoginError } from "./login-error.js";

/** @internal */
export function githubUserId(user: unknown) {
	const id = asUnknownRecord(user)?.id;
	if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1)
		throw new LoginError("unavailable");
	return id;
}

/** @internal */
export async function githubRequest(
	fetchImpl: typeof fetch,
	url: string,
	token?: string,
	init?: RequestInit,
): Promise<Response> {
	try {
		return await fetchImpl(url, {
			...init,
			redirect: "error",
			signal: AbortSignal.timeout(5_000),
			headers: {
				Accept: "application/vnd.github+json",
				"X-GitHub-Api-Version": "2022-11-28",
				"User-Agent": "leitwerk-server",
				...(token ? { Authorization: `Bearer ${token}` } : {}),
				...init?.headers,
			},
		});
	} catch {
		throw new LoginError("unavailable");
	}
}

async function readObject(response: Response): Promise<Record<string, unknown>> {
	const value: unknown = await response.json().catch(() => null);
	if (typeof value !== "object" || value === null || Array.isArray(value))
		throw new LoginError("unavailable");
	return value as Record<string, unknown>;
}

/** @internal */
export async function oauthAccessToken(response: Response) {
	const token = await readObject(response);
	if (response.status < 500 && token.error === "bad_verification_code")
		throw new LoginError("expired");
	if (
		response.status !== 200 ||
		token.error !== undefined ||
		typeof token.access_token !== "string" ||
		!token.access_token
	)
		throw new LoginError("unavailable");
	return token.access_token;
}

/** @internal */
export async function githubJson(response: Response, status = 200) {
	if (response.status !== status) throw new LoginError("unavailable");
	return readObject(response);
}

/** @internal */
export async function organizationMembership(response: Response) {
	if (response.status === 404) return null;
	const membership = await githubJson(response);
	if (membership.state === "pending") return null;
	if (membership.state !== "active") throw new LoginError("unavailable");
	return membership;
}
