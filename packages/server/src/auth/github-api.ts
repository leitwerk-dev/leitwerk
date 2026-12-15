import { LoginError } from "./login-error.js";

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

/** @internal */
export async function githubJson(
	response: Response,
	status = 200,
): Promise<Record<string, unknown>> {
	if (response.status === status) {
		const value: unknown = await response.json().catch(() => null);
		if (typeof value === "object" && value !== null && !Array.isArray(value))
			return value as Record<string, unknown>;
	}
	throw new LoginError("unavailable");
}

/** @internal */
export async function organizationMembership(response: Response) {
	if (response.status === 404) return null;
	const membership = await githubJson(response);
	if (membership.state === "pending") return null;
	if (membership.state !== "active") throw new LoginError("unavailable");
	return membership;
}
