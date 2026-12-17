# GitLab repository change

`@leitwerk-dev/gitlab-repo-change` plans, implements, simplifies, and publishes a
repository change as a new GitLab merge request. Load `gitlab`, `git-ssh`, `coding`,
and this extension on the server and worker. The extension is opt-in.

The UI launcher selects a GitLab profile, a visible project, and a requested change.
It selects a matching Git SSH profile, checks project visibility and SSH read/write
admission, pins the bot Git identity, and targets the default branch. Replaying a UI
launch generates a new work branch. Plan approval starts implementation and MR
publication automatically. **Review the plan before implementation** and
**Simplify the changes before publication** are selected by default. Relaunch
preserves both choices. Clearing the first option still generates a plan, then
allows implementation and publication without approval.
The launcher preserves both choices on relaunch. Clearing approval still
generates and retains a plan, then allows implementation and publication without
approval. Issue launches can opt into a GitLab-hosted plan review with the
watcher’s optional `labels.plan` label.

[Generated process graph](process.mmd). Dashed edges are external triggers; terminal
outcomes are separate from registered turns. The optional plan-review route adds
its own turns when an issue launch includes the plan label.

## Configuration

Use a server-side [GitLab profile](../gitlab/README.md) for API access and a matching
[Git SSH profile](../git-ssh/README.md) for cloning and pushing. Configure issue
discovery on the process:

```yaml
process_configs:
  gitlab_repo_change_process:
    watchers:
      use_leitwerk:
        enabled: true
        profile: team
        git_ssh_profile: team
        poll_interval: 30s
        projects:
          include: [team/service]
          exclude: []
        groups:
          include: [team/libraries]
          exclude: []
        labels:
          trigger: use-leitwerk
          done: leitwerk-done
          # plan: use-leitwerk-plan
```

Project and group includes form a union; groups include subgroups, exclusions win,
and project IDs remove duplicates. An explicit include or `all_accessible: true`
is required. Trigger and done labels must differ and contain no comma. The watcher
rechecks that the source issue remains open and eligible before creating a process.
Issue launches use `leitwerk/issue-N`; their durable identity includes the GitLab
origin, project ID, and issue IID.

### Review a plan on GitLab

Set `labels.plan` to enable GitLab plan merge requests. Apply that label to an
eligible issue to select the plan-review route; when both plan and trigger labels
are present, the plan label takes precedence. Leitwerk publishes
`docs/plans/pending/N.md` from `leitwerk/plan-N` as a merge request and waits for
discussion feedback or a terminal MR outcome. Settled discussion feedback is
applied to the plan and published on the same branch. Merging the plan MR approves
the Markdown at its recorded merge commit. Leitwerk verifies the merge, imports the
approved plan onto the issue work branch, and continues the same process into
implementation. Closing the plan MR without merging or removing the plan label
stops the process. The final source-issue cleanup removes the plan and trigger
labels and applies the done label after delivery.

Plan MR creation, feedback replies, and merge verification are server-side GitLab
operations. API credentials remain on the server. Restarts reconcile the plan MR
and preserve its feedback cursor and observed revision.

## Delivery and recovery

The first published change commit supplies the MR title, up to 255 characters.
Later commits keep that title unless review explicitly requests a correction. Leitwerk uses
repository guidance and recent target-branch subjects to infer how to write
initial, review, and CI commits. Configured commit-message templates override inference.

The worker opts into [best-effort submodule preparation](../../docs/maintainers/process-workspace.md#repository-management).

The shared coding lifecycle commits and pushes, creates or reconciles one MR, and
waits for feedback, native CI, conflicts, or a terminal outcome. Repository metadata
starts with `{ profile, projectId }`; the server pins the MR `iid` after creation.
A lost creation response or a restart before binding recovers the same request.
Existing MR-bound integration tools still require the pinned IID. Initial
publication uses the [target project's repository template](../gitlab/README.md#merge-request-templates)
when one can be selected.

The process uses [shared GitLab MR maintenance](../gitlab/README.md#shared-mr-maintenance)
for feedback, CI observations, ownership labels, fencing, and recovery. Deliver runs
only for initial publication and changed adjustments; maintenance adds no business
turns. Removing `leitwerk-active` aborts this single-MR process and leaves the MR open.

After three automatic CI repair cycles the operator chooses retry, resume waiting,
or abort. [CI repair preparation](../gitlab/README.md#ci-repair-evidence) retains
complete failed-job traces from the current MR pipeline before prompting.
Ordinary review comments and CI repairs can correct the bound MR title.
Requested commit-message and trailer corrections can rewrite the local work
branch; Deliver publishes only with an exact-head lease against the unchanged
remote baseline.
Confirmed conflicts use the shared rebase implementation and original-head push
lease.

Deliver executes for initial publication and adjustment verification. Preparing
MRs, CI, target-head and label updates refresh durable observations without worker
allocation or turn records. A no-change repair returns through Deliver to check
concurrent source updates and retained local work before acknowledging feedback.
Developer pushes and rebases use the
[shared reconciliation contract](../coding/README.md#source-branch-reconciliation).
The shared delivery workflow retains ten business turns; maintenance adds none.

Published MRs receive `leitwerk-active`, retained while CI is green and later
feedback is awaited. Merge replaces it with `leitwerk-done`. Removing active aborts
this single-MR process and leaves the MR open. Running work and operator waits are
monitored; publication, replies, reactions and late worker outcomes are fenced after
removal. A remove/re-add pair ends the old activation. Restart adopts live bindings
and receipts while preserving cursors, budgets and history. Label-read failures retry
without cancellation. Closure and stopping do not add done.

Merge completes delivery. Unmerged closure aborts it. A source issue loses its
trigger, gains the done label, receives a comment, and closes after merge. Unmerged
closure removes the trigger and comments while leaving the issue open. Source
cancellation aborts waiting delivery, with terminal MR reconciliation taking
precedence. UI-origin processes never require a source issue.

## Composition

The default extension requires Docker. Trusted local compositions can use
`createGitLabRepoChange({ docker: false })`; load exactly one variant. Both retain
`gitlab_repo_change_process`. GitLab API tokens remain server-side. Git SSH
credential delivery is repository-scoped. Automatic merging, existing-MR adoption,
fork publication, and release delivery are not provided.

## Shared workflow

This process uses the [ten-turn workflow](../jira-gitlab-change/README.md#workflow)
from `coding`. Plan decisions offer approval or revisions with human comments.
Implementation, simplification analysis, simplification application, commit-message
generation, and publication then proceed automatically. The simplification analysis
covers staged, unstaged, and untracked changes and hands durable findings to the
separate application turn. Both turns run once before first publication.

For issue launches, `leitwerk-skip-simplification` is read immediately after
implementation. UI launches use the checkbox. A failed source lookup pauses for
retry; recovery reuses completed routing decisions. Later labels do not interrupt
simplification that already started. GitLab source issues do not use the Jira
plan-bypass label. Neither skip label replaces the watcher launch trigger.

When `labels.plan` is configured and present on an issue, the GitLab repo-change
extension uses a dedicated plan MR review before implementation. Without that
label, the shared workflow continues to use Leitwerk's normal plan decision.

Before deployment, finish or abort active instances using the removed plan-review,
implementation-review, implementation-approval, or simplification-approval turns.
Their history must be retained. GitHub and Forgejo use the same workflow and
upgrade boundary; provider-specific publication and CI semantics remain separate.
