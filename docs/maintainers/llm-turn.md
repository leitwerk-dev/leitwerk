# LLM turn flow

A person watching a model write a plan sees text arrive before the plan is finished. The worker sends that activity as `worker.event` messages so the browser can show progress. Finishing the step takes a separate exchange. The worker uploads the session snapshot and reports the outcome. The server records the outcome before acknowledging it.

The sequence starts after the server has reserved a turn. For how a reservation becomes an attempt, see [Server and worker lifecycle](server-worker-lifecycle.md#when-a-start-becomes-an-attempt).

## Sequence

```mermaid
sequenceDiagram
    participant W as Worker
    participant I as IPC handler
    participant E as ProcessEngine
    participant DB as SQLite
    participant WS as Browser WebSocket
    participant UI as Browser

    W->>I: worker.ready (bootstrap receipt)
    W->>I: worker.turn_started(startRecordId, proposedTurnRecordId)
    I->>E: AcceptTurnStart
    E->>DB: create one turn record and increment attempt
    I->>W: worker.turn_start_accepted
    E->>WS: durable frames

    opt authored LLM preparation
        W->>I: worker.event(turn.progress)
        W->>I: worker.event(turn.prepared)
        I->>DB: store preparation checkpoint
    end

    W->>I: worker.event(pi.*)
    I->>DB: store diagnostic
    I->>WS: primary_path.* live frame
    WS->>UI: incremental update

    opt Validated outcome
        W->>W: Record validated result in the Pi session
        W->>I: worker.recovery_request (completion)
        I->>DB: Record result entry ID and snapshot digest
        I->>W: worker.recovery_decision
    end
    W->>I: upload tree snapshot
    W->>I: worker.turn_outcome or worker.turn_failed
    I->>E: TurnOutcome or TurnFailed
    E->>DB: record outcome or failure
    E->>WS: durable frames
    I->>W: worker.turn_terminal_recorded
```

Every new LLM turn uses the recovery protocol. Automatic turns do not participate.

Pi stores the validated parameters, presentation and turn identity in the successful outcome tool's result details, outside the model-facing response. If the worker dies before the final session marker, the replacement matches the tool call on its branch and uses the result or its terminal acknowledgement as the result entry. It never reruns validation. Incomplete or conflicting evidence requires intervention.

The completion milestone contains no outcome payload. A replacement worker reads the validated result from the retained Pi session, verifies its start, turn, branch and result entry, then reconciles the snapshot digest. A matching receipt skips retransmission. A missing or conflicting result after completion blocks inference. The server accepts the outcome only after matching the mandatory snapshot. A repeated matching terminal report returns the recorded decision.

The server reserves timed recovery in process history. Workers recheck short waits using the same request ID. For snapshot or terminal waits of at least 20 seconds, the supervisor releases the worker without a cleanup upload. The watchdog wakes the accepted start once the deadline has passed and the released worker has exited. Startup reconciliation restores outstanding waits. Inference waits retain the worker because uncommitted tool and prompt state may still be live. If the server denies an inference retry or correction, the worker reports a failed turn with the latest partial result and continuation guidance. Replacing a worker does not reset the budget. The limits are three snapshot retries, three corrections, three terminal retries and one interrupted inference continuation (three if Pi retries are disabled), with eight additional attempts overall including startup. Stop fences pending acceptance. Resuming persistence opens a new bounded episode for the same accepted turn.

Before acceptance, LLM bootstrap may inspect the retained session tree to produce `preparedStart` without prompting Pi or mutating the tree. After acceptance, `worker.turn_start_accepted` is sent once the durable commit and lock release complete, and execution uses that recorded fork provenance. Tree snapshot upload must succeed before `worker.turn_outcome` / `worker.turn_failed`; upload failures become infrastructure failures. The server rejects [mismatched terminal reports](server-worker-lifecycle.md) without changing the current attempt. Recording errors for a matching report become infrastructure failures and preserve any produced result entry and continuation metadata for Continue and Retry. Session-global Pi events and unknown SDK events are stored as `worker.trace`, not turn-local `pi.*` activity.

## Preparation phase

A process can gate startup on [readiness](../extensions/launchers-and-readiness.md) or arm an external action while it waits.

Before allocation, the server applies model requirements and resolves the profile independently of availability. It then checks cached readiness. Preparation captures the profile and execution options atomically before yielding. Unavailable selections block without failover; an unaccepted start is not an attempt. See [model selection](../admin/models.md#profile-resolution).

After acceptance, the worker runs the turn’s optional deterministic `prepare(ctx)` before evaluating `prompt`. Preparation can call authorized integration tools, read `ctx.scopedSettings`, report progress, and send diagnostics to `worker.trace`. The worker sends its bounded, non-secret JSON result as `turn.prepared`. A prompt callback receives it as `ctx.prepared`.

- The server stores the first valid checkpoint per attempt. A replacement worker reuses the current attempt’s checkpoint. Continue reuses the failed attempt’s checkpoint. Retry and recovery without a checkpoint run preparation again.
- Preparation failures park the owning turn in `error` without prompting Pi.
- With `askQuestions: true`, the optional `resolveAskQuestions(ctx)` predicate runs after preparation. Returning `false` hides `ask_questions` and its prompt guidance.
- `executionPurpose` exposes declared non-secret settings through `ctx.scopedSettings`. The system prompt stays unchanged.

## Mapped LLM turns

A [mapped LLM turn](../extensions/process-sdk.md#mapped-llm-turns) freezes an ordered list in a durable run. Items execute sequentially with separate start and turn records. Workers receive only the active item. The server commits each result with the next item’s start. The final commit applies `forEach.collect` and `forEach.routing`.

The worker checks the outcome schema and optional `validateOutcome` callback before acceptance. Rejections trigger [bounded recovery](../extensions/agent-tools.md#parameter-schemas-and-validation) with feedback. Server checks remain authoritative. `abort_turn({ reason })` bypasses outcome validation and reports `worker.turn_failed` with `llm_error`, preserving Continue and Retry.

## Recorded execution inspection

After acceptance, each Pi model call records an immutable revision containing the effective model, ordered messages, assembled system prompt, appended instructions, managed context files, and available tool definitions (excluding wire provider options and unrecorded workspace files; delivered secrets are redacted).

- Compaction, Continue, and worker replacement preserve earlier revisions.
- Supplied products record their producer and version and mark consumed reads.
- Session entry identities link committed messages to live activity when exposed by Pi; missing historical evidence remains explicitly `not_recorded` or `unavailable` rather than being reconstructed from current definitions.

## Browser rebuild

Process detail uses three HTTP/WS surfaces:

1. `GET /api/processes/:instanceId/ui-snapshot` for authoritative initial and reconnect state.
2. `primary_path.*` frames for live updates.
3. `GET /api/processes/:instanceId/turn-records/:turnRecordId/inspection?section=summary|trace|context|configuration` for expanded inspection.

Event ingestion atomically persists each event, its monotonic sequence, and a compact turn summary (at most 1,024 characters each of recent reasoning and assistant text, current tool status, counts, usage, and `throughEventSequence`, without full tool payloads). Initial page loads read compact summaries rather than replaying full event logs or parsing JSONL trees. Expanded live traces load all recorded activity for the `turnRecordId`, buffer incoming `pi.*` frames during async fetches, and deduplicate by `eventSequence`.
