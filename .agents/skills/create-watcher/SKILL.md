---
name: create-watcher
description: Add or change an automatic trigger that starts a new Leitwerk process. Use an external action instead when an event should advance an existing process.
---

# Create a watcher

## Reuse a typed source first

1. Find the source that already discovers the event. For example, [Jira GitLab Change](../../../extensions/jira-gitlab-change/src/index.ts) includes `jiraIssueWatcherSource` in its `watchers` array. Jira owns the poller.
2. Add a watcher definition to the process’s `watchers` array and map the typed source event to launch parameters in `resolveLaunchConfig`. Keep the watcher ID stable and the name independent of configurable labels. Use preparation checks for conditions that must still hold at admission.
3. Configure the binding under `process_configs.<processId>.watchers.<watcherId>` using the source's keys. Do not add another poller for an existing source.

## Add a source only for a new trigger

Follow the [watcher SDK guide](../../../docs/extensions/watchers.md). Use the [filesystem source](../../../extensions/showcase-processes/src/filesystem-watcher.ts) for a small worked implementation and its [integration test](../../../extensions/showcase-processes/src/filesystem-watcher.integration.test.ts) for the admission boundary.

- Parse effective settings in `defineProcessWatcherSource`. In `presentConfig`, describe what starts a run: object, scope, all material predicates, and whether a revision or replay can run again. Provide relevant read-only fields and the effective polling interval (and outer tick for a shared timer).
- In `setupServer`, list bindings with `deps.processWatchers?.listBySource(source)` and register polling with `deps.polling.create(...)`. Use `runDueProcessWatcherChecks` for a shared timer, or call `runProcessWatcherCheck` once per enabled, due binding before source I/O. Keep external actions outside the reported pass.
- Call `check.matched` with a stable item identity before deduplication; call `check.launch` with an idempotency key stable across retries. Use `check.launchAndRecord` if you only need poll diagnostics. Include a revision only when a new revision should create a new run. An existing process is not a new start.
- Acknowledge only after admission returns a process, including replays and commits followed by startup errors. Use idempotent external writes for remote acknowledgements. Leave uncommitted events retryable. Report caught source and acknowledgement failures without exposing secrets in Watchers.

## Verify with a fake source

- [ ] Disabled or not due: no source I/O and no new check.
- [ ] Empty successful check: Healthy, with 0 matched and 0 started.
- [ ] New eligible item, then replay: the replay can match but starts no additional process.
- [ ] Source or admission error: only that watcher fails, with an actionable error and unavailable counts where appropriate. A commit followed by a startup error still counts as started.
- [ ] In **Watchers**, the criterion reflects effective config under the destination process. Expand the watcher to see its settings, last result and recent checks update without reloading.
