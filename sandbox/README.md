# Public development sandbox

Run the real UI, API, SQLite database and worker runtime with a local notebook and
scripted Pi turns. Node 26, Git and this checkout's development dependencies are
required. Scripted mode needs no provider credentials or Docker daemon.

```sh
npm ci
npm run dev:sandbox
```

Open the UI at http://127.0.0.1:5173 and controls at
http://127.0.0.1:18082/__local. Both ports are strict loopback listeners. Use
`--ui-port=19173 --backend-port=19082` to change them. Controls and receipt links
use the configured origins. The source supervisor provides UI hot reload and
preflighted backend/configuration reloads. Preflight uses disposable SQLite, Pi,
workspace and adapter directories.

The [sandbox gap analysis](../plans/sandbox-gap-analysis.md) records the original
failures and the [maintainer guide](../docs/maintainers/development-compositions.md#keeping-a-sandbox-in-sync)
explains how to check for drift.

## Scenarios

The default scenarios launch `sandbox_repository_change_process` through the
normal launcher API. Each notebook scenario supplies a task title for the
Chronicle and dashboard. Review the plan in Leitwerk. Choose **Request revision**
and enter notes to change it. **Approve plan** starts implementation and can
publish the change without another approval. The script edits the checkout,
reviews the change for simplifications, checks whitespace and supplies a commit
message. The process commits and pushes a local feature branch. Use the Forgejo
composition to exercise pull requests.

| Scenario | Interaction |
| --- | --- |
| `repository-change` | Approve the plan and inspect the resulting commit on the feature branch. |
| `ticket` | Use **Create issue** on a plan result, describe the issue and review the draft. |
| `question` | Choose Garden or Workshop. Review the plan for the selected notebook. |
| `long-message` | Inspect a long Markdown plan, reasoning and turn details. |
| `streaming` | Watch delayed text and thinking events, then inspect their persisted trace. |
| `failure` | Retry the failed planning turn through the normal process UI. |
| `turn-rail` | Choose **Request revision** three times and supply notes each time. Planning pass four asks which notebook to update. |
| `startup` | Inspect a 7-second connection delay and 1-second preparation delay. |
| `startup-cold` | Inspect a 10.8-second connection delay and 1-second preparation delay, or cancel startup. |

For tickets, the public composition registers `LocalTicketAdapter` from
`@leitwerk-dev/ticket-creation/testing` with Garden and Workshop destinations.
The normal ticket process keeps parent context immutable, resolves the selected
destination on the server, requests approval and requires a durable receipt.
If you leave the destination open, select a notebook when asked. Check the
destination and refine, approve or decline the draft in the ticket process.
Approving a ticket is independent of approving the parent plan.
**Lose the next ticket response** persists one ticket before losing its
response. Reconciliation records the receipt
without duplicating the ticket. Controls display the local tickets and their URLs.

## Storage and recovery

The ignored directory `.leitwerk/sandbox/scripted/` contains `application.sqlite`,
Pi sessions, workspaces, Git repositories, `scenarios.json` and `tickets.json`.
Each **Start fresh scenario** creates a new launch request. Repeating the same
request ID returns the original launch run. Restart retains waiting decisions,
scenario progress and recorded Pi input, thinking and tool results. Interrupted
turns follow normal recovery and may require **Retry failed turn**. Scripted
reasoning comes from the scenario.

```sh
npm run sandbox:reset
```

Reset stops the recorded supervisor, verifies its identity and removes only the
scripted and real session directories. It rejects symlinks and reused process IDs,
retains data if shutdown is unconfirmed, and preserves `model.json`. After a
supervisor crash, stop any remaining sandbox processes before removing its retained
`supervisor.pid` record and retrying reset.

## Real models

Create `.leitwerk/sandbox/model.json` with mode `0600` and dedicated credentials.

```json
{
  "default_model_profile": "sandbox-real",
  "model_profiles": [
    { "id": "sandbox-real", "provider": "openai", "model_id": "YOUR_MODEL_ID", "thinking_level": "off" }
  ],
  "providers": { "openai": { "api_key": "YOUR_DEDICATED_KEY" } }
}
```

The `providers` block follows the models extension configuration.

```sh
npm run dev:sandbox -- --llm=real
```

Real mode uses the Pi SDK and stores data separately in `.leitwerk/sandbox/real/`.
Controls show **Real model** and offer `repository-change`, `ticket` and, in the
Forgejo composition, `forgejo-change`. The real model determines the responses
and timing. Scripted failures, questions, delays and repair variants are available
only in scripted mode. The Jira/GitLab composition requires scripted mode.

The selected process retains its runtime requirements. The launcher supplies
an isolated home, strips ambient provider, Pi, SSH and Node overrides, and
permits only file Git transport. Model credentials
use normal managed worker bootstrap. Repository and ticket adapters remain local.

## Composition and verification

`@leitwerk-dev/dev-sandbox` owns startup, worker selection, lifecycle cleanup,
launcher admission, shared controls, environment construction and reset. This
directory owns the catalog, notebook, scripts and control page. The harness imports
no extensions. `createNotebookComposition(seed)` accepts a notebook name and seed
files. Initialization creates real Git history once. The ticket and Forgejo
compositions add their extensions directly to the notebook catalog. The built-in
compositions derive watched package paths from the extension manifest IDs.

Custom compositions export a `SandboxCompositionFactory`. Set
`LEITWERK_SANDBOX_COMPOSITION_ENTRY` to select one. `LEITWERK_SANDBOX_WORKSPACE_ROOT` selects a
workspace with a `package.json`. Alternatively, `--composition=PATH` reads the
workspace root and named entries from a manifest's `sandboxes` map, and
`--sandbox=NAME` selects one when it declares several. No discovery mechanism is
involved.

Startup is source-only and requires this checkout's supervisor and UI tooling.
The package does not include these built-in scenarios or offer installed-release
startup. See [the harness contract](../packages/dev-sandbox/README.md).

Run `npm run test:full` to check the source supervisor, selected workflows,
provider boundaries and browser controls. Workers run in-process with an injected
catalog. Forgejo and GitLab admit only their own seeded file remotes. They check
the advertised branch and use a dry-run push to verify writes without SSH
credentials or Docker. Use separate checks for installed extension loading,
worker isolation, remote credentials, hosted providers and deployment.

## Local integration composition

For the complete ticket flow with all four production adapters backed by local
providers, run a separate workspace with this composition.

```sh
LEITWERK_SANDBOX_COMPOSITION_ENTRY="$PWD/sandbox/ticket-composition.ts" npm run dev:sandbox
```

The **ticket** scene exposes Forgejo, GitHub, GitLab and Jira in the issue composer.
Each targets a Garden notebook repository or project and uses the normal approval
gate. **Provider tickets** lists the approved issues and links to their receipts.
Use the notebook composition for local response loss and the Forgejo composition
for source issues and delivery controls. Each provider persists its own local
JSON file. This composition needs no external credentials. Sandbox storage
belongs to one composition. Use a separate workspace or explicitly reset
disposable sandbox data before switching compositions.

Use the Forgejo/GitHub/Woodpecker composition for pull request delivery.

```sh
LEITWERK_SANDBOX_COMPOSITION_ENTRY="$PWD/sandbox/provider-composition.ts" npm run dev:sandbox
```

It adds local `examples/garden` and `examples/workshop` repositories to the public
notebook scenarios. Ticket creation can use Forgejo through the normal derived-ticket
route and approval UI. The adapters register the production tools and polling.
Provider state persists separately in `forgejo.json`, `github.json`, and
`woodpecker.json`. Use the integration `/testing` exports to seed repositories,
add feedback, merge PRs, publish CI results and supply arbitrary release assets.
The composition needs no provider credentials or private checkout.
The default notebook composition and its scenario names remain unchanged. This
explicit provider composition also loads `forgejo-repo-change` with Docker disabled.
The named scenes use the production Forgejo UI launcher with the local profile
and the first seeded repository. Both paths check repository visibility and
local Git write access before creating a process. In Settings, **Refresh
sources** discovers the Forgejo and GitHub repositories. The GitHub seed
supports discovery and adapter testing. This composition runs the Forgejo
change process.

In scripted mode a custom Forgejo launcher request becomes a literal entry in
`notes.txt`. The plan describes that limited change, and the implementation
reports what was written. Use the named scenes for the weekly garden review.
The notebook revision scene carries the most recent review instructions into
the next plan and branch. The long and streaming scenes use a ten-week sample
garden log with simulated moisture readings and follow-up tasks.

| Scene | Behavior |
| --- | --- |
| `forgejo-change` | Approve the plan to implement and publish. Then handle review, CI and PR outcomes. |
| `forgejo-feedback-no-change` | Diagnose feedback and reply without publishing a new commit. |
| `forgejo-feedback-operator` | Park review work for operator action. |
| `forgejo-ci-restart` | Read pipeline/log evidence, explicitly restart, and wait. |
| `forgejo-ci-operator` | Park CI work for operator action. |

The control page creates labeled source issues through durable provider writes.
Only the production `use_leitwerk` watcher launches those issues. Use the normal
parent-result **Create issue** route to derive an additional approved Forgejo ticket.
The two routes can run together. PR controls add conversation, inline or review
feedback, run a deterministic notebook check, publish CI outcomes/logs, advance
or conflict the base, merge, close, and cancel source issues by either signal.
The actual repository, branch and Git SHA identify all evidence. A failing
`check.txt` is repaired by the default scripted CI turn. `check.mjs` also runs the check
from the checkout. Conflict repair resolves the text conflict and continues the
retained Git rebase before the workflow publishes with its original-head lease.

**Poll providers** advances the shared persisted clock by one minute. Adapters and
polling use that clock, so two-minute feedback quiet periods remain observable.
Controls invoke polling after provider writes. They never select process turns or
set delivery/lifecycle state. `POST /__local/providers/control` requires an operation,
`requestId`, full repository name and relevant PR/issue `number`. Reusing a request
ID returns its recorded result. Changing that request is rejected. Use
`lost-ticket-response` or `lost-pr-response` with `enabled: true` to exercise writes
whose provider response is lost.

The controls reserve request IDs in `forgejo-scenarios.json`. Reusing an ID
from the UI or another Forgejo scene returns HTTP 409. The scripted worker
reads the scene from the process's saved launch input after a restart. A review
variant affects feedback only. For example, `forgejo-feedback-no-change` still
repairs a failing notebook check. A CI variant affects pipeline failures only.

Local repository identities remain stable when the HTTP listener moves.
Older delivery workspaces retain existing Forgejo and GitLab Settings identities.
In older ticket workspaces, GitLab keeps the original Settings identity. Forgejo
and GitHub use distinct repository origins, and GitHub gets a separate copy of
the shared Garden repository. Unfinished tickets still validate against the
original installation. Open links from the running UI or
controls after changing ports. Previously copied absolute links still refer
to the old port.

`createProviderComposition(seeds)` accepts configurable public
repository seeds. File remotes are admitted only for those seeds, through confined
local read and dry-run write checks. Production keeps real SSH credential bootstrap.
The provider composition, scripts and controls live here; the sandbox harness
remains provider independent.

## Jira and GitLab review scenes

Run this composition from the public checkout.

```sh
LEITWERK_SANDBOX_COMPOSITION_ENTRY="$PWD/sandbox/jira-gitlab-composition.ts" npm run dev:sandbox
```

It uses scripted models, a persistent local Jira installation, and three Atlas Git
repositories. In the GitLab launcher, **Review the plan before implementation** and
**Simplify the changes before publication** are both selected by default.
In Settings, select **Jira
components → ATLAS / Customer experience** to review a searchable mapping with
two selected repositories. **Delivery API** and **Web checkout** each map to one
of those repositories. Their union still launches only two checkouts.

The controls at `/__local` create fresh Jira source issues through the real
watcher. **Plan awaiting approval** leaves a coordinated plan ready to review.
**Simplify and publish** follows the same path. Approve its plan in Leitwerk to
run implementation, simplification analysis and application, and publish two merge
requests. **Bypass both gates** adds both Jira skip labels before discovery and
proceeds directly from planning to implementation and publication. Each example
keeps `use-leitwerk` as its launch trigger.

The Jira issues have task titles. For a direct GitLab launch, enter
`Clarify the delivery-window contract` to exercise the same staged and unstaged
edits. Other requests go into `request.txt` as written, along with the latest
review note. The Chronicle explains the script's limits before approval and
shows the actual note after implementation.

The implementation scene contains staged README edits, unstaged delivery notes,
and a new customer-copy file. Simplification removes duplicated wording from the
new file. Merge request links show the published Git diff. Source links open the
local Jira issue, whose process link redirects to the configured UI. Jira state
and mapping choices survive listener changes. Startup seeds mappings once and
preserves subsequent Settings edits. These scenes stop at open merge requests.
Use the Forgejo composition for CI and merge controls.
