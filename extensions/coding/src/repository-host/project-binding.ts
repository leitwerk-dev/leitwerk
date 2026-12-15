import {
	type IntegrationToolExecutionContext,
	objectArg,
	repositorySettingsIdentity,
	type ServerExtensionAPI,
	scopedSettingsCapability,
} from "@leitwerk-dev/process-sdk";

/** @internal */
export interface RepositorySource {
	id?: number;
	html_url: string;
	ssh_url: string;
	clone_url?: string;
}

/** @internal */
export function repositoryBinding(source?: RepositorySource, origin?: string) {
	if (source?.id === undefined) return;
	return {
		origin: new URL(origin ?? source.html_url).origin,
		repositoryId: source.id,
		aliases: [source.ssh_url, ...(source.clone_url ? [source.clone_url] : [])],
	};
}

/** @internal */
export function registerRepositoryDiscovery<
	Client extends {
		listRepositories(): Promise<readonly (RepositorySource & { full_name: string })[]>;
	},
>(
	api: ServerExtensionAPI,
	integration: {
		profiles?(): readonly string[];
		client(profile: string): Client;
	},
	profileOrigin?: (client: Client) => string,
) {
	const settings = api.get(scopedSettingsCapability);
	if (!settings || Array.isArray(settings)) return;
	settings.registerDiscovery("repository", async () => {
		const subjects = [];
		for (const profile of integration.profiles?.() ?? []) {
			const client = integration.client(profile);
			const origin = profileOrigin?.(client);
			for (const repo of await client.listRepositories()) {
				const binding = repositoryBinding(repo, origin);
				if (!binding) continue;
				subjects.push({
					scopeType: "repository",
					identity: repositorySettingsIdentity(binding.origin, binding.repositoryId),
					label: repo.full_name,
					aliases: binding.aliases,
				});
			}
		}
		return subjects;
	});
}

/** @public */
export interface RepositoryProjectBinding {
	owner: string;
	repo: string;
	profile: string;
}

/** Validate an authorized project's binding, retaining extension-selected legacy metadata. @public */
export function resolveRepositoryProjectBinding(
	ctx: Pick<IntegrationToolExecutionContext, "project" | "process">,
	provider: string,
	legacyMetadataKey?: string,
): RepositoryProjectBinding {
	const object = (value: unknown) => objectArg(value, `Invalid ${provider} project binding`);
	function text(value: unknown, key: string): string {
		if (typeof value !== "string" || !value.trim())
			throw new Error(`${provider} binding ${key} must be a non-empty string`);
		return value.trim();
	}
	if (!ctx.project || ctx.project.instanceId !== ctx.process.id)
		throw new Error("An authorized process project is required");
	const metadata = object(ctx.project.metadata ?? {});
	const useLegacy = legacyMetadataKey !== undefined && metadata[provider] === undefined;
	const binding = object(metadata[useLegacy ? legacyMetadataKey : provider]);
	const profile =
		useLegacy || (legacyMetadataKey === undefined && binding.profile === undefined)
			? object(JSON.parse(ctx.process.paramsJson ?? "{}"))[`${provider}Profile`]
			: binding.profile;
	return {
		owner: text(binding.owner, "owner"),
		repo: text(binding.repo, "repo"),
		profile: text(profile, "profile"),
	};
}
