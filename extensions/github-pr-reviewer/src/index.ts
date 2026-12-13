import { gitSshIntegration } from "@leitwerk-dev/git-ssh";
import { githubReviewIntegration } from "@leitwerk-dev/github";
import { coreHostCapabilities, type LeitwerkExtensionModule } from "@leitwerk-dev/process-sdk";
import { process } from "./process.js";
import { registerReviewerTools } from "./server-tools.js";
import { registerReviewerWatcher } from "./watcher.js";

/** @internal */
const extension: LeitwerkExtensionModule = {
	manifest: { id: "github-pr-reviewer", version: "0.1.0", requires: ["github", "git-ssh"] },
	setupCatalog(api) {
		api.registerProcess(process);
	},
	setupServer(api) {
		const github = api.require(githubReviewIntegration);
		const ssh = api.require(gitSshIntegration);
		const core = api.require(coreHostCapabilities.serverSetup);
		if (Array.isArray(github) || Array.isArray(ssh) || Array.isArray(core))
			throw new Error("GitHub review dependencies must be singular");
		registerReviewerTools(api, github);
		registerReviewerWatcher(core, github, ssh);
	},
};

export default extension;
