# Git SSH

Provides pinned, non-interactive Git-over-SSH credential profiles to repository processes. Configure profiles under `extensions.git-ssh.credentials`. Private keys and `known_hosts` are delivered only in authenticated `worker.start` IPC; ambient SSH configuration and agents are not used.

Dependent server extensions can use `gitSshIntegration.preflight()` before launch. The preflight verifies the repository's base ref with `git ls-remote`. When write access is required, it fetches that ref and performs a dry-run push to a unique probe branch. The check uses only the selected profile, does not create the probe branch, and never returns credential material.

Set `read_only: true` for a profile whose key has read-only access on the Git
server. Write preflight rejects this profile before using the key. This setting
does not change the key's remote permissions.

## API support

The following exported declarations are `@public`:

- `@leitwerk-dev/git-ssh`: `GitSshIntegration`, `default`, `gitSshIntegration`.

See the [SDK compatibility policy](../../docs/extensions/process-sdk.md#api-compatibility) for member classifications and support guarantees.
