import { existsSync } from "node:fs";
import type { SandboxInput } from "@leitwerk-dev/dev-sandbox";
import { LocalForgejoAdapter } from "@leitwerk-dev/forgejo/testing";
import { LocalGitHubAdapter } from "@leitwerk-dev/github/testing";
import type { AppContext } from "@leitwerk-dev/server";
import { localPath } from "@leitwerk-dev/test-support/local-git";

export function localIntegration<T>(client: T) {
	return {
		profiles: () => ["local"],
		client(profile: string) {
			if (profile !== "local") throw new Error("Unknown local provider profile");
			return client;
		},
	};
}

/** Stable provider identities and Git aliases are independent of the current HTTP listener. */
export function localForges(
	input: SandboxInput,
	{ now, legacyOrigin }: { now?: () => number; legacyOrigin?: string } = {},
) {
	const root = input.paths.directory;
	const options = { root, now, webBaseUrl: () => input.urls.backend };
	const forgejoOrigin = "https://forgejo.sandbox.test";
	const githubOrigin = "https://github.sandbox.test";
	const forgejo = new LocalForgejoAdapter({ ...options, baseUrl: legacyOrigin ?? forgejoOrigin });
	const github = new LocalGitHubAdapter({ ...options, baseUrl: legacyOrigin ?? githubOrigin });
	const retained = forgejo.state.repositories[0]?.repository;
	// Older delivery workspaces pinned Forgejo tickets to this installation.
	if (retained && !legacyOrigin) forgejo.options.baseUrl = new URL(retained.html_url).origin;

	function seedGitHub(name: "garden" | "workshop") {
		const seed = { owner: "examples", name, directoryName: `github--examples--${name}` };
		const { repository } = github.seed(seed);
		// In the old ticket composition only GitLab owned a Settings identity.
		// Leave existing Forgejo UI bindings alone in the delivery composition.
		const garden = forgejo.state.repositories.find(
			(r) => r.repository.full_name === "examples/garden",
		)?.repository;
		if (legacyOrigin && garden && new URL(garden.html_url).origin === legacyOrigin) {
			garden.html_url = `${forgejoOrigin}/__local`;
			forgejo.save();
		}
		const url = `${githubOrigin}/__local`;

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
			const refs = (dir: string) =>
				github.git.run(dir, [
					"for-each-ref",
					"--format=%(refname) %(objectname)",
					"refs/heads",
					"refs/tags",
				]);
			if (refs(target) !== refs(shared))
				throw new Error("Cannot separate GitHub storage because the existing clone has diverged");
			repository.ssh_url = target;
		} else if (repository.html_url === url) return;
		repository.html_url = url;
		github.save();
	}
	function registerReceipts(app: AppContext["app"]) {
		for (const [route, adapter] of [
			["/__local/receipts/:repository/:number", forgejo],
			["/__local/github/receipts/:repository/:number", github],
		] as const) {
			app.get<{ Params: { repository: string; number: string } }>(route, async (request, reply) => {
				const repository = adapter.state.repositories.find(
					(candidate) => candidate.repository.id === Number(request.params.repository),
				);
				const issue = repository?.issues.find(
					(candidate) => candidate.number === Number(request.params.number),
				);
				return issue
					? reply.type("text/plain").send(`${issue.title}\n\n${issue.body}`)
					: reply.code(404).send();
			});
		}
	}
	return { forgejo, github, seedGitHub, registerReceipts };
}
