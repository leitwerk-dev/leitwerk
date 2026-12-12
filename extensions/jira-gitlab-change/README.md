# Jira GitLab change

`@leitwerk-dev/jira-gitlab-change` launches one process for a Jira issue across its
component-mapped GitLab repositories. Load `jira`, `gitlab`, `coding`, and this
extension. Load `git-ssh` only when using SSH mappings. It is opt-in; no deployment
or automatic merge is implied.

```yaml
process_configs:
  jira_gitlab_change_process:
    watchers:
      use_leitwerk:
        enabled: true
        profile: team
        projects: ['10000', '10001']
        poll_interval: 30s
        label: use-leitwerk # use-leitwerk-beta for a separate beta trigger
```

The watcher label defaults to `use-leitwerk`. Admission retains the selected trigger
for eligibility, cancellation, approval bypass and final label removal. Changing the
watcher configuration does not retarget existing runs. The immutable issue identity
still deduplicates launches across labels and restarts.

Optional model labels select an instance default at admission:

```yaml
extensions:
  jira-gitlab-change:
    verification_on_merge: false # opt in to the completion transition
    verification_status: In Verification # or Ready for Verification
    model_labels:
      leitwerk-model-astra: astra-high
      leitwerk-model-sol: sol-medium
      leitwerk-model-luna: luna-medium
```

Values refer to registered, process-allowed model profile IDs. Without a model label,
normal watcher/process defaults apply. One label overrides the watcher default;
explicit per-turn overrides retain precedence. Unknown or multiple `leitwerk-model-*`
labels and unavailable profiles reject admission and remain retryable. The captured
label/profile selection survives restarts and label reapplication. Later Jira edits
do not switch the model of an existing run; use its Leitwerk model settings. Model
labels alone do not trigger a change.

In Settings, refresh sources, select a Jira component, and override **GitLab
repositories**. Values load immediately; repository options load in the editor.
Opening the editor shows saved selections and a search field without loading
options. Enter at least two characters to search GitLab; each query returns up to
100 matches per profile and repeated queries reuse cached results. Saved selections
stay visible while searching. **Refresh sources** explicitly rescans GitLab and
subsequent searches reuse that catalog.
Repository names from discovery and searches are retained by GitLab origin and
project ID. Saved selections show the full repository path after a restart, even
when GitLab is unavailable; only repositories without a known name use their ID.
Refreshing sources updates names without rewriting component mappings.
Select repositories with their GitLab profile and **HTTPS** to use
the profile's access token for clone and push. No SSH key or known-host configuration
is needed. The token needs API access and repository write permission (`api` and
`write_repository` scopes). If `git-ssh` is loaded, mappings may instead select an SSH
profile with pinned host keys. Repository identity uses the GitLab installation and
stable project ID. Every Jira component must map to at least one repository; the
component union removes duplicate repositories. Missing mappings create a process
in **Waiting** at Plan, with the component names and instructions to configure
**Settings → Jira components → GitLab repositories**. Issues without components
also wait, with instructions to assign one. No worker, turn attempt, Jira status
transition or publication occurs while startup is blocked.

Startup rechecks every 30 seconds and resumes the same process automatically when
all components are mapped. It rereads issue content and mappings while waiting,
retains the original trigger, watcher project scope and model selection, and
survives server restarts. Stop or source cancellation prevents automatic startup.
Transient provider failures back off; other invalid repository/profile selections
require correction and the standard Retry action after process creation. Fully
mapped launches retain their admission checks. Every repository must pass read and
dry-run write preflight through its selected transport. Jira credentials remain on
the server. GitLab HTTPS tokens or SSH credentials reach the selected worker through
authenticated credential delivery, never through snapshots or repository URLs.

Admission rechecks the issue and mappings, then retains issue content, mapping
revisions, repository identities, profile references, and branches. Subsequent
mapping edits affect later launches once the binding is resolved. Pending startup
captures and binds the complete repository set atomically before worker preparation.
Workers use [best-effort submodule preparation](../../docs/maintainers/process-workspace.md#repository-management),
then prepare declared repository tools before readiness and turn acceptance.
The work branch is `leitwerk/jira-<installation-hash>-<issue-id>`.
The recheck compares the issue revision and launch-relevant fields; changing
plugin display data or viewing metadata alone does not reject an unchanged issue.
Source descriptions are converted from Jira wiki markup to Markdown for launch
prompts and future LLM turns. Conversion uses captured issue evidence; historical
prompts and raw snapshots remain intact.
Each repository has its own checkout, commit message, MR, head, feedback cursor,
conflict evidence, and CI repair count. Models use installation defaults until a
primary repository is bound in process settings.

Tickets generated by the issue splitter use their retained exact repository binding,
not the whole component union. Mapping/profile or source issue membership drift blocks
admission rather than silently retargeting the ticket. Newly launched changes for
any issue with an Epic Link join that epic's [solution wiki](../../docs/users/solution-wiki.md),
including manual tickets. Subtasks instead join their direct parent's wiki, including
when that parent belongs to an epic. Generated tickets verify their retained Epic Link
or subtask parent before admission. Existing running processes keep their captured membership.

Contribute only newly learned solutions useful to another process in that topic.
The solution must add knowledge absent from both the current ticket description
and the shared parent or epic requirement; repeating either does not qualify.
See the [wiki interface](../../packages/wiki/README.md) for evidence and revision rules.

Older split publication receipts may omit checkout credentials and clone URL.
Admission resolves them from the exact component mapping and current GitLab project,
then pins their references in the change snapshot. Mappings without an SSH profile
use HTTPS; existing SSH mappings and running snapshots retain SSH. Retained SSH
selections and clone URLs cannot silently switch transport. Repository paths, profile
selections, and base branches must still match. Receipt and wiki history are preserved. A retained wiki
topic may use a publisher-specific namespace; its installation URL and immutable
source issue ID must match before it can be reused.

## Workflow

[Generated process graph](process.mmd). Dashed edges are external triggers; terminal
outcomes are separate from the ten registered turns.

This workflow opts into [target refresh at implementation start](../coding/README.md#target-branch-refresh)
and checks that the approved plan still fits the refreshed checkout.

| Turn | Kind | Route |
| --- | --- | --- |
| `generate_plan` | LLM | Plan decision, or implementation after bypass |
| `plan_decision` | Human | Approve → implement; comments → regenerate plan |
| `implement` | LLM | Simplification, or commit messages when skipped |
| `simplify_implementation` | LLM, read-only | Persist findings → apply simplification |
| `apply_simplification` | LLM | Apply findings and validate → commit messages |
| `generate_commit_message` | LLM | Persist messages by repository → deliver |
| `deliver_change` | Automatic | Publish initial work or a changed adjustment |
| `revise_from_merge_request_feedback` | LLM | Address feedback/conflicts → deliver |
| `repair_gitlab_pipeline` | LLM | Repair CI → deliver |
| `ci_operator_action` | Human | Retry repair, resume waiting, or abort |

Plan approval starts implementation and publication automatically. Plan revisions
accept human comments. `leitwerk-skip-plan-decision` bypasses approval when the plan
finishes or when the label is added while approval waits. A system approval records
the current plan revision and reason. Removing the label does not rewind work;
unavailable source reads never bypass approval.

The same label disables `ask_questions` during planning. Preparation reads the
current Jira labels and saves the question policy in its checkpoint. The planner
decides from the requirement and evidence and records minimal assumptions within
the requested scope. Continue and replacement workers reuse that policy; Retry
reads current labels again. An unavailable label read keeps questions enabled.

When planning begins, the process adds its public Leitwerk URL through Jira's native
link feature and transitions the ticket to **In Progress**. Delivery adds a native
Jira link for each MR. MR descriptions link directly to both the Jira ticket and the
Leitwerk process and use each target project's
[repository template](../gitlab/README.md#merge-request-templates) when available.
The ticket enters **In Review** only after every changed repository
has a linked MR; repositories confirmed unchanged do not delay review. No-change
runs, cancellation and aborted outcomes do not enter review. The workflow posts no
automatic Jira comments, including completion summaries.

Simplification runs once before first publication. Immediately after implementation,
the latest Jira labels decide whether `leitwerk-skip-simplification` skips both
simplification turns. A failed lookup requires generic retry. The durable decision
survives recovery; label changes after the pair starts do not interrupt it.

Analysis uses this instruction for each checkout, labelling findings by repository:

> Review all uncommitted changes in this repo: staged, unstaged, and untracked files. Analyze what could be simplified to reduce the number of lines.
> Also look a bit around the current changes to identify points to save lines.

Application consumes the durable findings and accepted plan, applies justified
changes, preserves behavior, and reruns checks. Empty findings proceed normally.
Changes stay uncommitted until delivery. Later feedback, conflict, and CI repairs
return to delivery. No-change outcomes also pass through Deliver to recheck the
remote source branch and retained unpublished work before acknowledging feedback.
Developer pushes and rebases are reconciled without discarding local changes; the
combined result is validated before publication. See the
[shared reconciliation contract](../coding/README.md#source-branch-reconciliation).

## Delivery and recovery

The first published change commit supplies the MR title, up to 255 characters.
Later commits do not rename it. Without a configured template, Leitwerk uses repository guidance and
a bounded sample of target-branch subjects to infer the format. Review and CI
commits reuse the inferred style from that repository. Where the style calls
for an issue key, Leitwerk uses the bound Jira issue rather than a key from
the examples. Mixed or sparse history does not block delivery.

Review feedback and CI repairs can propose a title correction without creating
a commit. Delivery checks the bound open MR, source head and observed title before
writing, then verifies the resulting title. See the [GitLab title update and
concurrency rules](../gitlab/README.md#shared-mr-maintenance). An explicit comment
or CI policy failure can also request a local commit reword. Start a feedback note
with `Leitwerk: allow commit rewrite` on its own line to authorize a rewrite.
Delivery requires the requesting note ID and a lease against the unchanged remote baseline.

Only changed repositories publish MRs. Interrupted publication reconciles committed
branches, pinned MR identities, and durable external writes. MR observations correlate
repository, MR, and source revision. Human feedback settles for two minutes. Each
repository receives up to three automatic CI repairs before operator action.
[CI repair preparation](../gitlab/README.md#ci-repair-evidence) retains complete
failed-job traces for the active repository before prompting.
Conflicts reuse the shared rebase and original-head push-lease implementation.
[Shared GitLab MR maintenance](../gitlab/README.md#shared-mr-maintenance) supplies
feedback/CI routing, ownership labels, fencing, and restart recovery without adding
business turns. Removing `leitwerk-active` stops only that MR and leaves it open;
other MRs continue. The outcome table below defines coordinated completion and
Jira label policy.

| External evidence | Route / outcome |
| --- | --- |
| Settled human MR feedback | Feedback revision, then delivery |
| Confirmed merge conflict | Feedback revision with rebase evidence |
| Current-head CI failure | CI repair, or operator action after three repairs |
| All created MRs merged | Complete; remove trigger, add `leitwerk-done` |
| Mixed merge and unmerged closure | Continue open MRs, then complete with a partial result; no Jira done label |
| Every MR closes unmerged | Abort with the recorded result; remove trigger |
| Some MRs stopped | Continue others; record stopped MRs in the partial result; no Jira done label |
| All changed MRs stopped unmerged | Abort; leave MRs open; no done label |
| Any linked MR deleted, with project access confirmed | Abort the whole process and cancel running work; no writes to the deleted MR |
| No repository changes | Complete without MRs; remove trigger; no done label |
| Source cancellation | Reconcile terminal MRs, stop further delivery, leave open MRs untouched |

Jira links, transitions and label mutations are durable external writes. Retries do
not create duplicate processes, MRs or links. Transitions are discovered by destination
status name; missing or ambiguous transitions and permission failures pause the owning
turn for generic retry. Planning retries do not move In Review back to In Progress or
reopen Done tickets. No automatic final-status transition is performed. Generic retry
handles failed lookups and interrupted turns. Operator abort and process history remain
available. GitLab profile `ignored_comment_users` excludes configured feedback authors
before settling; for example, `[sonarqube]` ignores that account's MR comments.

Before deploying the changed GitLab workflow, finish or abort active instances that
use removed review or approval turns. Retain their history. Deployment, automatic
merging, and Jira-comment-driven plan revisions are outside
this extension.

Set `extensions.jira-gitlab-change.verification_on_merge: true` to transition the
source issue to **In Verification** after all changed MRs merge. Set
`verification_status: Ready for Verification` to use that destination instead. This is disabled
by default. The Jira workflow must expose exactly one matching transition;
failed reconciliation retries safely and does not rewind later human status edits.

## Repository mapping interface

Other extensions can resolve `jiraGitLabRepositories` through
`scopedSettingsCapability` and decode retained values with
`decodeJiraGitLabRepositoryMapping`. This extension owns the single registered
`jira-gitlab-change.repositories` field; consumers must not copy its storage format
or register a second mapping field. Preview choices contain retained selections;
use the choices endpoint to discover candidates and server validation for writes.

A component publication may retain `componentId` in its binding. Admission verifies
that identity against the ticket and resolves all repositories mapped to the
component. Legacy repository publications retain their original single-repository
binding and reconciliation rules.
