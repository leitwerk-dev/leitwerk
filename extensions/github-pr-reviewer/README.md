# GitHub PR reviewer

The optional `@leitwerk-dev/github-pr-reviewer` extension checks opted-in GitHub pull requests. It registers the `github_pr_reviewer_process` process and its `review` watcher. Loading the extension does not enable the watcher.

## Configure

Load `github`, `git-ssh`, and `github-pr-reviewer` in the server and worker extension composition. Configure the watcher and two dedicated profiles in the server configuration.

Replace the example token, private key, and host key with the actual values before startup. These fields do not expand `env:` references. If you use a secret manager, have it render the configuration on the server. Keep the file private to the server account with mode `0600` and out of version control.

```yaml
extensions:
  github:
    profiles:
      reviewer:
        reviewer_only: true
        bot_login: acme-reviewer
        token: YOUR_GITHUB_REVIEW_TOKEN
        allowed_organization: acme
  git-ssh:
    credentials:
      reviewer-read:
        read_only: true
        private_key: |
          -----BEGIN OPENSSH PRIVATE KEY-----
          YOUR_OPENSSH_PRIVATE_KEY_BODY
          -----END OPENSSH PRIVATE KEY-----
        known_hosts: |
          github.com ssh-ed25519 VERIFIED_GITHUB_HOST_KEY
process_configs:
  github_pr_reviewer_process:
    watchers:
      review:
        enabled: true
        profile: reviewer
        ssh_credential_ref: reviewer-read
        repositories: [acme/service]
        tags: [review-requested]
        review_external_contributors: false
        renovate_logins: [acme-renovate]
        poll_interval: 60s
```

### GitHub permissions

Use a separate user from the PR implementer. Grant the token access only to the intended repositories, with Metadata and Contents read and Pull requests read/write. For `allowed_organization`, grant organization Members read. Without an organization restriction, the author must be an owner or pass GitHub's repository collaborator check. The reviewer account needs permission to make that check. The token stays on the server. The reviewer requires `reviewer_only: true` both to admit PRs and to publish reviews. That profile cannot launch `github-repo-change`.

For Git checkout, use a dedicated OpenSSH key without a passphrase. Grant it **read-only access on GitHub** to the base repositories. Pin the [verified GitHub host key](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/githubs-ssh-key-fingerprints) in `known_hosts`. Setting `read_only: true` prevents Leitwerk from using the key for write preflights. GitHub controls the key's actual permissions.

### Review scope

Specify `repositories`, `tags`, or both. Repository matching is case-insensitive. Ready PRs in listed repositories do not need a label. Elsewhere the PR must have at least one watched label. Label discovery uses GitHub Search, subject to its indexing delay, result cap, and rate limits. The watcher processes matches as each page arrives. If GitHub throttles a search or returns incomplete results, the watcher reports a discovery error and retries that page after a delay. With no `allowed_organization`, results are limited to repositories GitHub lists for the authenticated account.

Drafts, archived repositories, PRs over 250 commits, and Renovate authors are skipped. Additional Renovate login matches are case-insensitive. Set `review_external_contributors: true` only if external contributions are in scope. This exposes their changes to the selected review model.

The Watchers page shows the configured scope and cadence, discovery health, and recent counts of matching pull requests and newly started reviews. A completed Search scan includes matches from pages read before throttling. A later revision of an existing review uses its current process.

## Review lifecycle

The worker fetches the PR head from the base repository and checks out the captured commit detached. Repository checkout credentials are removed before any turn. Contributor instructions, skills, and submodules are not loaded. The model has read-only workspace tools and no GitHub tools. The server checks eligibility and the revision before each publication write. Each completed cycle posts one immutable review pinned to the reviewed commit. Findings without valid anchors go in the review body. The reviewer posts a comment if GitHub forbids the requested verdict or if the review is incomplete and has no blocking findings.

### Changes during review

The process waits without a worker between revisions. Added or amended work triggers another cycle. Changing the base branch can change the diff even when the head commit stays the same. The watcher checks both commits and compares the changes if the merge base moves. Rebases and base merges can update the comparison baseline without another review when GitHub's file trees establish that the PR changes are identical. Incomplete or unavailable trees count as new work.

If a force-push removes the captured commit before publication, the reviewer skips that result. If GitHub accepted a review before publication failed, the reviewer recovers its open findings before starting a newer cycle. The server handles startup failures before a worker accepts a turn. After acceptance, the watcher retries transient failures with backoff while the PR remains eligible, up to five retries per failing turn in a cycle.

### Follow-up and completion

The reviewer replies on its original threads to say whether prior blocking findings are still open or fixed. It resolves its own threads after confirming the fix, if GitHub allows it. On retry, the reviewer leaves a reopened thread open. If the original comment or a recorded reply was deleted, the follow-up goes in the review body. Existing reviews and comments are never overwritten or dismissed. To invalidate approvals after pushes, enable **Dismiss stale pull request approvals when new commits are pushed** in GitHub branch protection or the applicable ruleset.

Merging completes the process. Closing without merging or removing all watched labels from a label-admitted PR aborts it. Repository renames and in-scope transfers preserve existing reviews and process identity. Polling observes current state, so transitions reversed between polls may go unseen.

To start a fresh process after termination, reopen the PR or, for label admission, reapply a watched label and leave it in place. To respect manual aborts, the watcher requires a GitHub event timestamp later than the recorded end of the process. GitHub reports events to the second. If you acted before the process ended or within the same second, repeat the action after the process has ended.

When the reviewer is an organization member, `github-repo-change` can consume its findings as actionable feedback. The reviewer uses a different receipt marker from implementer writes. Use distinct credentials for both extensions. GitHub does not permit approving your own PR.
