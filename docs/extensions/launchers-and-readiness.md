# Launchers, readiness, and progress

Process launchers expose validated entry points for operators and server callers. Readiness predicates gate worker allocation until external prerequisites hold. Progress reports stream operator-facing status during long-running deterministic work.

## UI launchers

Add `{ id, label, description, visibility: "ui", ui }` to the `launchers` array in `defineProcess`.

| `ui` hook | Required | Contract |
| --- | --- | --- |
| `card` / `launchConfigSchema` | Yes | Gallery card metadata and form field schema. |
| `resolveLaunchConfig(input, ctx)` | Yes | Returns `{ ok: true, launchConfig }` or `{ ok: false, errors }`. Runs on immediate and scheduled submission. |
| `readiness(input)` | No | Fast, synchronous, local-only check returning `LauncherReadiness` (`ready`, `partial`, or `blocked` plus safe `issues`). |
| `resolveDefaults(ctx)` | No | Supplies initial form field values. |
| `resolveOptions(input, ctx)` | No | Supplies dynamic options per field for the current form input. |
| `resolvePreviewConfig(input, ctx)` | No | Validates form input and resolves model/settings preview without preparing execution resources. Never committed; falls back to `resolveLaunchConfig`. |
| `resolveRelaunchInput(previousInput, ctx)` | No | Rebuilds persisted launch input when relaunching; default preserves input verbatim. |
| `preparationChecks(input, launchConfig)` | No | Ordered async checks run during launch preparation before process commit. |

### `ProcessLaunchConfig` fields

| Field | Purpose |
| --- | --- |
| `processId`, `params` | Required target process ID and codec-valid params. |
| `startTurnId?` | Defaults to the process’s `entry`. Other allowed starts are listed in `alternateEntries`. |
| `title?`, `titleSourceFields?` | Explicit title, or `{ label, value }[]` fields used by optional server-side title generation when `title` is blank. |
| `projects?` | Repository bindings (`key`, `repoLocator`, `baseBranch`, optional `workBranch`, `externalId`, `externalUrl`, `metadata`, `settingsRepository`). |
| `primaryRepositoryKey?`, `settingsContext?` | Primary repository key for scoped model defaults and trusted scope bindings. |
| `externalId?`, `externalUrl?`, `metadata?` | External source identifiers and bounded non-secret process metadata. |

### Readiness checks

`ui.readiness(input)` must be synchronous, read-only, and local: no network I/O, side effects, or credentials. Empty input requests an installation overview (`partial` means some selections work); concrete selections return `ready` or `blocked`. The gallery, launcher form, and server launch admission share this check; only `ready` launches proceed. Unexpected errors surface generic safe remediation with a correlation ID.

### Number fields

Declare `kind: "number"` to receive a finite number in the launcher resolver. Numeric strings are converted. An empty or whitespace-only field counts as omitted, so a required field rejects it. Zero is a supplied value. Both required and optional fields reject `null`.

### Boolean choices

The `checkbox` and `turnsWhenChecked` fields are internal APIs. Their behavior can change between releases.

A boolean launcher field can supply `checkbox` presentation metadata. Set `label`, `checkedValue`, `checkedDescription` and `uncheckedDescription` to explain the choice in the operator's terms. Use `checkedValue: false` when the selected choice turns off a stored skip flag. The wire value and the field's original label retain their existing meaning.

List step IDs in `turnsWhenChecked` only if clearing the checkbox always skips those steps. The browser excludes their model overrides from validation and submission while keeping the edits in the draft. The process still owns routing and the server still validates submissions.

### Multi-select fields and presets

A `select` field with `multiple: true` encodes defaults and submitted values as newline-separated option IDs (IDs must not contain newlines). Set `searchable: true` for a filterable list. `presetsFrom` names another multi-select field whose options carry `selectionValues`: selected presets seed the target while preserving manual additions and exclusions across preset edits and draft restores. `resetOn` lists field IDs whose changes cascade-clear dependent selections. Server validation in `resolveLaunchConfig` remains authoritative.

### Launch preparation checks

Both UI launchers and watchers may return ordered `preparationChecks`: `{ id, label, run(ctx) }`. Throw `SafeLaunchPreparationError(message, safeSummary)` for operator-safe remediation (note the `(message, safeSummary)` order, distinct from `SafeOutcomePlanningError(code, message)`). The context supplies `signal`, `launchConfig`, and `logger`, never credentials or checklist mutation.

## Programmatic launch admission

Trusted server extensions and operator channels obtain `const deps = api.require(coreHostCapabilities.serverSetup)` in `setupServer` and call `deps.launchRuns.startProgrammatic(...)` instead of invoking the raw process executor. Supply launcher input, optional model/skill/title/non-secret metadata, and a required caller `idempotencyKey`.

The server re-runs launcher resolution and readiness checks, prepares the launch plan, and commits through the shared Launch Run pipeline. The call returns after process commit while worker startup runs asynchronously; report the returned process even if a post-commit reaction fails.

## Readiness predicates

Use `waitFor` on `llmTurn`, `mappedLlmTurn`, or `automaticTurn`. This turn uses your repository adapter to wait for CI failure or finish if the change closes.

```ts
import { llmTurn, requiredAssistantMarkdown } from "@leitwerk-dev/process-sdk";

const repair = llmTurn({
  description: "Repair failed CI",
  availableTools: ["read", "bash", "edit", "write"],
  async waitFor(process) {
    const assessment = await repository.assess(process);
    if (assessment.closed) return process.complete();
    return assessment.eligible && assessment.ciFailed;
  },
  prompt: "Repair this change's failed CI.",
  turnResultMarkdown: requiredAssistantMarkdown,
  turnEnd: { outcome: "done", complete: true },
});
```

The server checks the predicate before creating a `TurnStartRecord`, allocating a lease, or accepting an attempt (including retries and continuations). Predicates receive the process snapshot, projects, decoded params/state, `AbortSignal`, and `require(token)` for server read adapters.

| Return value | Effect |
| --- | --- |
| `false` | Stay waiting without a worker; recheck at the normal interval. |
| `process.waiting(message)` | Stay waiting with operator-safe guidance and no failure backoff. |
| `true` | Admit one execution; stop checks once admitted. |
| `process.complete()` / `process.abort(message)` | End the process without starting a worker. |
| `process.bindInitialProjects({ params, projects, metadata?, settingsContext? })` | Atomically bind initially unknown repositories on the initial selection before any project, start, or attempt exists, then recheck readiness. |

- Keep remote calls in `waitFor` read-only and never log credentials. Use `process.setState(nextState)` only to stage local observations.
- Checks run with bounded concurrency, a 30-second read timeout, and a 30-second recheck interval. Throw `RetryableWaitError` to keep waiting with exponential backoff capped at 5 minutes; other errors park the process in `error` until explicit retry.
- Worker turns targeted by external events must declare `waitFor`. Subscriptions wake checks early but never bypass them. Mapped turns check once before freezing items and again on explicit item retry.
- Late results cannot override Stop, a changed turn, or changed state/projects.

## Turn progress and diagnostics

Automatic `run` handlers, LLM `prepare` handlers, and server integration tools can report progress with `ctx.reportProgress(report)`. Each call replaces the active attempt’s snapshot.

```ts
ctx.reportProgress({
  title: "Ticket publication",
  summary: "Creating ticket 3 of 8: Frontend — Add deployment checks",
  steps: [],
});
```

- `steps` contains ordered `{ id, label, status }` entries (`incomplete`, `in_progress`, `completed`, `failed`) with optional credential-free HTTPS links. Use `steps: []` with a non-empty `summary` for a single live activity line.
- Progress is visibility only, never proof of a committed external operation. Stale turn IDs, canceled calls, malformed reports, and unsafe links are rejected.
- Unhandled worker errors mark any `in_progress` step `failed` before recording turn failure.
- In worker handlers, use `ctx.reportDiagnostic({ level, code, message, details? })` for non-secret diagnostics in `worker.trace`.
- Supply `resultSummary` in `markdown_result` or `WorkerCompleteInput` to summarize the result separately from progress. On an outcome tool, set `resultSummaryParameter` to the name of a declared string parameter. [Outcome tools](agent-tools.md#outcome-tools) with injected Markdown also accept `resultSummary` unless the schema is strict.

## Automatic startup recovery

Server integrations may request bounded automatic recovery for an unaccepted failed startup via `deps.commands.retryStartupAutomatically(instanceId, startRecordId)` (from `coreHostCapabilities.serverSetup`). The server returns recovery disposition, reason, count, limit, and next retry time. Repeated calls are idempotent until the deadline and reject stale targets. Check source eligibility before calling; never call `retryProcess` from unattended polling. See [Server and worker lifecycle](../maintainers/server-worker-lifecycle.md).

Trusted maintenance can find current failed starts with `deps.listCurrentStartupFailures(processId)` and inspect a candidate with `deps.inspectCurrentStartupFailure(instanceId)`. Inspection returns the failed bootstrap and its retry disposition. It excludes accepted turns and attempts to resume previously accepted work. Supply the process and serialized projects observed before the external read in the retry command's optional `observation` field. The engine rejects stale observations under the process lock. For an observed retry, a turn with `waitFor` must return `true` without changing the observed state. If readiness or model preparation fails, the original failed start stays current. Check the source again before requesting another retry. A timeout or a temporary provider failure can become eligible after the deadline. Generic bootstrap errors require operator review.

Built-in watchers can request an automatic retry of an accepted failed turn through the internal `retryFailedTurnAutomatically` command. The watcher supplies the observed process, the failed turn record ID, and its namespaced retry budget update. The server verifies the failure and the prior budget while reserving the replacement start. Rejected requests leave the budget unchanged.
