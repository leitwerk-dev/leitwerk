import path from "node:path";
import { fileURLToPath } from "node:url";
import type { SandboxCompositionFactory } from "@leitwerk-dev/dev-sandbox";
import { buildExtensionCatalogFromModules } from "@leitwerk-dev/extension-runtime/testing";
import { setupForgejoIntegration } from "@leitwerk-dev/forgejo";
import { setupGitHubIntegration } from "@leitwerk-dev/github";
import { LocalGitLabAdapter, setupGitLabIntegration } from "@leitwerk-dev/gitlab/testing";
import jiraExtension, { setupJiraIntegration } from "@leitwerk-dev/jira";
import { LocalJiraAdapter } from "@leitwerk-dev/jira/testing";
import { createNotebookComposition } from "./composition.js";
import { localForges, localIntegration } from "./local-forges.js";

const composition: SandboxCompositionFactory = (input) => {
	const notebook = createNotebookComposition(undefined, undefined, { localTickets: false })(input);
	const gitlab = new LocalGitLabAdapter(
		input.paths.directory,
		"https://gitlab.sandbox.test",
		() => input.urls.backend,
	);
	// All four ticket tools pinned the original listener in approved destinations.
	// GitLab's Garden project retains that installation across listener changes.
	const legacyOrigin =
		gitlab.state.projects[0]?.path_with_namespace === "examples/garden" &&
		gitlab.baseUrl.startsWith("http://127.0.0.1:")
			? gitlab.baseUrl
			: undefined;
	const { forgejo, forgejoOrigin, github, seedGitHub, registerReceipts } = localForges(input, {
		legacyOrigin,
	});
	const jira = new LocalJiraAdapter(
		input.paths.directory,
		legacyOrigin ?? "https://jira.sandbox.test",
	);
	const ticketCreation = { enabled: true, defaultLabels: ["created-by-leitwerk"] };
	return {
		...notebook,
		development: {
			...notebook.development,
			extensions: [
				...notebook.development.extensions,
				...["forgejo", "github", "gitlab", "jira"].map((name) =>
					fileURLToPath(new URL("../", import.meta.resolve(`@leitwerk-dev/${name}`))),
				),
			],
		},
		async initialize() {
			await notebook.initialize?.();
			forgejo.seed({ owner: "examples", name: "garden" });
			seedGitHub("garden");
			if (!gitlab.state.projects.length)
				gitlab.addProject(
					"examples/garden",
					path.join(input.paths.directory, "repositories/notebook.git"),
				);
			jira.seed({
				id: "100",
				key: "GARDEN",
				name: "Garden notebook",
				issuetypes: [
					{
						id: "10",
						name: "Task",
						subtask: false,
						fields: {
							summary: { name: "Summary", required: true },
							description: { name: "Description", required: false },
							labels: { name: "Labels", required: false },
						},
					},
				],
			});
		},
		async createCatalog() {
			const catalog = await notebook.createCatalog();
			return buildExtensionCatalogFromModules([
				...catalog.modules.map((entry) => entry.module),
				{
					manifest: { id: "forgejo", version: "1" },
					setupServer: (api) =>
						void setupForgejoIntegration(
							api,
							{
								...localIntegration(forgejo.client()),
								// Only GitLab previously owned the listener's Settings identity.
								settingsOrigin: () => forgejoOrigin,
							},
							ticketCreation,
						),
				},
				{
					manifest: { id: "github", version: "1" },
					setupServer: (api) =>
						void setupGitHubIntegration(api, localIntegration(github.client()), { ticketCreation }),
				},
				{
					manifest: { id: "gitlab", version: "1" },
					setupServer: (api) =>
						void setupGitLabIntegration(api, localIntegration(gitlab.client()), { ticketCreation }),
				},
				{
					...jiraExtension,
					setupServer: (api) =>
						void setupJiraIntegration(
							api,
							localIntegration({
								...jira.client(),
								get webBaseUrl() {
									return input.urls.backend;
								},
							}),
							{ ticketCreation },
						),
				},
			]);
		},
		controlState: () => ({
			...notebook.controlState?.(),
			tickets: [
				...(
					[
						["Forgejo", forgejo],
						["GitHub", github],
					] as const
				).flatMap(([provider, adapter]) =>
					adapter.state.repositories.flatMap((r) =>
						r.issues.map((issue) => ({
							title: issue.title,
							url: issue.html_url,
							destinationId: `${provider} · ${r.repository.full_name} #${issue.number}`,
						})),
					),
				),
				...(gitlab.state.issues ?? []).map((issue) => ({
					title: issue.title,
					url: issue.web_url,
					destinationId: `GitLab · examples/garden #${issue.iid}`,
				})),
				...jira.state.issues.map((issue) => ({
					title: issue.fields.summary,
					url: `${input.urls.backend}/browse/${encodeURIComponent(issue.key)}`,
					destinationId: `Jira · ${issue.key}`,
				})),
			],
			providers: {
				forgejo: forgejo.state,
				github: github.state,
				gitlab: gitlab.state,
				jira: jira.state,
			},
		}),
		async registerControls(context) {
			await notebook.registerControls?.(context);
			registerReceipts(context.app);
			context.app.get<{ Params: { key: string } }>("/browse/:key", async (request, reply) => {
				const issue = jira.state.issues.find((issue) => issue.key === request.params.key);
				return issue
					? reply
							.type("text/plain")
							.send(`${issue.key}: ${issue.fields.summary}\n\n${issue.fields.description}`)
					: reply.code(404).send();
			});
			context.app.get<{ Params: { iid: string } }>(
				"/examples/garden/-/issues/:iid",
				async (request, reply) => {
					const issue = gitlab.state.issues?.find(
						(issue) => issue.iid === Number(request.params.iid),
					);
					return issue
						? reply.type("text/plain").send(`${issue.title}\n\n${issue.description}`)
						: reply.code(404).send();
				},
			);
		},
	};
};

export default composition;
