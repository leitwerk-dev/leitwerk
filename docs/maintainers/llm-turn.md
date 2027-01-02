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

    W->>I: upload tree snapshot
    W->>I: worker.turn_outcome or worker.turn_failed
    I->>E: TurnOutcome or TurnFailed
    E->>DB: record outcome or failure
    E->>WS: durable frames
    I->>W: worker.turn_terminal_recorded
```

Before acceptance, LLM bootstrap may inspect the retained session tree to produce `preparedStart` without prompting Pi or mutating the tree. The server verifies the worker’s receipt against the reservation. Acceptance creates the attempt. The server sends `worker.turn_start_accepted` after the durable commit and lock release. Replaying the acknowledgement keeps that attempt.

The current `TurnStartRecord` owns the recovery instructions. Retry starts at the failed attempt’s recorded fork, including a root fork when the entry ID is null. Continue uses the saved entry, prompt and primary leaf on its reservation. Startup retry carries the same instructions forward. A newly selected turn uses its own context policy. The process’s failure metadata tells clients whether they can offer Continue.

A replacement worker reuses the accepting lease’s tree plan. Before the prompt exists, the worker can position the tree at the recorded fork. Once the prompt exists, the worker checks its start ID, purpose, content and ancestry and resumes from the retained leaf. It preserves any later inputs and tool results.

For a turn prompted by targeted action inputs, the last input identifies the prompt. At acceptance the server records the ordered input IDs for that turn. A replacement checks already acknowledged inputs against the retained branch without delivering them again. If acknowledged content is missing, changed, or on another branch, recovery reports an infrastructure failure. The server accepts an input acknowledgement only for the matching process, input ID and sequence.

Tree snapshot upload must succeed before `worker.turn_outcome` or `worker.turn_failed`. Upload failures become infrastructure failures. The server rejects [mismatched terminal reports](server-worker-lifecycle.md) without changing the current attempt. Recording errors for a matching report become infrastructure failures and preserve any produced result entry and continuation eligibility. Session-global Pi events and unknown SDK events are stored as `worker.trace`.

## Preparation phase

A process can gate startup on [readiness](../extensions/launchers-and-readiness.md) or arm an external action while it waits.

Before allocation, the server applies model requirements and resolves the profile independently of availability. It then checks cached readiness. Preparation captures the profile and execution options atomically before yielding. Unavailable selections block without failover; an unaccepted start is not an attempt. See [model selection](../admin/models.md#profile-resolution).

After acceptance, the worker runs the turn’s optional deterministic `prepare(ctx)` before evaluating `prompt`. Preparation can call authorized integration tools, read `ctx.scopedSettings`, report progress, and send diagnostics to `worker.trace`. The worker sends its bounded, non-secret JSON result as `turn.prepared`. A prompt callback receives it as `ctx.prepared`.

- The server stores the first valid checkpoint per attempt. A JSON `null` is a valid checkpoint. If a Continue attempt has no checkpoint of its own, the server follows consecutive failed Continue parents until it finds one. Each link must match the instance, turn, mapped item and accepted attempt. Missing links and cycles fail recovery.
- Worker dispatch, outcome handlers and mapped item yields use the same checkpoint. A replacement worker reuses it with the original source record ID. No worker repeats preparation or emits a new `turn.prepared` for inherited data. Retry, ordinary selection and recovery without a checkpoint run preparation again.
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

Process detail rebuilds from HTTP snapshots and live frames.

1. `GET /api/processes/:instanceId/ui-snapshot` for authoritative initial and reconnect state.
2. `primary_path.*` frames for live updates.
3. `GET /api/processes/:instanceId/turn-records/:turnRecordId/inspection?section=summary|trace|context|configuration` for expanded inspection.
4. `GET /api/processes/:instanceId/history?beforeTurnRecordId=…` for earlier Chronicle pages.
5. `GET /api/processes/:instanceId/context-map` for process-wide lineage when the initial page contains a partial tree.

Event ingestion atomically persists each event, its monotonic sequence, and a compact turn summary (at most 1,024 characters each of recent reasoning and assistant text, current tool status, counts, usage, and `throughEventSequence`, without full tool payloads). Initial page loads read compact summaries rather than replaying full event logs or parsing JSONL trees. Expanded live traces load all recorded activity for the `turnRecordId`, buffer incoming `pi.*` frames during async fetches, and deduplicate by `eventSequence`.
