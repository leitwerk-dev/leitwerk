import gitSsh, { type GitSshIntegration, gitSshIntegration } from "@leitwerk-dev/git-ssh";
import type { LeitwerkExtensionModule } from "@leitwerk-dev/process-sdk";
import type { LocalGit } from "@leitwerk-dev/test-support/local-git";

export function localIntegration<T>(client: T, profile = "local") {
	return {
		profiles: () => [profile],
		client(name: string) {
			if (name !== profile) throw new Error("Unknown local provider profile");
			return client;
		},
	};
}

/** Each composition admits only its own seeds. LocalGit confines all file transport. */
export function localGitSsh(
	profile: string,
	git: LocalGit,
	isSeed: (locator: string, branch: string) => boolean,
): GitSshIntegration {
	return {
		profiles: () => [profile],
		async preflight({ credentialRef, repoLocator, baseBranch, requireWrite }) {
			if (credentialRef !== profile || !isSeed(repoLocator, baseBranch))
				return { ok: false, access: "read", detail: "Repository is not a configured local seed" };
			let access: "read" | "write" = "read";
			try {
				const ref = `refs/heads/${baseBranch}`;
				const [sha, advertised] = git
					.run(repoLocator, ["ls-remote", "--exit-code", repoLocator, ref])
					.split("\t");
				if (advertised !== ref)
					return { ok: false, access, detail: "Local branch is not advertised" };
				if (requireWrite) {
					access = "write";
					git.run(repoLocator, [
						"push",
						"--dry-run",
						repoLocator,
						`${sha}:refs/heads/leitwerk-preflight`,
					]);
				}
				return { ok: true };
			} catch {
				return { ok: false, access, detail: "Local Git access check failed" };
			}
		},
	};
}

export function localGitExtension(integration: GitSshIntegration): LeitwerkExtensionModule {
	return {
		manifest: gitSsh.manifest,
		setupServer(api) {
			api.provide(gitSshIntegration, integration);
		},
	};
}
