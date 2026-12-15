# Development sandbox gap analysis

On 15 December 2026, the [baseline review](https://github.com/leitwerk-dev/leitwerk/blob/fa191b5c2ca06870cae795577ad8764b48666243/plans/sandbox-gap-analysis.md#baseline-findings)
found that all 29 focused tests passed after a build even when the sandbox
skipped a failed write check and sent a ticket to the wrong destination.
Before the build, 28 passed. The review used disposable macOS checkouts of
`5660db47`, Node 26.3.0, Firefox, a loopback model and local provider stores.

## Decisions and regression checks

The [sandbox guide](../sandbox/README.md) describes the supported workflows.
When changing one, update the script, guide and observable checks together.
Use the [maintainer checklist](../docs/maintainers/development-compositions.md#keeping-a-sandbox-in-sync).

| Baseline observation | Decision and evidence |
| --- | --- |
| Vite loaded the domain package from `dist` before source resolution. A build masked broken first startup. | Run the [supervisor check](../sandbox/tests/supervisor.integration.test.ts) before the build. Fetch both the UI and readiness endpoint. Keep a separate built-worker check. |
| The controls promised a second approval. Approving the plan published immediately. | Explain that plan approval can lead directly to publication. Exercise [human revisions and a skip path](../tests/e2e/sandbox/workflows.e2e.test.ts) and check the published diff. Ticket approval is separate. |
| Selecting Workshop produced a Garden draft because the script chose a destination before the answer. | Build the draft from the selected ID. [Check feedback, zero writes before approval, and one matching receipt after response loss and replay](../tests/e2e/sandbox/tickets.e2e.test.ts). |
| Simplification returned a commit message. A feedback-only scene reported success while CI still failed. | Dispatch by process and turn before choosing the script variant. Reject unsupported turns. Check saved findings, applied changes and [actual pipeline repair](../tests/e2e/sandbox/forgejo-workflows.e2e.test.ts). |
| A denied write blocked the Forgejo UI launch while the named scene reached plan approval without the repository settings. | [Run both through the production launcher](../sandbox/tests/forgejo-launch.integration.test.ts). Verify visibility, write preflight, effective overrides, and replay. A rejected launch creates no process. |
| Changing the backend port caused a Settings alias conflict. The harness emitted receipts using a placeholder port. | Keep installation and repository identities stable. [Check migrated ticket destinations and aliases](../sandbox/tests/controls.integration.test.ts), then [restart a waiting process on a different port](../tests/e2e/sandbox/jira-gitlab-scenes.e2e.test.ts) and follow complete links. |
| Ticket controls offered unavailable delivery actions. The launcher link opened the dashboard and real mode promised scripted failures. | [Exercise the controls in a browser](../tests/browser/sandbox-controls.browser.test.ts). Show actions and scene descriptions for the active composition and mode. |

Use a fresh install for the focused checks.

```sh
node_modules/.bin/vitest run --reporter=verbose packages/dev-sandbox/src sandbox/tests tests/e2e/sandbox
```

## Remaining limits

- The notebook publishes a real local branch. Verify pull request delivery
  with the Forgejo composition. Its GitHub seed covers discovery and adapters,
  leaving GitHub change workflows to their own tests.
- The four provider ticket tools exercise server approval and durable writes
  against local stores. Live credentials, hosted providers and private
  compositions were outside the review.
- Jira/GitLab is scripted and stops at open merge requests. CI, merge and
  ongoing maintenance need separate coverage.
- Both modes use SQLite and the worker protocol with in-process workers and
  an injected catalog. Keep independent checks for installed extension loading,
  process isolation, real SSH, Docker and deployment. The scripted model
  profiles share a provider. Automatic Pi retries and generated titles are off.
