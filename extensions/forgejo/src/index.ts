import { registerRepositoryDiscovery } from "@leitwerk-dev/coding/repository-host";
import {
	coreHostCapabilities,
	type LeitwerkExtensionModule,
	type ServerExtensionAPI,
} from "@leitwerk-dev/process-sdk";
import { type ForgejoIntegration, forgejoIntegration } from "./capability.js";
import { ForgejoClient, parseForgejoProfiles, parseForgejoTicketCreationConfig } from "./client.js";
import type { forgejoIssueWatcherSource } from "./issue-watcher.js";
import { createForgejoProvider } from "./provider.js";
import { registerForgejoTools } from "./tools.js";

/** @internal */
const manifest = {
	/** @internal */
	id: "forgejo",
	/** @internal */
	version: "0.1.9",
} as const;

/** @public */
const extension: LeitwerkExtensionModule = {
	manifest,
	setupServer(api, config) {
		const profiles = parseForgejoProfiles(config);
		const ticketCreation = parseForgejoTicketCreationConfig(config);
		const integration: ForgejoIntegration = {
			profiles() {
				return [...profiles.keys()].sort();
			},
			client(profile) {
				const value = profiles.get(profile);
				if (!value) throw new Error(`Unknown Forgejo profile '${profile}'`);
				return new ForgejoClient(value);
			},
		};
		setupForgejoIntegration(api, integration, ticketCreation);
	},
};

export default extension;

/** Register shared discovery, tools and polling with an explicit integration. @public */
export function setupForgejoIntegration(
	api: ServerExtensionAPI,
	integration: ForgejoIntegration,
	ticketCreation: import("./client.js").ForgejoTicketCreationConfig = {
		defaultLabels: ["created-by-leitwerk"],
	},
	options: {
		/** @public */
		now?: () => number;
		/** @public */
		issueWatcherSource?: typeof forgejoIssueWatcherSource;
		/** A single installation can expose a separate identity for Settings discovery. @internal */
		settingsOrigin?: string;
	} = {},
) {
	api.provide(forgejoIntegration, integration);
	registerRepositoryDiscovery(
		api,
		integration,
		(client) => options.settingsOrigin ?? client.profile.baseUrl,
	);
	const deps = api.get(coreHostCapabilities.serverSetup);
	if (!deps || Array.isArray(deps)) return;
	registerForgejoTools(api, integration, ticketCreation, deps.projects);
	return createForgejoProvider(deps, integration, options.issueWatcherSource, options);
}

export { resolveForgejoProjectBinding } from "./binding.js";
export type { ForgejoIntegration } from "./capability.js";
export { forgejoIntegration } from "./capability.js";
export {
	ForgejoClient,
	type ForgejoGitIdentity,
	type ForgejoIssue,
	type ForgejoPullRequest,
	type ForgejoRepository,
} from "./client.js";
export {
	FORGEJO_ISSUE_CANCELLED_KIND,
	FORGEJO_PR_CONFLICT_KIND,
	FORGEJO_PR_FEEDBACK_KIND,
	FORGEJO_PR_TERMINAL_KIND,
	forgejoExternal,
} from "./external.js";
export { forgejoIssueWatcherSource } from "./issue-watcher.js";
