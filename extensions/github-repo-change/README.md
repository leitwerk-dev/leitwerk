# GitHub repository change

`@leitwerk-dev/github-repo-change` plans, implements, reviews, and publishes a
repository change as a GitHub pull request. Load `github`, `git-ssh`, `coding`,
and this extension on the server and worker. The extension is opt-in.

The UI launcher selects a server-owned GitHub profile, a visible repository, and
a requested change. Launch checks repository visibility and SSH read/write access,
pins the bot Git identity, and uses the default branch as the base. Replaying a UI
launch generates a new work branch. The [shared workflow](../coding/README.md#streamlined-coordinated-changes)
requires plan approval, then simplifies and publishes automatically. UI launches
can skip plan approval or simplification; relaunch preserves both choices.
Issue launches read `leitwerk-skip-simplification` after implementation and retain
completed routing decisions on recovery.

## Configuration

Configure API access in [github](../github/README.md) and checkout credentials in
[git-ssh](../git-ssh/README.md). The SSH credential defaults to the GitHub profile
name. Override it for future launches:

```yaml
extensions:
  github-repo-change:
    profile_bindings:
      team:
        ssh_credential_ref: repository-writer
process_configs:
  github_repo_change_process:
    watchers:
      use_leitwerk:
        enabled: true
        profile: team
        poll_interval: 30s
        repositories:
          include: [team/service]
        labels:
          trigger: use-leitwerk
          # plan: use-leitwerk-plan
          done: leitwerk-done
```

The issue watcher uses the integration's trigger-actor authorization and rechecks
it before launch. Issue launches use `leitwerk/issue-N`. Profile mappings cannot
be overridden through launcher input; existing instances retain resolved wiring.

## Review a plan on GitHub

Set the optional watcher field `labels.plan` to enable plan pull requests. Apply
the planning label to an eligible issue. If both labels are present at discovery,
the watcher selects the planning route and validates the planning label's actor.
An issue with only the regular trigger follows the plan approval flow in Leitwerk.

Plan commits use the pinned Git identity for the author, committer, and DCO sign-off.
Leitwerk opens a plan PR from `leitwerk/plan-N` with
`docs/plans/pending/N.md`. Open the PR from **Related resources** on the
**Publish plan pull request** step in the Chronicle. Leitwerk batches eligible
review and conversation comments for two minutes, then revises the plan on that PR.
Editing previously processed feedback starts a new revision after the same quiet period.
If a concurrent branch update leaves a plan revision outside the branch history,
Leitwerk reloads the plan from the new branch head and applies the feedback again.
A reviewer commit on top of the published revision confirms publication.
Leitwerk acknowledges inline feedback in its original thread. If an acknowledgment
fails, the Chronicle shows a warning and the process returns to waiting for review.
The source issue author can
submit feedback even if their GitHub login is configured as the integration
account. Marked automation replies are excluded. A merge approves the Markdown at
the recorded merge commit. Closing the plan PR without merging stops the run.

After merge, Leitwerk starts `leitwerk/issue-N` at the merge revision and pushes
a commit moving the plan to `docs/plans/approved/N.md`. After confirming the
push, Leitwerk adds the regular trigger and removes the planning label individually, then
continues the same process using the merged plan. The code PR delivers the move
to the target branch along with the implementation. The source issue closes
when the code PR merges.

## Delivery and recovery

Unchanged work completes without a PR; source issues stay open, lose the trigger,
and receive a comment. Otherwise the shared lifecycle commits and pushes the work branch, then
creates or reconciles one PR. It settles human feedback for two minutes, acknowledges
it, and starts a fresh repair turn. Replies and other provider writes reconcile
across retries. GitHub checks trigger repair only for the tracked request revision;
diagnostics include failed check annotations and bounded Actions job logs. Consumed
failure evidence is retained so rearming cannot repeatedly repair the same failure.
After three automatic CI cycles, the operator chooses retry, resume waiting, or
abort. Missing or successful checks do not complete the process.

Confirmed conflicts and GitHub's clean-but-behind condition use the shared rebase
implementation and the original-head push lease. Merge completes delivery; closing
an unmerged PR aborts it. An issue-origin merge removes the trigger, adds the done
label, comments, and closes the issue. Unmerged closure removes the trigger and
comments without closing the issue. Source cancellation aborts waiting delivery;
terminal PR reconciliation takes precedence. UI-origin processes never need a
source issue.

The source issue author can also review the code PR from the integration account.
Leitwerk excludes its marked replies from feedback.

## Composition

The default extension requires Docker. Trusted local compositions can use
`createGitHubRepoChange({ docker: false })`; load exactly one variant. Both retain
`github_repo_change_process`. Custom GitHub integrations must supply `profiles()`
to expose profiles to the launcher. The factory owns its launcher configuration
and clears it when the server stops. Automatic merging, existing-PR adoption,
fork publication, and release delivery are not provided.
