# Watchers

A **watcher** starts new processes from external events. An **external action** advances an existing process. Source extensions own parsing, presentation, polling, and provider policy; core owns configuration storage, launch admission, and deduplication.

| Responsibility | Owner |
| --- | --- |
| Source schema, parsing, presentation, polling, event selection | Source extension |
| Binding a source to process params and entry turn | Process definition |
| Config storage, launch admission, durable deduplication | Server |

See [External actions](process-sdk.md#external-actions) and [Readiness predicates](launchers-and-readiness.md#readiness-predicates) for routing events into existing processes.

## Define a watcher source

Share one typed `ProcessWatcherSource` between provider adapters and process definitions:

```ts
interface QueueConfig {
  enabled: boolean;
  queue: string;
  pollInterval: string;
}

interface QueueEvent {
  itemId: string;
  summary: string;
}

const queueSource = defineProcessWatcherSource<QueueConfig, QueueEvent>({
  id: "acme.work_queue",
  label: "Work queue",
  parseConfig(raw) {
    const { config, launch } = parseQueueConfig(raw);
    return {
      config,
      enabled: config.enabled,
      launchModelConfig: parseProcessWatcherLaunchModelConfig(launch),
    };
  },
  presentConfig(config) {
    return {
      targetSummary: `Ready work items in the ${config.queue} queue`,
      pollInterval: config.pollInterval,
      details: [{ label: "Queue", value: config.queue }],
    };
  },
});
```

Core keeps watcher YAML opaque until catalog load, then invokes `parseConfig`. Validation errors preserve the `process_configs.<processId>.watchers.<watcherId>` path.

`presentConfig` describes the effective trigger in plain language: source objects, scope, inclusion and exclusion predicates, and replay rules where relevant. Use `details` for read-only settings such as filters or batch limits. For a multiplexed poller, include `schedulerTickMs` as well as `pollInterval`. If friendly scope names need provider I/O, resolve them outside the overview request and publish the enriched presentation with `deps.watcherChecks?.present(watcher, presentation)`.

## Bind to a process

Set `watchers: [incomingWork]` in `defineProcess` for `work_process`. Each watcher maps a source event to launch parameters.

```ts
const incomingWork = {
  id: "incoming_work",
  label: "Incoming work",
  description: "Start work from the queue",
  source: queueSource,
  resolveLaunchConfig: ({ itemId, summary }: QueueEvent) => ({
    processId: "work_process",
    params: { itemId, summary },
    externalId: itemId,
  }),
};
```

Watchers support the same [preparation checks](launchers-and-readiness.md#launch-preparation-checks) as UI launchers.

## Configuration

Operators configure watchers under their process in `leitwerk.yaml`. Every key inside the watcher block belongs to the source extension:

```yaml
process_configs:
  work_process:
    watchers:
      incoming_work:
        enabled: true
        queue: READY
        poll_interval: 30s
```

Sources using `parseProcessWatcherLaunchModelConfig` accept `launch.skills` and model overrides inside the watcher block. Before commit, the server resolves each skill ID to its active revision and pins it; unknown or inactive skills reject launch.

## Poll and admit events

In `setupServer(api, config)`, get the host services with `api.require(coreHostCapabilities.serverSetup)`. Register a poller for each configured watcher. This example uses your queue adapter’s `fetchEligibleEvents` and `acknowledgeSourceEvent` functions.

```ts
const deps = api.require(coreHostCapabilities.serverSetup);
if (Array.isArray(deps)) {
  throw new Error("Expected one server setup capability");
}
const watchers = deps.processWatchers?.listBySource(queueSource) ?? [];

for (const watcher of watchers) {
  const id = `acme.work_queue:${watcher.processId}:${watcher.watcherId}`;
  deps.polling.create({
    id,
    isEnabled: () => watcher.enabled,
    pollInterval: () => watcher.config.pollInterval,
    async pollOnce() {
      const result = emptyPollResult();
      await runProcessWatcherCheck(deps, watcher, result, async (check, pass) => {
        for (const event of await fetchEligibleEvents(watcher.config)) {
          check.matched(event.itemId);
          const key = JSON.stringify([id, watcher.config.queue, event.itemId]);
          const admission = await check.launch(watcher, event, key);
          if (admission.error) pass.errors.push(admission.error);
          if (!admission.process) continue;
          try {
            await acknowledgeSourceEvent(event);
          } catch {
            check.acknowledgementFailed();
            pass.errors.push("Queue acknowledgement failed");
          }
        }
      });
      return result;
    },
  });
}
```

Import `runProcessWatcherCheck` and `emptyPollResult` from `@leitwerk-dev/process-sdk`. Use unique poller IDs. The server starts enabled pollers after extension setup. Timer ticks skip an active pass. If a scheduled `pollOnce` throws or rejects, the server logs the failure once and retries at the next interval. Calling `poll()` on the registration starts a pass or returns the active pass’s result.

On shutdown, the server aborts the optional `AbortSignal` passed to `pollOnce` and waits for the active pass to finish. Pass the signal to cancellable reads and stop starting new work when it fires. A rejection with that signal's `reason` counts as a clean shutdown. Other errors still surface. Keep request timeouts in place during normal polling.

For a shared timer, use `runDueProcessWatcherChecks` from the SDK with the bindings, schedule and discovery callback. It runs one reported pass per enabled, due binding using its configured `pollInterval`. Keep external-action polling outside it.

Report each eligible item before deduplication. `check.launch` tracks new commits separately from matches and replays, including commits followed by startup errors, and returns the result for acknowledgement. If the poller only needs to record the launch in its poll diagnostics, use `check.launchAndRecord` instead. Report caught source failures with `check.sourceFailed(error)` so incomplete match counts are unavailable. Thrown errors and reported pass errors fail only that watcher's check; operator-facing errors must not expose provider payloads or credentials.

Acknowledge or consume an event only once `admission.process` is present, including on replay or after a post-commit startup error. Leave uncommitted events retryable. Route remote acknowledgements through [Typed external writes](external-writes-and-adapters.md#typed-external-writes).

Health precedence is Disabled, Checking, latest completion failed, Overdue, Pending, then Healthy. The overdue threshold is two effective intervals from the latest attempt or polling startup, whichever is later. On a shared timer the effective interval rounds up to a whole scheduler tick. After a temporary storage write failure, the server retries recording the completed check before starting the next one. Lack of telemetry is not success.

A watcher can set `defaultModelProfileId` in the launch config from trusted event data. It overrides the watcher default. Per-turn settings take precedence. Malformed configuration fails parsing. The server retains invalid model choices it can represent and reports diagnostics. It enforces [model policy and availability](../admin/models.md#profile-resolution) at each turn start. An unavailable profile blocks that turn without failover. A committed process keeps its handoff identity and source acknowledgement.

### Deduplication

Pass a stable `idempotencyKey` across retries. A failed launch releases the key if it never committed a process. After a commit, later polls with the same key return the existing process. Watcher launches use the system actor by default.

## External action sources

Use `defineExternalActionSource` to resolve a subscription from process state. Pass `mergedSource` as the `source` of an `externalTurn` transition or an entry in a turn’s `externalActions`.

```ts
const changeMerged = defineExternalActionSource<{ projectKey: string; prNumber: number }>({
  kind: "acme.change_merged",
  label: "Change merged",
  describeEvent: () => ({ summary: "Change merged" }),
});

const mergedSource = changeMerged<Params, State>(({ state }) => ({
  projectKey: "app",
  prNumber: state.prNumber,
}));
```

Core hashes and stores the resolved configuration without interpreting provider fields.

### Restarting a waiting process

To restart a waiting process with updated revision data, call `deps.commands.startProcess(instanceId, turnId, { restart })` supplying `restart.expected` (captured waiting turn, params, and state), `restart.stateJson`, and optional `restart.project` (repository key plus old/new base). The server validates and commits atomically under the process lock. Treat `restart_superseded` as a signal to skip and rediscover; never mutate state directly before starting a turn.

## Subscription generations and observations

External subscriptions (`deps.externalSources`) reflect committed process changes before extension event handlers run. A handler can issue another command for the same process because the server has already released its lock.

To keep queued events separate within a process subscription, use `mergeKey` values that differ after trimming. The server groups `"file"` and `" file "` together. Missing, empty and whitespace-only keys form one group. When a subscription becomes active again, a delivery with its current generation includes the waiting events in that group. A superseded delivery leaves them queued.

When the server takes the process lock, it checks the current waiting turn and its subscriptions again. A concurrent observation can make a queued action available. The server includes events that joined the group before it acquired the lock, then consumes the group and records the transition in one transaction. If a later handler fails, the group stays consumed. Retrying the external action could repeat its effects.

- **Fenced firing:** Pass the captured `generation` from `listArmed` to `fire`. If state changed in the meantime, the server returns `external_source_superseded` without queuing an event or recording a turn.
- **Observations:** Report current external status with `deps.externalSources.observe` using the captured `generation`, an observation (`summary`, credential-free HTTPS `links`, valid `observedAt`, opaque `subject`/`revision`), or `refreshError`. Observations never fire transitions; rejected reports keep the last known facts.
- **Staging state:** An observation may stage codec-validated `state` under the same generation fence without starting a worker. Include any state or project bindings affecting freshness in the source resolver, and omit state writes when unchanged.
- **Event descriptions:** Sources may define pure `describeEvent(event)` returning `{ summary, markdown?, links? }` persisted on consumption; malformed descriptions do not block consumption.

Recheck freshness after provider I/O before observing or firing. Use `createExternalSourcePollReporter`, `createPollSchedule`, and `emptyPollResult` from `@leitwerk-dev/process-sdk` for standard poll reporting.
