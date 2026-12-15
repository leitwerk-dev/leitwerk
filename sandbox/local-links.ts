import type { SandboxInput } from "@leitwerk-dev/dev-sandbox";
import type {
	ProcessDetailUiSnapshotResponseBody,
	ProcessDiagnosticsData,
	ProcessesListResponseBody,
} from "@leitwerk-dev/protocol/http-contracts";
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
	app.addHook("preSerialization", async (request, reply, payload) => {
		// Command replays must return the original receipt, including its recorded URL.
		if (request.method !== "GET" || reply.statusCode !== 200) return payload;
		const route = request.routeOptions.url;
		const backend = input.urls.backend;
		if (route === "/__local/state") return links(payload, backend);
		const external = <T extends { externalUrl: string | null }>(item: T) =>
			item.externalUrl ? { ...item, externalUrl: localLink(item.externalUrl, backend) } : item;
		if (route === "/api/processes") {
			const list = payload as ProcessesListResponseBody;
			return {
				...list,
				processes: list.processes.map((item) => ({
					...item,
					process: external(item.process),
					projects: item.projects.map(external),
				})),
			};
		}
		const detail = "/api/processes/:instanceId";
		if (route !== detail && route !== `${detail}/diagnostics` && route !== `${detail}/ui-snapshot`)
			return payload;
		const data = payload as ProcessDiagnosticsData | ProcessDetailUiSnapshotResponseBody;
		const launch = data.launchConfiguration;
		return {
			...data,
			process: external(data.process),
			...("projects" in data && { projects: data.projects.map(external) }),
			launchConfiguration: { ...launch, projects: launch.projects.map(external) },
		};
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
