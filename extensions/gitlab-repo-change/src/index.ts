import { gitSshIntegration } from "@leitwerk-dev/git-ssh";
import { gitlabIntegration } from "@leitwerk-dev/gitlab";
import type { LeitwerkExtensionModule } from "@leitwerk-dev/process-sdk";
import { createGitLabRepoChangeLauncher } from "./launcher.js";
import { createGitLabRepoChangeProcess, registerGitLabRepoChangeMaintenance } from "./process.js";

/** @public */
export const manifest = {
	/** @public */
	id: "gitlab-repo-change",

	/** @public */
	version: "0.1.9",

	/** @public */
	requires: ["gitlab", "coding", "git-ssh"],
} as const;

/** @public */
export function createGitLabRepoChange(options: {
	/** @public */
	docker: boolean;
}) {
	if (typeof options.docker !== "boolean") throw new Error("docker must be a boolean");
	const launcher = createGitLabRepoChangeLauncher();
	const process = createGitLabRepoChangeProcess(launcher, options.docker);
	const extension: LeitwerkExtensionModule = {
		manifest,
		setupCatalog(api) {
			api.registerProcess(process);
		},
		setupServer(api) {
			registerGitLabRepoChangeMaintenance(api, process);
			const integration = api.require(gitlabIntegration);
			if (Array.isArray(integration)) throw new Error("GitLab integration must be singular");
			const ssh = api.require(gitSshIntegration);
			if (Array.isArray(ssh)) throw new Error("Git SSH integration must be singular");
			launcher.configure(integration, ssh);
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

const defaultGitLabRepoChange = createGitLabRepoChange({ docker: true });
/** @public */
export const defaultExtension = defaultGitLabRepoChange.extension;
/** @public */
export const gitlabRepoChangeProcess = defaultGitLabRepoChange.process;
/** @public */
export const defaultGitLabRepoChangeLauncher = defaultGitLabRepoChange.launcher;
export * from "./launcher.js";
export * from "./params.js";
export * from "./process.js";
export default defaultExtension;
