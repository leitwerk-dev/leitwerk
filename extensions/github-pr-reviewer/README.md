# GitHub PR reviewer

The optional `@leitwerk-dev/github-pr-reviewer` extension checks opted-in GitHub pull requests. It registers the `github_pr_reviewer_process` process and its `review` watcher. Loading the extension does not enable the watcher.

## Configure

Load `github`, `git-ssh`, and `github-pr-reviewer` in the server and worker extension composition. Configure the watcher and two dedicated profiles:

```yaml
extensions:
  github:
    profiles:
      reviewer:
        reviewer_only: true
        bot_login: acme-reviewer
        token: env:GITHUB_REVIEW_TOKEN
        allowed_organization: acme
  git-ssh:
    credentials:
      reviewer-read:
        read_only: true
        private_key: env:GITHUB_REVIEW_SSH_KEY
        known_hosts: env:GITHUB_KNOWN_HOSTS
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

- **GitHub:** Use a separate user from the PR implementer. Grant the token access only to the intended repositories, with Metadata and Contents read and Pull requests read/write. For `allowed_organization`, grant organization Members read. Without an organization restriction, the author must be an owner or pass GitHub's repository collaborator check; the reviewer account must be allowed to make that check. The token stays on the server. Do not use it for Git checkout. The reviewer requires `reviewer_only: true` both to admit PRs and to publish reviews. That profile cannot launch `github-repo-change`.
- **SSH:** Use a dedicated key authorized for **read only on GitHub**, with pinned host keys. `read_only: true` declares that intent to Leitwerk and prevents use in write preflights; it does not change the remote key's permissions. Grant access to the base repositories, not contributor forks.
- **Scope:** Specify `repositories`, `tags`, or both. Repository matching is case-insensitive. Ready PRs in listed repositories do not need a label. Elsewhere the PR must have at least one watched label. Label discovery uses GitHub Search, subject to its indexing delay, result cap, and rate limits. The watcher processes each result page as it arrives and resumes a throttled search on a later poll. With no `allowed_organization`, results are limited to repositories GitHub lists for the authenticated account, not all public repositories. Drafts, archived repositories, PRs over 250 commits, and Renovate authors are skipped. Additional Renovate login matches are case-insensitive. Set `review_external_contributors: true` only if external contributions are in scope. This exposes their changes to the selected review model.

The Watchers page shows the configured scope and cadence, discovery health, and recent counts of matching pull requests and newly started reviews. A completed Search scan includes matches from pages read before throttling. A later revision of an existing review uses its current process.

## Review lifecycle

The worker fetches the PR head from the base repository and checks out the captured commit detached. Repository checkout credentials are removed before any turn. Contributor instructions, skills, and submodules are not loaded. The model has read-only workspace tools and no GitHub tools. Server-owned publication checks the current PR again and posts one immutable review per completed cycle, pinned to the reviewed commit. Findings without valid anchors go in the review body. The reviewer posts a comment if GitHub forbids the requested verdict or if the review is incomplete and has no blocking findings.

The process waits without a worker between revisions. Added or amended work triggers another cycle. Rebases and base merges update the comparison baseline without another review when GitHub's file trees establish that the PR changes are identical. If the file trees are incomplete or unavailable, the reviewer treats the revision as new work. If a force-push removes the captured commit from the PR before publication, the reviewer skips that result rather than posting it against a commit GitHub no longer accepts. If publication fails after GitHub accepts the review, the reviewer recovers its open findings before starting a newer cycle. Transient failures are retried with backoff while eligible, up to five retries for a failing turn in a review cycle. A merge completes the process; closing without merging or removing all watched labels from a label-admitted PR aborts it. Reopening or re-labeling after termination starts a fresh process. Repository renames and in-scope transfers preserve existing reviews and process identity. Polling observes current state, so transitions reversed between polls may not be seen.

The reviewer replies on its original threads to say whether prior blocking findings are still open or fixed. It resolves its own threads after confirming the fix, if GitHub allows the reviewer account to resolve them. It does not resolve other reviewers’ threads or threads for findings that are still open. Existing reviews and comments are never overwritten or dismissed. If pushes should invalidate approvals, enable **Dismiss stale pull request approvals when new commits are pushed** in GitHub branch protection or the applicable ruleset.

When the reviewer is an organization member, `github-repo-change` can consume its findings as actionable feedback. The reviewer uses a different receipt marker from implementer writes. Use distinct credentials for both extensions; GitHub does not permit approving your own PR.
