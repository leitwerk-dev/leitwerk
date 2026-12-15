import { existsSync } from "node:fs";
import type { SandboxInput } from "@leitwerk-dev/dev-sandbox";
import { LocalForgejoAdapter } from "@leitwerk-dev/forgejo/testing";
import { LocalGitHubAdapter } from "@leitwerk-dev/github/testing";
import { localPath } from "@leitwerk-dev/test-support/local-git";

/** Stable provider identities and Git aliases are independent of the current HTTP listener. */
export function localForges(input: SandboxInput, now?: () => number) {
	const root = input.paths.directory;
	const options = { root, now, webBaseUrl: () => input.urls.backend };
	const forgejo = new LocalForgejoAdapter({ ...options, baseUrl: "https://forgejo.sandbox.test" });
	const github = new LocalGitHubAdapter({ ...options, baseUrl: "https://github.sandbox.test" });
	// Existing Forgejo UI launches already own this provider identity in Settings.
	const retained = forgejo.state.repositories[0]?.repository;
	if (retained) forgejo.options.baseUrl = new URL(retained.html_url).origin;

	function seedGitHub(name: "garden" | "workshop") {
		const seed = { owner: "examples", name, directoryName: `github--examples--${name}` };
		const { repository } = github.seed(seed);
		const url = `${github.options.baseUrl}/__local`;
		if (repository.html_url === url) return;

		// Earlier ticket workspaces shared one bare Garden repository and one HTTP
		// origin. Keep Forgejo's existing alias and preserve GitHub's history and issues.
		const shared = localPath(root, `repositories/examples--${name}.git`);
		if (
			repository.ssh_url === shared &&
			forgejo.state.repositories.some((r) => r.repository.ssh_url === shared)
		) {
			const target = localPath(root, `repositories/${seed.directoryName}.git`);
			if (!existsSync(target))
				github.git.run(shared, ["clone", "--bare", "--no-hardlinks", "--", shared, target]);
			// A previous run may have stopped between the clone and the metadata write.
			const head = github.git.head(shared, repository.default_branch);
			if (github.git.head(target, repository.default_branch) !== head)
				throw new Error("Cannot separate GitHub storage because the existing clone has diverged");
			repository.ssh_url = target;
		}
		repository.html_url = url;
		github.save();
	}
	return { forgejo, github, seedGitHub };
}
