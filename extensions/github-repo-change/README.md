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
Leitwerk replies to feedback with a summary of the revised plan or an explanation
of why it stayed the same. Inline replies appear in their original threads. If a
reply fails, the Chronicle shows a warning and the process returns to waiting for
review.
Comments from the configured `bot_login` and marked automation replies are
excluded from plan feedback, including when the integration account opened the
issue. A merge approves the Markdown at the recorded merge commit. Closing the
plan PR without merging stops the run.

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

## Recovery after a failed repair startup

The server can check a tracked PR after a rebase, review or CI repair failed
before the worker accepted the turn. This check runs independently of issue
discovery. Both controls default to `off`. Start in `report` mode to see decisions
in the server log without scheduling work or changing issues.

```yaml
extensions:
  github-repo-change:
    startup_recovery:
      terminal: report
      retry: report
```

Set `apply_from` to the rollout time as a quoted ISO timestamp with a time zone
before switching either control to `apply`. Keep that timestamp stable across
restarts. Earlier startup episodes remain in report mode. Review those cases
individually. Switch either control back to `report` or `off` to stop its actions.

- `terminal` routes confirmed merges and unmerged closures to Deliver, even if
  the head changed or startup retries ran out. Deliver checks the PR again before
  writing to the issue. If the PR reopened, changed head or changed merge status,
  delivery stops for review. Retrying Deliver reuses the recorded outcome and
  write receipts. Retry only if the PR is closed at the recorded head with the
  same merge status. If the outcome has changed, review the process manually.
  For an issue launch, also reconcile the source issue. A UI launch has no
  source issue. For either launch type, changes on GitHub leave the outcome
  recorded in Leitwerk unchanged.
- `retry` covers open PRs for the first 15 minutes of the startup episode. It
  checks the issue trigger and actor for issue launches. A changed revision,
  resolved conflict, superseded check or changed review batch returns to normal
  delivery checks even during a provider delay. A current repair can retry
  only when the server classifies the failure as temporary and its deadline
  has elapsed. Recovery checks the PR again after reading repair evidence.
  If the model is unavailable, the original failure stays under observation
  and a later poll checks the PR again before retrying. The shared budget
  allows three starts in total, with waits of at least 30 and 60 seconds. The server
  checks the 15-minute window again under the process lock before reserving a
  retry or returning an open PR to delivery checks.

The profile, bound project, PR URL, branches and `Leitwerk process` line must
match. Cancellation, missing authorization or unverifiable data leaves the
process parked for review. The server checks up to ten due starts every 15
seconds. It logs changes in disposition with the process, start, PR, start
count and startup episode age. Each observation has 30 seconds for all its
GitHub reads. Shutdown cancels pending reads. Failed reads back off with
jitter up to 15 minutes.
Historical open PRs and read-only terminal reports use a 15-minute interval.
A warning at exhaustion leaves terminal checks active. An accepted repair,
active work or an operator decision remains untouched.

The source issue author can also review the code PR from the integration account.
Leitwerk excludes its marked replies from feedback.

The same `bot_login` and automation marker exclusions apply to code PR feedback.
After handling a code PR comment, Leitwerk replies with the changes that address it
or explains why it left the code as it was.

## Composition

The default extension requires Docker. Trusted local compositions can use
`createGitHubRepoChange({ docker: false })`; load exactly one variant. Both retain
`github_repo_change_process`. Custom GitHub integrations must supply `profiles()`
to expose profiles to the launcher. The factory owns its launcher configuration
and clears it when the server stops. Automatic merging, existing-PR adoption,
fork publication, and release delivery are not provided.
