# Server and worker lifecycle

The server owns the process history. A worker runs one assigned step and reports what happened. If a worker disappears, the server uses that history to decide what can run again.

## When a start becomes an attempt

Before a worker begins, the server reserves an identity for the selected step in a `TurnStartRecord`. When the worker signals that it is ready to execute that step, the server records acceptance in a `ProcessTurnRecord` and counts one attempt. The worker waits for the acknowledgement before it runs the step.

This distinction matters during recovery. A startup failure leaves the step selected and available for another start. A failure during execution leaves a failed attempt in the process history. A retry can run the same step again, and a late message from the old worker must still match the attempt it belongs to.

## Responsibilities and ownership

| Role | Owns |
| --- | --- |
| **Server** | SQLite (`ProcessInstance`, `ProcessTurnRecord`, `WorkerLease`, annotations), `ProcessEngine` per-process locking and transitions, worker supervision/adoption, FIFO `ProcessInput` sequencing, watchers, and idempotent external writes. |
| **Worker** | Isolated single-process execution, Pi agent bootstrap and JSONL trees, Git clones and `AGENTS.md`/skills aggregation, and streaming events/snapshots to the server. |

Workers **never** open SQLite. State flows exclusively over authenticated WebSocket IPC (`/internal/workers/connect`) and `PUT /internal/workers/:instanceId/session-snapshot`.

## Committing a process change

The server holds the process lock while it checks the current execution, runs action or outcome handlers, and prepares the selected turn. If model availability changes during preparation, the server retries that preparation against the new revision. It keeps the original routing decision and frozen mapped items. Repeated changes reject the operation before commit.

One synchronous SQLite transaction records the process change, execution history, and queued inputs. An empty mapped run can route directly to another turn. Timeline annotations identify the final target, including a start held for a readiness check.

After releasing the lock, the server acknowledges the worker before sending notifications. Extension event handlers can then issue commands for the same process. If a listener retries a failed turn, pending worker commands for the previous start leave the replacement worker alone. A new worker reads the durable input queue at startup. An existing worker receives pending inputs in sequence and ignores duplicate deliveries by input ID and consumed sequence. A `post_commit` failure leaves the recorded change in place.

## Start acceptance and recovery

When a turn declares `waitFor`, the server checks [readiness](../extensions/launchers-and-readiness.md) before reserving a worker start.

The worker requires a nonblank start ID and reserved turn record ID. The start must name the selected turn. Both a new acceptance and a replay must identify the reserved record. The worker uses that same record ID for execution, terminal snapshots and results.

1. **`TurnStartRecord` reservation:** Prepares a `TurnStartRecord` in SQLite, reserving a `turnRecordId` without creating a turn attempt.
2. **`worker.turn_started` acceptance:** The worker prepares repositories (all declared repos by default, retained checkouts only for `repositoryCheckout: "on_demand"`, or none for `"none"`), verifies the Pi resource bundle, and sends `worker.turn_started`. Workers must not prompt Pi or run automatic handlers until receiving `worker.turn_start_accepted`.
3. **Attempt increment** uses compare-and-set acceptance to create one `ProcessTurnRecord` and increment `attemptNumber` once. The server sends `worker.turn_start_accepted` before updating Launch Run projections. Replaying the same acceptance returns the acknowledgement without adding an attempt.
4. **Accepted-start reconciliation:** Durable acceptance remains desired server state until the worker reports `busy`; outbound messages across a closing connection remain queued for reconnect. An idle reconnect or watchdog replays `worker.turn_start_accepted`; if the worker stays idle past a second timeout, the watchdog records an infrastructure failure and stops the worker.
5. **Terminal acknowledgement:** The worker retries `worker.turn_outcome` or `worker.turn_failed` even during shutdown. A mandatory snapshot failure follows the same acknowledgement rules as other turn failures. A matching `worker.turn_terminal_recorded` confirms durable commit. If the attempt ID, turn ID or type mismatches, the server sends `worker.turn_terminal_rejected` and leaves the running attempt unchanged. Only the worker awaiting that report stops retrying and shuts down. Normal exit recovery applies if it still owns an unfinished attempt. Other recording failures become infrastructure turn failures. The server preserves result and continuation metadata for Continue and Retry, and retains the admitted lease ID so late failures cannot park a newer start.
6. **Recovery** preserves `selectedTurnId` and parks failures in `lifecycleStatus = error`. An owning runtime exit during `draining` or `cleanup` still fails an accepted running turn if no terminal outcome was recorded. Exits from other workers leave that turn alone. `retryProcess()` prepares unaccepted starts again without incrementing attempts and retries accepted failures as new attempts. Explicit `abort_turn` reports `llm_error` with its reason and keeps Continue and Retry available.

Only the running attempt linked to the accepted start can record a terminal result. The report must match the selected turn and its recorded type. The accepted record supplies the branch and any omitted turn type. A correlated failure parks the process in the same transaction, so the worker sends no separate parking request. Later reports cannot overwrite the result. Continue requires a usable saved leaf for the current failed LLM attempt. This includes older infrastructure failures recorded while saving a terminal outcome, even when the record lacks explicit recovery metadata.

During an LLM turn, automatic handler, or LLM preparation, `worker.integration_tool_request` validates the active turn record, selected turn, project, and tool authorization, replaying identical tool-call identities across reconnects. When stopped, `worker.integration_tool_cancel` aborts `ctx.signal`; committed external writes are not rolled back (see [External writes](../extensions/external-writes-and-adapters.md#typed-external-writes)).

The process and its reserved start share one model decision per availability revision. A readiness failure keeps the selected profile and provenance on both records. After a restart, the status cache continues from the highest revision on current preparation failures so a later restoration can wake a waiting start.

Automatic startup recovery checks the captured profile under the process lock. Even after a readiness failure, the next automatic retry reuses the captured provider, model, thinking level, retry policy, scoped settings and resource digest. The server checks that the profile still names the same provider and model before dispatch. An operator retry starts a new recovery episode and can refresh inherited choices. Accepted work keeps its capture.

The worker prepares Pi services for one start without opening its tree. Only acceptance matching both the start and the reserved turn record can open that session. Duplicate acknowledgements have no effect. If the worker stops before acceptance it releases the services without creating or uploading a tree.

The adoption fingerprint covers the worker API, start identity and prepared inputs, including any mapped iteration, plus worker timeouts. LLM starts also include the managed agent directory, prompt templates and selected profile's provider and model. Changes to other profiles, server-only logging, classification labels, availability revision or defaults already captured in the start leave the fingerprint unchanged.

### Execution inspection and session snapshots

The server resolves product references from the process snapshot used for worker start. Each product in the supplied context records the producer turn record ID, entry ID and the same Markdown the worker receives. Omitted optional products have no inspection entry.

Execution inspection observations are idempotent and require the live lease of the accepted start. Replacement workers append new revisions to the same execution. The server stores immutable instruction and tool content separately from references so evidence survives cache eviction.

LLM workers upload the JSONL tree via `PUT /internal/workers/:instanceId/session-snapshot` (bearer-authenticated per lease):

- Best effort after `worker.ready` and before `worker.failed`.
- Mandatory (correlated to `turnRecordId`) before `worker.turn_outcome` or `worker.turn_failed`.
- Mandatory before `worker.cleanup_completed` when Pi is initialized.

Mandatory upload failures become infrastructure failures. Automatic turns do not upload snapshots. If restoring the saved leaf fails during activation, the worker closes the provisional Pi handle before reporting the failure.

Graceful shutdown waits for active work and terminal acknowledgements. On fatal transport loss the worker stops publishing, requests cancellation of active work and removes temporary Git and Docker credentials. It allows up to one second for Pi and the transport to close before exiting with an error.

## AppContext lifecycle

`createAppContext()` acquires resources without binding or starting background work. `ctx.listen({ host?, port?, useBoundAddressAsBaseUrl? })` binds the HTTP/WS listener, reconciles durable state, adopts compatible live workers, and runs extension start hooks in order. It resolves with `{ address, port }` only once `/api/ready` returns 200. Unknown workers receive retryable responses until adoption and reconciliation finish.

- Host and port default to config (`port: 0` requests an ephemeral port). `useBoundAddressAsBaseUrl: true` is permitted only for unauthenticated loopback fixtures before reconciliation and rejects before binding if authenticated or non-loopback.
- Concurrent `listen()` calls share one startup operation when options match; conflicting options reject without disrupting the listener. Raw `app.listen()` leaves readiness false and cannot be adopted later.
- `ctx.close()` (and `app.close()`) immediately drops readiness, stops local workers, detaches isolated workers, runs stop hooks in reverse order (attempting all and aggregating errors), and closes owned resources without deleting caller-injected databases or retained process/workspace state. If `close()` fails while unwinding a startup error, the startup error remains the cause.
- Failed or closed contexts cannot restart; construct a new context.

Optional Kubernetes background controllers (volume pre-provisioning and worker image preloading) share start/stop lifecycle independently and never gate server readiness or ordinary process starts.

## Worker runners and storage

`WorkerRunner` separates durable lease state from physical execution:

| Runner | Isolation | Process storage | Use |
| --- | --- | --- | --- |
| **Docker** | Per-process container | `ProcessVolume` mounted at `/state` | Production single-host |
| **Kubernetes** | Per-process namespace + Pod | Retained PVC mounted at `/state` | Production cluster |
| **Local** | Host Node.js subprocess | Server-configured directories | Development and tests |

Before starting an isolated runner, the supervisor calls `ProcessVolume.ensure(instanceId, requirements)` and passes the resolved volume reference to `WorkerRunner.start(...)`. Isolated runners must not create process storage implicitly. On Kubernetes, `requirements.size` sets initial PVC capacity before provisioning (existing PVCs are never resized across restarts), and `requirements.docker: true` selects the configured Docker process `StorageClass`. Launch configuration is immutable for a physical worker's lifetime; config edits take effect only on a new worker.

Terminal worker observations trigger idempotent physical unit removal before permitting replacement. Pending physical removal blocks new workers for that process until all its stale units are gone. Failed removals and stale units queued during startup adoption enter a bounded-backoff cleanup backlog without blocking other adoptions or server readiness; an adopted worker that times out remains attached until physical cleanup finishes.

`ProcessStateExporter` is a separate read-only runner seam for local session transfer: it waits for quiescence under the per-process coordinator, stops any idle writable worker, mounts only `workspace/` and `tree/`, never enters worker adoption, and never receives model or repository credentials.

## Worker lease states

```text
               +---------------+
               |   Spawning    |
               +-------+-------+
                       |
                       v
               +---------------+
               | Bootstrapping |
               +-------+-------+
                       |
                       v
     +---------------> Idle <---------------+
     |                 |                    |
     |                 v                    |
     |               Busy ------------------+
     |                 |
     |                 v
     |              Draining
     |                 |
     v                 v
  Exited <---------- Cleanup <---------- Failed
```

`worker.ready` establishes the initial heartbeat baseline after bootstrap, keeping image pulls and workspace preparation outside `stale_heartbeat_timeout`.

## Worker IPC

Worker messages use WebSocket (`/internal/workers/connect`) and `@leitwerk-dev/worker-protocol`. Both peers require worker API `2027-01-02` and envelope `leitwerk/worker-ipc/v2`.

Workers can also read immutable resource bundles produced by API `2026-09-16` with envelope version `leitwerk/worker-ipc/v1`. The Pi runtime version and recorded digest must still match. When a bundle is missing the server may rebuild it only at that digest. The worker converts legacy retry durations in memory and leaves the verified files unchanged. Live v1 messages are rejected.

The IPC handler sends acknowledgements and integration tool results to the connection identified by the incoming process and worker IDs. A replacement worker never receives replies intended for its predecessor. The supervisor handles worker startup and replays accepted starts on reconnect.

### Server to worker

- **`worker.start`** carries the process state, prepared turn start, worker timeouts and authorized integration-tool schemas. LLM starts add the managed agent directory, prompt templates for this process, resource bundle reference or bytes, and current provider credentials when required. The model catalog stays on the server.
- **`worker.turn_start_accepted`**: acknowledges worker acceptance and authorizes execution.
- **`worker.turn_terminal_recorded`**: confirms durable recording of a correlated turn outcome or failure.
- **`worker.turn_terminal_rejected`** stops replay for a mismatched terminal report. The recipient checks the pending `turnRecordId` before shutting down.
- **`worker.credential_update_accepted`**: acknowledges compare-and-set provider credential updates.
- **`worker.question_response`**: delivers operator answers to a paused `ask_questions` request.
- **`worker.integration_tool_result`**: returns a correlated server-owned tool result.
- **`input.batch`**: delivers pending FIFO steering inputs.
- **`worker.stop`**: requests graceful cleanup and shutdown.
- **`worker.abort_turn`**: interrupts active LLM execution immediately.

### Worker to server

- **`worker.hello`**: worker identity and API version compatibility check.
- **`worker.ready`**: bootstrap completion, workspace facts, and loaded resource provenance.
- **`worker.heartbeat` / `worker.state`**: periodic liveness and worker state (`idle` / `busy`) reports.
- **`worker.bootstrap_progress` / `worker.diagnostic_trace`**: sanitized bootstrap progress and pre-ready diagnostics.
- **`worker.turn_started`**: requests acceptance of a reserved `TurnStartRecord`.
- **`worker.event`**: streams `pi.*` activity, `turn.progress`, `turn.prepared`, `execution.inspection`, and `worker.trace` diagnostics.
- **`worker.question_requested`**: requests operator input for `ask_questions`.
- **`worker.input_consumed`**: acknowledges delivery of `input.batch` items.
- **`worker.integration_tool_request` / `worker.integration_tool_cancel`**: invokes or cancels an authorized server-owned integration tool.
- **`worker.credential_update`**: compare-and-set update for changed durable provider credentials (never emitted for null-revision generated material).
- **`worker.turn_outcome` / `worker.turn_failed`**: reports correlated terminal result or failure.
- **`worker.cleanup_started` / `worker.cleanup_completed` / `worker.lifecycle_parked` / `worker.failed`**: reports graceful cleanup stages, parked lifecycle, and worker-level failure.

An LLM turn can report `preparation_superseded` when the external evidence it needs
changes during preparation. The server retains the failed attempt. Integration
maintenance can verify the replacement evidence and resume the process from its
gated idle turn without retrying the superseded attempt.

Workers retry WebSocket connections until explicit shutdown or server startup timeout, emitting sanitized stage/code diagnostics (and bounded Pod termination messages on Kubernetes).

## Launch progress and admission

Every launch attempt creates a durable `LaunchRun` for checklist projection without storing secrets or runtime IDs. Pre-commit launch recovery resumes from private replay data (deleted once coordination finishes); post-commit recovery uses durable state without repeating process-created extension reactions or overwriting a committed turn selection or abort.

| Operation | Route | Accepted schedule mode |
| --- | --- | --- |
| Check a draft and preview models | `POST /api/launchers/:launcherId/draft` | `now`, `once`, `cron` |
| Validate form/model/skills/schedule | `POST /api/launchers/:launcherId/validate` | `now`, `once`, `cron` |
| Immediate launch | `POST /api/launchers/:launcherId/launch-runs` | `now` |
| Save future launch | `POST /api/launchers/:launcherId/future-launches` | `once` or `cron` |

An immediate launch with a nonempty `Idempotency-Key` reuses the run already stored under that key. SQLite enforces uniqueness across runs. Requests with an omitted or empty header start independent attempts.

A due occurrence reuses its own committed launch, including one whose worker failed to start. An active attempt stays in progress. For scheduled and watcher launches, the server can retry a failed or cancelled attempt that never created a process. It archives the old key and opens the new checklist in one transaction. If an unrelated launch already owns a scheduled key, the scheduler uses a separate key and preserves the original replay.

The launcher gallery requests current readiness. Browse results, saved schedules and process details use static labels. The selected launcher runs its own readiness check against the current input.

The draft endpoint resolves the form once for both field errors and a model preview. An incomplete draft can still have a preview. If model resolution fails, the response can contain `preview: null`. For a schedule edit, `?futureExecutionId=` applies the draft to the saved launch and preserves unchanged skill pins. Older clients can still request validation and model previews separately.

Validation uses optional `resolvePreviewConfig` (falling back to `resolveLaunchConfig`) without creating runs, processes, titles, or preparation checks. Revising a scheduled launch to `now` runs preparation checks and creates a `LaunchRun`.

Immediate launches, **Run Now** and due occurrences share one executor. It checks runtime availability and repository credentials before the transaction that creates the process and consumes the occurrence. A credential failure leaves **Run Now** editable. A due failure blocks the schedule until an operator edits or runs it. Model updates cannot remove this block. Cron advances past missed occurrences.

A launch can yield to a second handoff or an extension while delivering `process_created`. The initial start and restart recovery both check under the process lock that the new process still needs its first turn. Another caller can reserve that turn only once. If the process ends before startup, the checklist is cancelled. A completed startup remains visible after the process ends.

A completed mutation can still have a failed follow-up step. For launches, actions and schedule changes, HTTP 200 preserves the committed result and can include a safe warning in `error` with its `code`. Clients must treat the change as committed. For an asynchronous launch the completed `create_process` step carries the warning in `safeSummary`. A startup failure still marks the startup step as failed.

An operator startup retry adds its checklist in the same transaction as the new start reservation. A stale or rejected request creates no checklist. The server publishes the update after commit and retains the original attempt count until acceptance. Each retry checklist follows its own reservation. Aborting before acceptance cancels that checklist. Historical retries without a reservation link retain the original startup view.

The server rechecks the selected turn and its scheduling permission before previewing or executing a saved action. If an ID now names an operator-only action, the scheduler never invokes its hooks. An explicit next-turn model also requires the planned destination to be an LLM turn. If either condition stops holding, **Run Now** returns a conflict and leaves the schedule available for review. A due sweep removes the invalid schedule without applying its plan or retrying it.

The scheduler identifies each occurrence by execution ID, kind, and next run time.
The database checks all three when consuming, advancing, retrying, or blocking it.
A stale sweep leaves the row alone, even if the new time is also due. A blocked
cron occurrence that becomes runnable before the sweep takes its lock stays
eligible to run. Model availability changes apply to the schedule as it stands
when reconciliation takes the lock, even if a blocked cron has advanced.
A stale occurrence during a launch or action
rolls back the transaction. Aborting a process or interrupting it for maintenance
cancels the process's current scheduled action, even if it was rescheduled or
replaced. The notification identifies the action the transaction deleted.

Server-observed startup milestones (`turn.prompt_started`, first nonempty `pi.stream.delta` with `streamType: "text"` — excluding thinking and tool output — plus Kubernetes Pod/PVC observations) are recorded per physical lease in `startup.workerStarts`. Server receipt totals and Kubernetes source-time intervals use separate clocks and must not be added together.

## Credentials on worker start

Repository credentials (`git_ssh`, `git_https`) and Docker registry credentials (`docker_registries` for `runtime.docker` processes) are resolved anew at each physical start and delivered only via authenticated `worker.start` IPC, never in non-secret resource snapshots or exports. See [Security](../admin/security.md).

## Worker capacity and automatic startup recovery

`workers.max_parallel_processes` bounds allocated workers and in-flight allocations; excess requests queue FIFO without starting `startup_timeout` until admitted. Stopping a process cancels its queued request; restart with `resume_on_boot` rebuilds queued starts from persisted active starts.

Each newly prepared LLM start captures its required [scoped settings](../extensions/scoped-settings.md) and override revisions. Operator retries capture current overrides. Every physical launch resolves current credentials, timeouts and prompt templates.

Transient unaccepted startup failures allow three starts in total, with minimum delays of 30 and 60 seconds. A [temporary provider failure](../extensions/model-providers.md#temporary-worker-startup-failures) can extend either delay through the optional `worker.failed.retryAt` timestamp. The server retains that timestamp in the failed start's JSON. Configuration, credential, OOM and unknown failures require operator recovery. The retry budget is shared with model-availability waits and survives restarts and availability changes.

After sending `worker.failed`, a connected worker waits up to one second for the WebSocket close handshake before exiting. This gives the server time to receive the specific failure ahead of the supervisor's exit notification. The handshake only confirms transport closure. The server still owns the durable state transition and handles unexpected exits.
