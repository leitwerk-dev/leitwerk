import type { SandboxInput } from "@leitwerk-dev/dev-sandbox";
import type { AppContext } from "@leitwerk-dev/server";

/** Retain recorded provider evidence. Only readdress browser links served by these compositions. */
export function localLink(url: string, backend: string) {
	if (url.startsWith("https://jira.sandbox.test/context/browse/"))
		return `${backend}/jira${url.slice("https://jira.sandbox.test/context".length)}`;
	return url.replace(
		/^http:\/\/127\.0\.0\.1:\d+(?=\/(?:__local\b|(?:jira\/)?browse\/|processes\/|atlas\/[^/]+\/-\/merge_requests\/|examples\/garden\/-\/issues\/))/,
		backend,
	);
}

/** Project retained links onto the listener serving this request, without rewriting stored IDs or text. */
export function registerLocalLinks(app: AppContext["app"], input: SandboxInput) {
	app.addHook("preSerialization", async (request, _reply, payload) => {
		// Command replays must return the original receipt, including its recorded URL.
		if (request.method !== "GET") return payload;
		if (request.routeOptions.url === "/__local/state") return links(payload, input.urls.backend);
		if (
			request.url.startsWith("/api/processes/") &&
			payload &&
			typeof payload === "object" &&
			"process" in payload
		) {
			const detail = payload as {
				process: unknown;
				projects?: unknown;
				launchConfiguration?: unknown;
			};
			return {
				...detail,
				process: links(detail.process, input.urls.backend),
				...("projects" in detail && { projects: links(detail.projects, input.urls.backend) }),
				...("launchConfiguration" in detail && {
					launchConfiguration: links(detail.launchConfiguration, input.urls.backend),
				}),
			};
		}
		return payload;
	});
}

function links(value: unknown, backend: string): unknown {
	if (Array.isArray(value)) return value.map((item) => links(item, backend));
	if (!value || typeof value !== "object") return value;
	return Object.fromEntries(
		Object.entries(value).map(([key, item]) => [
			key,
			typeof item === "string" && ["url", "externalUrl", "html_url", "web_url"].includes(key)
				? localLink(item, backend)
				: links(item, backend),
		]),
	);
}
