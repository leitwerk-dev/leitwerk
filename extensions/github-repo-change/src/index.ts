import { gitSshIntegration } from "@leitwerk-dev/git-ssh";
import { type GitHubGitIdentity, githubIntegration } from "@leitwerk-dev/github";
import {
	coreHostCapabilities,
	type LaunchPreparationCheck,
	type LeitwerkExtensionModule,
	type ProcessLaunchConfig,
} from "@leitwerk-dev/process-sdk";
import { createGitHubRepoChangeLauncher, type LauncherDependencies } from "./launcher.js";
import type { GitHubRepoChangeParams } from "./params.js";
import { createGitHubRepoChangeProcess } from "./process.js";
import { parseProfileBindings } from "./profile-bindings.js";
import { createStartupRecovery, parseStartupRecovery } from "./startup-recovery.js";

/** @public */
export const manifest = {
	/** @public */
	id: "github-repo-change",
	/** @public */
	version: "0.1.9",
	/** @public */
	requires: ["github", "coding", "git-ssh"],
} as const;

/** Load exactly one variant per catalog. Only trusted composition code selects Docker. @public */
export function createGitHubRepoChange(options: {
	/** @public */
	docker: boolean;
}) {
	if (typeof options.docker !== "boolean") throw new Error("docker must be a boolean");
	const launcher = createGitHubRepoChangeLauncher();
	const process = createGitHubRepoChangeProcess(launcher, options.docker);
	const extension: LeitwerkExtensionModule = {
		manifest,
		setupCatalog(api) {
			api.registerProcess(process);
		},
		setupServer(api, config) {
			const github = api.require(githubIntegration);
			const gitSsh = api.require(gitSshIntegration);
			if (Array.isArray(github) || Array.isArray(gitSsh))
				throw new Error("Repository delivery integrations must be singular");
			const recovery = parseStartupRecovery(config);
			if (recovery.terminal !== "off" || recovery.retry !== "off") {
				const deps = api.require(coreHostCapabilities.serverSetup);
				if (
					Array.isArray(deps) ||
					!deps.inspectCurrentStartupFailure ||
					!deps.listCurrentStartupFailures
				)
					throw new Error("GitHub startup recovery requires server startup evidence");
				createStartupRecovery(deps, github, recovery, api.logger);
			}
			launcher.configure({
				github,
				gitSsh,
				profileBindings: parseProfileBindings(config),
			});
			api.onStop(() => launcher.configure(null));
		},
	};
	/** @public */
	return {
		/** @public */
		extension,
		/** @public */
		process,
		/** @public */
		launcher,
	};
}

export * from "./launcher.js";
export * from "./params.js";
export * from "./process.js";
export * from "./profile-bindings.js";

const defaultGitHubRepoChange = createGitHubRepoChange({ docker: true });
/** @public */
export const defaultExtension = defaultGitHubRepoChange.extension;
/** @public */
export const githubRepoChangeProcess = defaultGitHubRepoChange.process;
/** @public */
export const defaultGitHubRepoChangeLauncher = defaultGitHubRepoChange.launcher;
/** @public */
export const configureGitHubRepoChangeLauncher: (value: LauncherDependencies | null) => void =
	defaultGitHubRepoChangeLauncher.configure;
/** @public */
export const githubRepositoryPreparationChecks: (
	input: unknown,
	launch: ProcessLaunchConfig<GitHubRepoChangeParams>,
) => readonly LaunchPreparationCheck<GitHubRepoChangeParams>[] =
	defaultGitHubRepoChangeLauncher.preparationChecks;
/** @public */
export const resolveGitHubGitIdentity: (profile: string) => Promise<GitHubGitIdentity> =
	defaultGitHubRepoChangeLauncher.resolveGitIdentity;
/** @public */
export const githubRepoChangeUiLauncher = defaultGitHubRepoChangeLauncher.launcher;
export default defaultExtension;
