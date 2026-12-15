# Development sandbox gap analysis

## Implementation status

The built-in compositions now use the production Forgejo launch checks,
respect notebook choices and separate provider identities from browser ports.
Plan approval can publish directly. The [current sandbox guide](../sandbox/README.md)
describes the supported modes and local boundaries. Follow the
[maintainer checklist](../docs/maintainers/development-compositions.md#keeping-a-sandbox-in-sync)
when changing a workflow.

| Original gap | Regression coverage |
| --- | --- |
| Source startup | [Supervisor before the build](../sandbox/tests/supervisor.integration.test.ts) |
| Decisions and saved turn results | [Notebook revisions and publication](../tests/e2e/sandbox/workflows.e2e.test.ts), [Forgejo feedback and CI](../tests/e2e/sandbox/forgejo-workflows.e2e.test.ts) |
| Ticket selection and receipt | [Draft feedback, loss, replay and provider links](../tests/e2e/sandbox/tickets.e2e.test.ts) |
| Preparation and Settings | [Named and UI launch comparison](../sandbox/tests/forgejo-launch.integration.test.ts), [retained repository discovery](../sandbox/tests/controls.integration.test.ts) |
| Changing ports | [Jira mapping, waiting process and complete links](../tests/e2e/sandbox/jira-gitlab-scenes.e2e.test.ts) |
| Controls and modes | [Browser interactions](../tests/browser/sandbox-controls.browser.test.ts) |

## Baseline findings

The remaining sections record the 15 December 2026 review of `5660db47`.
All observations, counts and workarounds below refer to that revision.

**The sandbox runs the shared workflow, but its launchers and scripted replies
can change the outcome.** When a local Git check denied writes, the production
Forgejo launcher stopped before creating a process. The named scenario reached
plan approval. In the ticket flow, choosing Workshop produced a Garden draft.
All 29 focused tests passed after a build while these differences were
reproducible.

**Recommended order**

1. Restore clean startup and tell operators that approving the plan can lead
   directly to publication.
2. Route production scenarios through the owning launcher. Make scripts honor
   answers and reject turns they cannot handle.
3. Separate provider identity from local ports. Test controls and complete
   links across compositions, modes and restarts.

## What the sandbox proves

| Composition | What runs through the application | Where the evidence stops |
| --- | --- | --- |
| [Notebook](../sandbox/repository-change-process.ts) | Shared coding turns, durable decisions and retry, real Git commit and push | The sandbox's `publish_work_branch` completes on a local branch. It cannot demonstrate PR delivery. |
| [Tickets](../sandbox/ticket-composition.ts) | Derived ticket process, approval and receipt through the Forgejo, GitHub, GitLab and Jira tools | Local clients and seeded destinations. The default notebook uses a separate local ticket tool. |
| [Forgejo](../sandbox/provider-composition.ts) | Production repo-change process, issue watcher, PR delivery and Woodpecker polling | Local Git, provider state and clock. Seeding GitHub does not exercise a GitHub change workflow. |
| [Jira/GitLab](../sandbox/jira-gitlab-composition.ts) | Jira watcher, component mappings, coordinated delivery, direct GitLab launcher and skip policies | Scripted only. The controls stop at open merge requests. CI, merge and ongoing maintenance need separate coverage. |

Both modes use the [application context](https://github.com/leitwerk-dev/leitwerk/blob/5660db471d3100770977438c9b180ee9cbb6f252/packages/dev-sandbox/src/index.ts#L208),
SQLite, the worker protocol and the [worker entry runtime](https://github.com/leitwerk-dev/leitwerk/blob/5660db471d3100770977438c9b180ee9cbb6f252/packages/test-support/src/worker-testing/in-process-worker-spawn.ts#L53).
Workers run in-process with an injected catalog. The [sandbox configuration](https://github.com/leitwerk-dev/leitwerk/blob/5660db471d3100770977438c9b180ee9cbb6f252/packages/dev-sandbox/src/config.ts#L71)
disables automatic Pi retries and model-generated titles. **Retry failed turn**
still works. Both scripted model profiles use the same provider.
The built-in Forgejo and GitLab compositions disable Docker and omit repository
credentials. Coordinated Jira work also disables development tools. Keep
separate checks for installed extension loading, process isolation, real SSH,
Docker, deployment and live service behavior.

## Where a run can fail or mislead

### 1. A clean checkout cannot follow the startup guide

The [admin](../docs/admin/index.md#start-the-sandbox) and
[maintainer](../docs/maintainers/index.md#start-the-sandbox) guides start with
`npm ci` and `npm run dev:sandbox`. With no workspace build outputs, Vite
failed to load its config. The [config import](https://github.com/leitwerk-dev/leitwerk/blob/5660db471d3100770977438c9b180ee9cbb6f252/packages/ui/vite.config.ts#L4)
loads a [domain helper](https://github.com/leitwerk-dev/leitwerk/blob/5660db471d3100770977438c9b180ee9cbb6f252/packages/ui/src/extension-ui-dev-server.ts#L2)
before Vite's source resolution applies. The package's
[ordinary import](https://github.com/leitwerk-dev/leitwerk/blob/5660db471d3100770977438c9b180ee9cbb6f252/packages/domain/package.json#L13) points to `dist/index.js`.
The [source supervisor test](https://github.com/leitwerk-dev/leitwerk/blob/5660db471d3100770977438c9b180ee9cbb6f252/sandbox/tests/supervisor.integration.test.ts#L84)
failed before it could exercise the occupied port.

The baseline workaround was `npm run build -w @leitwerk-dev/domain` before first launch.
That was sufficient to reach plan approval in Firefox on a second clean install.
Make config loading work from source, or make the build an explicit
prerequisite in the launcher and all first-run guides. The
[validation order](https://github.com/leitwerk-dev/leitwerk/blob/5660db471d3100770977438c9b180ee9cbb6f252/scripts/test-full.ts#L12) currently builds before the test.

### 2. Operators are told to expect a second approval

The [coding contract](../extensions/coding/README.md#streamlined-coordinated-changes)
offers **Approve plan** and **Request revision** when approval is required.
Approval starts implementation, then simplification unless skipped, commit
message generation and publication. There is no implementation approval.
Ticket draft approval is a separate decision.

At this revision the [controls](https://github.com/leitwerk-dev/leitwerk/blob/5660db471d3100770977438c9b180ee9cbb6f252/sandbox/control.html#L43), [notebook script](https://github.com/leitwerk-dev/leitwerk/blob/5660db471d3100770977438c9b180ee9cbb6f252/sandbox/scenarios.ts#L24),
[Forgejo script](https://github.com/leitwerk-dev/leitwerk/blob/5660db471d3100770977438c9b180ee9cbb6f252/sandbox/forgejo-workflows.ts#L17) and sandbox guide still
describe a second approval or automated plan reviews. In `turn-rail`,
`run_review` returned 404. Requesting three revisions with notes reached
the question on planning pass four.
Approving the plan published the change without another prompt.

Describe the last decision before publication accurately. Use human revisions
to demonstrate the rail. Remove the obsolete `request_changes` branches and
update the scripted reasoning alongside the scenario descriptions.

### 3. The selected ticket destination is discarded

Start `ticket`, choose **Create issue** on the plan, include “clarify” in the
instructions and select **Workshop**. The draft showed Garden. Approving it
with response loss enabled produced one Garden ticket. The server still
required approval and reconciled the write. This was a local scripted error.

The [ticket process](https://github.com/leitwerk-dev/leitwerk/blob/5660db471d3100770977438c9b180ee9cbb6f252/extensions/ticket-creation/src/index.ts#L13) prompts the
model to clarify ambiguous destinations. The [script](https://github.com/leitwerk-dev/leitwerk/blob/5660db471d3100770977438c9b180ee9cbb6f252/sandbox/scenarios.ts#L104)
constructs the tool call before seeing the answer, choosing Garden or the first
provider destination. Its callback handles draft feedback only. The
[server](https://github.com/leitwerk-dev/leitwerk/blob/5660db471d3100770977438c9b180ee9cbb6f252/packages/server/src/integration-tool-registry.ts#L530) correctly
resolves the submitted ID and displays it for approval. The notebook question
also leads to the same Garden plan for either answer.

Build the call after the answer, using the offered destination IDs. Preserve
the choice through revisions. Omit choices the scenario cannot honor.

### 4. Successful turns can contain another turn's result

Approve `repository-change` or `forgejo-change` and inspect the saved turn
results. Both simplification turns and commit generation returned identical
`{"repo":"docs: document weekly garden review"}`. The [coding process](https://github.com/leitwerk-dev/leitwerk/blob/5660db471d3100770977438c9b180ee9cbb6f252/extensions/coding/src/repository-change-process.ts#L371)
expects findings, then a summary of applied changes and checks, then messages
keyed by project. The [notebook](https://github.com/leitwerk-dev/leitwerk/blob/5660db471d3100770977438c9b180ee9cbb6f252/sandbox/scenarios.ts#L183) and
[Forgejo](https://github.com/leitwerk-dev/leitwerk/blob/5660db471d3100770977438c9b180ee9cbb6f252/sandbox/forgejo-workflows.ts#L232) fallbacks supply valid text
for all three. Publication can succeed with meaningless intermediate products.

The same problem affects recovery. Publish `forgejo-feedback-no-change` and
choose **Run notebook check**. The seeded check failed. The
[script](https://github.com/leitwerk-dev/leitwerk/blob/5660db471d3100770977438c9b180ee9cbb6f252/sandbox/forgejo-workflows.ts#L176) matched the shared `changes_ready` tool
and completed `repair_woodpecker_pipeline` with a review reply. The pipeline
remained failed. The [CI prompt](https://github.com/leitwerk-dev/leitwerk/blob/5660db471d3100770977438c9b180ee9cbb6f252/extensions/forgejo-repo-change/src/process.ts#L34)
calls for diagnosis or an explicit restart. In `forgejo-ci-restart` the same
check moved the pipeline to pending.

Dispatch by process and selected turn first, then by scenario and available
tools. Fail explicitly on an unsupported turn. Follow the
[Jira/GitLab script](https://github.com/leitwerk-dev/leitwerk/blob/5660db471d3100770977438c9b180ee9cbb6f252/sandbox/jira-gitlab-scripts.ts#L54) for separate
findings, application and commit results. Empty findings can legitimately
require no change.

### 5. Forgejo scenarios skip two launch checks and lose settings metadata

Compare `forgejo-change` with `forgejo_repo_change_process.ui_launcher` on
`examples/garden` using profile `local` and the same prompt. Both use durable
launch runs. Only the [production launcher](https://github.com/leitwerk-dev/leitwerk/blob/5660db471d3100770977438c9b180ee9cbb6f252/extensions/forgejo-repo-change/src/launcher.ts#L78)
completed `check:repository_visibility` and `check:ssh_write` in the launch
checklist. The latter uses a confined local Git check here.

To isolate the effect, substitute a local `GitSshIntegration` that returns
`ok: false` for write preflight. Submit both through `POST /__local/scenarios`,
using [`launcherId` and prepared input](https://github.com/leitwerk-dev/leitwerk/blob/5660db471d3100770977438c9b180ee9cbb6f252/sandbox/tests/controls.integration.test.ts#L9)
for the UI path. Both returned HTTP 202. Each repeated request ID returned
its original run. Inspect `GET /api/launch-runs/{launchRunId}` to see the
difference.

| Path | Write check | Result |
| --- | --- | --- |
| Production UI launcher | Denied | Launch failed before process creation |
| `forgejo-change` | Never called | Process reached **Approve plan** |

Use the [UI launcher or issue watcher](../extensions/forgejo-repo-change/README.md#configuration-and-launching)
to exercise these checks today. This comparison concerns local launch behavior.
No remote write was attempted.

The five [named scenarios](https://github.com/leitwerk-dev/leitwerk/blob/5660db471d3100770977438c9b180ee9cbb6f252/sandbox/forgejo-workflows.ts#L27) construct a
launch config with fixed profiles and bot identity. They omit the repository
argument that the [UI resolver](https://github.com/leitwerk-dev/leitwerk/blob/5660db471d3100770977438c9b180ee9cbb6f252/extensions/coding/src/repository-change-ui-launcher-internal.ts#L284)
passes for settings metadata. On a fresh store, the scene created
a locator-only settings subject. The UI launch supplied provider origin,
repository ID and alias. A successful scene cannot establish that the same
repository would pass admission or inherit the same settings.

Even before launch, refreshing Settings returned no repository subjects for
the seeded Forgejo and GitHub repositories. Their production modules register
discovery outside the setup helpers used by the [composition](https://github.com/leitwerk-dev/leitwerk/blob/5660db471d3100770977438c9b180ee9cbb6f252/sandbox/provider-composition.ts#L76).
See [Forgejo](https://github.com/leitwerk-dev/leitwerk/blob/5660db471d3100770977438c9b180ee9cbb6f252/extensions/forgejo/src/index.ts#L24) and [GitHub](https://github.com/leitwerk-dev/leitwerk/blob/5660db471d3100770977438c9b180ee9cbb6f252/extensions/github/src/index.ts#L32).

Use the harness's [existing launcher support](../packages/dev-sandbox/README.md)
with `launcherId` and idempotent `prepareLaunch`. Keep the script choice in
the composition, associated with the admitted request and resulting process
across restart. [Parsing the external ID](https://github.com/leitwerk-dev/leitwerk/blob/5660db471d3100770977438c9b180ee9cbb6f252/sandbox/forgejo-workflows.ts#L105)
only works for synthetic IDs.
Share discovery registration with injected clients in each owning extension,
as [GitLab](https://github.com/leitwerk-dev/leitwerk/blob/5660db471d3100770977438c9b180ee9cbb6f252/extensions/gitlab/src/setup.ts#L43) does.

### 6. Changing a listener port changes durable repository identity

Start a Jira **Plan awaiting approval** example. Restarting on the same ports
preserved the waiting process. Changing only the backend port caused startup
to fail with a repository alias conflict (409). A plain
`startSandboxHarness` restart also reproduced the conflict.

The [composition](https://github.com/leitwerk-dev/leitwerk/blob/5660db471d3100770977438c9b180ee9cbb6f252/sandbox/jira-gitlab-composition.ts#L20) uses the backend
URL for GitLab. [Discovery](https://github.com/leitwerk-dev/leitwerk/blob/5660db471d3100770977438c9b180ee9cbb6f252/extensions/gitlab/src/setup.ts#L45) keys a
project by provider origin and ID. The same bare repository now belongs to a
different identity, which the [server correctly rejects](https://github.com/leitwerk-dev/leitwerk/blob/5660db471d3100770977438c9b180ee9cbb6f252/packages/server/src/scoped-settings-service.ts#L307).
Keeping the original port worked around this at the baseline. Separate stable local
provider identities from browser addresses. Preserve existing mappings and
aliases when introducing that separation.

The [test harness](https://github.com/leitwerk-dev/leitwerk/blob/5660db471d3100770977438c9b180ee9cbb6f252/packages/dev-sandbox/src/testing.ts#L36) also constructs
adapters before binding its ephemeral port. New ticket receipts and MR links
used port `18082` while the harness listened elsewhere. A path-only request
still passed. Resolve local links against the bound listener when served.

## Controls and navigation

| Observation | Cause and correction |
| --- | --- |
| In the ticket composition, **Create source issue** returned 404. All four provider tools created issues, yet **Local tickets** stayed empty. | The [page](https://github.com/leitwerk-dev/leitwerk/blob/5660db471d3100770977438c9b180ee9cbb6f252/sandbox/control.html#L103) infers delivery from Forgejo state. [Ticket setup](https://github.com/leitwerk-dev/leitwerk/blob/5660db471d3100770977438c9b180ee9cbb6f252/sandbox/ticket-composition.ts#L64) removes the local tool and inherits its controls without registering delivery routes. Render only registered operations and show receipts from the active adapters. |
| **Open launchers in Leitwerk** opened the dashboard. | The [link](https://github.com/leitwerk-dev/leitwerk/blob/5660db471d3100770977438c9b180ee9cbb6f252/sandbox/control.html#L105) targets `/`. Use the [gallery route](../docs/maintainers/ui-contracts.md#routes-and-shell) at `/processes/new`. |
| Jira's process link returned 404 on the backend port. The UI address and both MR links returned 200. The process's source URL used `jira.sandbox.test` while the local issue was under `/jira/browse/`. | [Jira](https://github.com/leitwerk-dev/leitwerk/blob/5660db471d3100770977438c9b180ee9cbb6f252/extensions/jira/src/workflow-tools.ts#L49) builds links from the public server URL. The sandbox splits UI and API origins. Forward process links to the UI and expose local issue links independently of Jira's stable identity. |
| With `--llm=real`, **failure** still promised a failed turn. A loopback model saved a successful first plan. | [Real mode](https://github.com/leitwerk-dev/leitwerk/blob/5660db471d3100770977438c9b180ee9cbb6f252/packages/dev-sandbox/src/index.ts#L212) replaces scripts and disables artificial delays. Display the mode and hide or relabel scripted promises, including startup timing. |

## How to prevent recurrence

The coverage split in `38027dbc` moved many workflow cases into focused
extension tests. In `08ad702c`, the shared workflow and end-to-end waits
changed together, but the scripts retained generic replies and old guidance.
The [notebook test](../tests/e2e/sandbox/workflows.e2e.test.ts) checks the
published branch. The [Jira test](https://github.com/leitwerk-dev/leitwerk/blob/5660db471d3100770977438c9b180ee9cbb6f252/tests/e2e/sandbox/jira-gitlab-scenes.e2e.test.ts#L31)
compares generated URLs and requests only their paths. Neither detects the
corresponding defect above.

The guide's claim of coverage for every scripted scenario exceeds what the
suite exercises. [Counting nine scenarios](https://github.com/leitwerk-dev/leitwerk/blob/5660db471d3100770977438c9b180ee9cbb6f252/sandbox/tests/controls.integration.test.ts#L62)
still passes if `turn-rail` becomes unusable. The
[built parity check](https://github.com/leitwerk-dev/leitwerk/blob/5660db471d3100770977438c9b180ee9cbb6f252/scripts/test-parity.ts#L508) covers loading, renderers
and a single-prompt workflow. It never compares these scenes with their
production launchers.

Keep the focused extension suites, restart and reconciliation checks. Extend
the existing workflows where possible. Replace scenario counts and path-only
checks with the observable behavior below. A check should fail for the
specific defect even when the process reaches its expected final state.

| Change owner and trigger | Smallest useful regression check |
| --- | --- |
| UI or supervisor changes startup dependencies | Run the source smoke check before any build in a clean checkout. Fetch the UI and `/api/ready`. Keep the separate built-worker check. |
| Coding or composition changes a decision, turn or outcome | Exercise revision and approval. Check findings, the application summary and the published diff. Compare a skip path. Send a CI failure to a feedback scene. Reject unknown turns. |
| Ticket integration changes questions or drafts | Select the second destination. Check the draft, zero writes before approval and exactly one matching receipt after response loss and replay. |
| Launcher or provider changes preparation or settings | Compare a scenario and UI launch on the same seed. Check settings identity and effective overrides. Replay a request ID and verify one process. Deny writes and verify zero processes on both paths. |
| Harness or controls change a composition, mode or URL | On distinct ports, click visible actions and follow complete local URLs. Restart with retained settings on a new port. Check that the same mapping and waiting process survive. |

Have each composition declare its supported modes, controls and scenario
descriptions once. Render the controls from that information. Get current
actions from the process API. Keep independent expectations in tests so a
wrong scenario description cannot make the check pass.

For each affected change, update the owning contract, scene and guide in the
same pull request. State any deliberate difference and where the production
path is tested. Keep composition checks under `sandbox/tests` or
`tests/e2e/sandbox` so core packages stay independent of extensions. Assert
decisions and effects without copying the whole graph or matching exact prose.

## Baseline verification scope

Used disposable checkouts of the baseline on macOS with Node 26.3.0 and
lockfile dependencies. The focused run passed 28 of 29 tests before the
domain build and 29 of 29 afterward.

```sh
node_modules/.bin/vitest run --reporter=verbose packages/dev-sandbox/src sandbox/tests tests/e2e/sandbox
```

Another 21 tests passed across [coding policy](../extensions/coding/src/repository-change-workflow.test.ts),
[Forgejo launch](../extensions/forgejo-repo-change/src/composition.test.ts)
and [feedback](../extensions/forgejo-repo-change/src/feedback-routing.integration.test.ts),
[ticket providers](../extensions/ticket-creation/src/providers.integration.test.ts)
and the [public catalog](../tests/integration/composition/public-extension-catalog.integration.test.ts).

Additional probes used the real source supervisor, headless Firefox, the
ephemeral harness, isolated provider stores and a loopback fake model through
the Pi SDK. No live credentials, hosted providers or private compositions
were exercised.
