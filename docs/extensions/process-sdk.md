# Process SDK

`@leitwerk-dev/process-sdk` defines processes, turns, products, human actions, and extension hooks. Start with [Write your first process](first-process.md) for a runnable package.

Related contracts:

- [Launchers & readiness](launchers-and-readiness.md) — UI launchers, `waitFor`, programmatic admission, progress reports.
- [Agent tools](agent-tools.md) — Workspace primitives, integration tools, approvals, outcome schemas, `abort_turn`.
- [Watchers](watchers.md) — External event sources, polling, deduplication, subscription generations.
- [External writes & adapters](external-writes-and-adapters.md) — Idempotent writes, ticket adapters, repository credentials, maintenance.
- [Scoped settings](scoped-settings.md) — Declaring scopes, fields, discovery, and `executionPurpose`.
- [Solution wikis](topic-wiki.md) — Topic-bound wiki capability, tools, evidence, and revision rules.

## API compatibility

Published declarations mark every exported symbol `@public` (supported API) or `@internal` (implementation API). Both remain importable, callable, and typed. Members inherit their container's classification unless overridden individually, and `@public` signatures must use `@public` supporting types. Re-exports preserve the original tag.

Breaking a `@public` API — including removing its `@public` tag — requires release notes and a minor bump during `0.x` or a major bump from `1.0`. `@internal` APIs carry no compatibility guarantee.

Build declarations and validate classifications and public signature dependencies with:

```sh
leitwerk-dev api:check --workspace PATH
```

## Extension package

Declare source and built entry points in `package.json`:

```json
{
  "name": "@my-org/my-extension",
  "leitwerk": {
    "extension": {
      "source": "./src/index.ts",
      "import": "./dist/index.js"
    }
  }
}
```

Source development loads `source`; production loads `import`. Declare runtime dependencies in `package.json` and build `import` before production startup. Register packages in `extension_loading.sources` (paths resolve from the config file's directory). Extensions may also declare `leitwerk.skills` ([Skill packs](skill-packs.md)), `leitwerk.ui` ([UI renderers](ui-renderers.md)), and `leitwerk.pi` ([Model providers](model-providers.md)).

Export a default `LeitwerkExtensionModule`. Server extensions access host services (`commands`, `launchRuns`, `processWatchers`, `polling`, `externalSources`) through `coreHostCapabilities.serverSetup`:

```ts
import {
  coreHostCapabilities,
  type LeitwerkExtensionModule,
} from "@leitwerk-dev/process-sdk";
import { myProcess } from "./my-process.js";

export default {
  manifest: { id: "my-extension", version: "1.0.0" },
  setupCatalog(api) {
    api.registerProcess(myProcess);
  },
  setupServer(api, _config) {
    const deps = api.require(coreHostCapabilities.serverSetup);
    api.events.on("process_created", ({ instanceId }) => {
      api.logger?.info?.({ instanceId }, "Process created");
    });
    void deps;
  },
} satisfies LeitwerkExtensionModule;
```

## Extension module lifecycle

An extension package exports a default `LeitwerkExtensionModule`:

| Property | Phase | Purpose |
| --- | --- | --- |
| `manifest` | Discovery | Declares a unique `id`, a `version` and optional `requires` / `optional` extension IDs. Two distinct entries with the same ID fail before `setupCatalog` runs. |
| `scopedSettings` | Startup | Declares versioned non-secret settings, scopes, and execution purposes. |
| `modelProviders` | Pre-server | Resolves owner-scoped model providers from `extensions.<id>` before `setupServer`. |
| `setupCatalog(api)` | Catalog | Registers processes (`registerProcess`), tool renderers (`registerToolRenderer`), and catalog capabilities. |
| `setupServer(api, config)` | Server | Registers integration tools (`tool`), event subscribers, capabilities, pollers, and `onStart`/`onStop` hooks. |
| `setupWorker(api, config)` | Worker | Wires optional worker-side capabilities and event hooks. |

Server-owned integrations, credentials, and polling belong in `setupServer`, never in `setupCatalog`. Core owns durable SQLite state, worker supervision, and the application shell; extensions must not access SQLite directly or replace global navigation.

## Process definitions and turns

Use `defineProcess<Params, State>({...})` to type a plain `ExtensionProcessDefinition`. Give the process a unique `id`, declare its `entry`, and key `turns` by durable turn ID. Pass the declaration to `api.registerProcess` in `setupCatalog`. Configuration supplies runtime defaults. Only code defines turns, transitions, actions, and completion policy.

After all catalog hooks return, Leitwerk validates each declaration and compiles its routes, action previews, and handlers once. It reports independent entry, turn, routing, product, happy path, and form errors without running codecs, prompts, or handlers. Treat the declaration as read-only after setup.

### Migrating process declarations

| Before | Declaration |
| --- | --- |
| `flow.process(id)…define()` | `defineProcess({ id, displayName, entry, paramsCodec, stateCodec, initialState, turns })` |
| `process.entryTurnId` and `process.alternateEntryTurnIds` | `process.entry` and `process.alternateEntries` |
| `process.turns.get(id)?.definition` | `process.turns[id]` |
| `flow.llm("draft").description("Draft").buildPrompt(fn).publish("draft").to("review")` | `draft: llmTurn({ description: "Draft", prompt: fn, turnResultMarkdown: requiredAssistantMarkdown, publishedProduct: "draft", turnEnd: { outcome: "draft", to: "review" } })` |
| `.outcomeTool(id, builder)` | Put the tool description, parameters, and route under `outcomes[id]`. Declare how to capture Markdown explicitly. |
| `.state(fn)` | `effect: async input => ({ state: await fn(input) })` |
| `ctx.output?.content` in outcome callbacks | `event.turnResultMarkdown` |
| `.waitFor(predicate)` | `waitFor: predicate` |
| `routeTurnOutcomes(base, routes)` | Put the route on each outcome, for example `outcomes: { done: { ...done, to: "review" } }`. |
| Launcher and watcher registration callbacks | `launchers: [launcher]` and `watchers: [watcher]` |
| UI registration callback | `ui: { leafOutcome }` |
| Expecting `defineProcess` to reject a bad route | Build the catalog or bind the declaration with the [test harness](testing.md). |

Keep existing process, turn, outcome, action, and product IDs when migrating. Use `mergeTurns(draftTurns, reviewTurns)` to reject duplicate turn IDs when composing groups. Use object spread for deliberate overrides. The catalog exposes `CompiledProcess` entries with turn, launcher, and watcher maps keyed by ID.

### Turn kinds

Each factory returns a turn definition. You can also supply a plain definition with its `kind` and all required fields.

| Factory | Execution |
| --- | --- |
| `llmTurn` | Runs optional preparation, then prompts an LLM with authorized tools. |
| `mappedLlmTurn` | Runs one LLM turn per frozen item in sequence, collects the results, then routes once. |
| `automaticTurn` | Runs deterministic TypeScript in a worker. Server operations require integration tools. |
| `humanTurn` | Waits for an operator action or a declared external action. |
| `externalTurn` | Waits for an external source without allocating a worker. |

Let TypeScript infer the type arguments to `llmTurn` from the declaration when using `prepare` or named products. Passing only `<Params, State>` defaults the prepared value to `unknown` and product names to `string`.

Set `happyPath` to the expected sequence of successful turns for navigation. Workflow inspection reads static routes, tools, and products without executing prompts, item selectors, or tool resolvers. A multi-repository process still has one durable instance and one execution tree.

## Products

A product is a named Markdown result. Its name must match `^[a-z][a-z0-9-]*$`. The server stores a reference to the source turn record and replaces that reference on publication.

| Declaration | Contract |
| --- | --- |
| `turnResultMarkdown: requiredAssistantMarkdown` | Capture the final assistant message. |
| `turnResultMarkdown: requiredOutcomeMarkdown` | Require a reserved `markdown` argument on outcome tools. Omit it from `parameters`. |
| `publishedProduct: "plan"` | Publish the captured result as `plan`. |
| `consumedProducts: ["plan"]` | Require nonblank Markdown and expose it as `ctx.input.plan`. |
| `optionalConsumedProducts: ["plan"]` | Expose `ctx.input.plan` when present. |

A turn that publishes a product must capture Markdown on every publishing route. Declare `turnResultMarkdown` on the turn or name a required string parameter on each outcome.

Every consumed product, including an optional one, needs a publisher in the same process. To publish from just one outcome, put `publishedProduct` and `turnResultMarkdownParameter` on that outcome and declare the named parameter as a required string. See [Outcome tools](agent-tools.md#outcome-tools).

## Human turns and external actions

A human turn must declare at least one operator action. Set each action's `acceptanceState` to `"accepted"`, `"requires_changes"`, or `"neutral"`. The route independently selects the next turn or terminal state.

```ts
const review = humanTurn({
  description: "Review the draft",
  reviewProduct: "draft",
  actions: {
    accept: { label: "Accept", acceptanceState: "accepted", complete: true },
    revise: {
      label: "Request revision",
      acceptanceState: "requires_changes",
      form: {
        id: "revision",
        title: "Revision instructions",
        fields: [{
          id: "message", label: "Instructions", kind: "textarea",
          primaryPrompt: true, required: true, publish: true,
        }],
      },
      to: "draft",
    },
  },
});
```

The form fields `primaryPrompt` and `publish` in this example are internal APIs. Their behavior can change between releases.

Leitwerk supplies Retry and Continue. Explicit retry requests belong to operator channels. Watchers can report [eligibility for automatic recovery](#automatic-recovery).

### External actions

Add `externalActions` to a human turn or a waiting worker turn. Each key must match the action's `id`.

```ts
const externalActions = {
  change_merged: {
    id: "change_merged",
    source: codeHostExternal.changeMerged({ projectKey: "app" }),
    label: "Merge request merged",
    complete: true,
  },
};
```

Actions arm only while the process durably waits, including during readiness checks. Use `when({ params, state, process, projects })` to gate arming and UI visibility. LLM turns with external actions require `waitFor`. An automatic outcome can stay on the selected turn by omitting the target and returning `{ processPatch: { lifecycleStatus: "waiting" } }` from its effect. See [Readiness predicates](launchers-and-readiness.md#readiness-predicates).

## Worker turns

Use `waitFor` to check readiness before worker allocation. Declare `modelRequirements` on the process or an LLM turn to restrict profiles, capabilities, and labels. Operator requirements can only narrow those choices. Empty profile allowlists, empty `any_of` clauses, and requirements on non-LLM turns are invalid. See [model policy](../admin/models.md#classification-and-requirements).

An LLM turn may declare `errorActions` to expose operator recovery actions while parked in `lifecycleStatus: "error"`. Each entry uses the same label, description, `acceptanceState`, routing, and `effect` fields as a human turn action, without `form`, `externalTriggers`, or `schedulable`. These actions are visible only during `error` and are never schedulable. Moving out of `error` via an error action clears persisted retry and continuation metadata (including `failedTurnRecovery`).

### LLM branch and context modes

`llmTurn` defaults to `branchType: "primary"`, `context: "fresh"`, and no built-in tools. Set `availableTools` for Pi tools and `integrationTools` for server-owned tools.

| Goal | Declaration |
| --- | --- |
| Start with fresh seeded context | `context: "fresh_seeded"` |
| Retain prior conversation | `context: "full"` |
| Continue from the primary leaf | `startFrom: { kind: "semantic_ref", ref: "currentPrimaryPathLeaf", fallback: { kind: "current_leaf" } }` |
| Review on a side branch from the session root | `branchType: "root_branch", context: "full"` |
| Start from a product's branch | `startFrom: { kind: "product_ref", productName: "plan", fallback: { kind: "session_root" } }` |

Side branches restore the primary leaf by default. Set `restorePrimaryLeafAfterTurn` to override this behavior.

### LLM turn preparation and questions

`prepare` runs after worker acceptance and before prompting. Its result supplies `ctx.prepared` to `prompt`, `resolveAskQuestions`, and `validateOutcome`. Let TypeScript infer the prepared value from the return type.

```ts
const analyze = llmTurn({
  description: "Analyze a snapshot",
  integrationTools: ["download_snapshot"],
  async prepare(ctx) {
    await ctx.callIntegrationTool("download_snapshot", { instanceId: ctx.process.id });
    return { instructions: "Inspect the downloaded snapshot." };
  },
  prompt: ({ prepared }) => prepared.instructions,
  turnResultMarkdown: requiredAssistantMarkdown,
  publishedProduct: "analysis",
  turnEnd: { outcome: "analyzed", to: "review" },
});
```

Preparation can read immutable `ctx.scopedSettings`, call authorized integration tools, replace operator progress with `ctx.reportProgress`, and append non-secret diagnostics with `ctx.reportDiagnostic`. Return non-secret JSON data up to 64 KiB. Failure ends the attempt before prompting. Retry repeats preparation. Continue and worker replacement reuse the saved checkpoint when available. Keep writes idempotent.

Set `askQuestions: true` to enable the durable `ask_questions` tool. An optional `resolveAskQuestions(ctx)` predicate runs after preparation. Returning `false` omits the tool and its guidance.

### Outcome effects and state routing

Use `turnEnd: { outcome, to }` for one fixed result or `outcomes` for named choices. Declare exactly one of these. A static route selects `to`, `complete: true`, or `lifecycleStatus: "completed" | "aborted"`. An outcome without a target keeps the current turn selected.

The declared outcome route still applies when a handler reselects its active turn. Routing back to the same worker turn normally starts a new execution. To wait for an external action first, return `{ processPatch: { lifecycleStatus: "waiting" } }` from the outcome effect. The server honors this wait for both static and branch routes without reserving another worker start.

An outcome's `effect({ ctx, event })` can return a new `state`, a `processPatch`, or `queueInput`. For a state-dependent route, supply `branches` and `choose` together. The server applies the effect before choosing a branch and persists the resulting state and route together.

```ts
const decide = llmTurn<Params, State>({
  description: "Save a proposal",
  prompt: "Submit the proposed change.",
  turnResultMarkdown: requiredOutcomeMarkdown,
  outcomes: {
    proposed: {
      description: "Save the proposal",
      parameters: { title: requiredString("Proposal title") },
      effect: ({ ctx, event }) => ({
        state: { ...ctx.state, title: String(event.params.title) },
      }),
      branches: {
        approval: { to: "review", label: "Approval required" },
        bypass: { to: "implement", label: "Skip plan approval" },
      },
      choose: ({ ctx }) => ctx.state.skipApproval ? "bypass" : "approval",
    },
  },
});
```

### Automatic turns

An automatic turn's `run` returns `{ outcome, params?, markdown?, resultSummary? }`. Declare every possible outcome. Use `ctx.repo.get(key)` for a required project, `ctx.repo.optional(key)` for an optional one, and `ctx.repo.all()` to list projects. Each lookup supplies `fsPath`, `baseBranch`, and `workBranch`.

```ts
const publish = automaticTurn({
  description: "Open a pull request",
  integrationTools: ["forge_create_pr"],
  async run(ctx) {
    await ctx.callIntegrationTool("forge_create_pr", {
      projectKey: "app",
      branch: ctx.repo.get("app").workBranch,
    });
    return { outcome: "published", resultSummary: "Opened pull request" };
  },
  turnEnd: { outcome: "published", complete: true },
});
```

### External turns

Use `externalTurn({ description: "Wait for CI", routes: [{ source: ciPassedSource, to: "deliver" }] })`. Each route declares one source and one static target. Its optional `effect` receives the process snapshot, `event`, and `input`. See [External action sources](watchers.md#external-action-sources).

### Runtime capabilities and storage sizing

Declare worker requirements under `runtime` on the process.

| Option | Behavior |
| --- | --- |
| `repositoryCheckout` | `"eager"` clones all projects at bootstrap by default. `"on_demand"` exposes `checkout_repository`. `"none"` keeps server bindings without clones or a checkout tool. |
| `repositorySubmodules` | `"best_effort"` initializes submodules before handing over a checkout. After switching revisions, call `prepareRepositorySubmodules` and surface any warning. |
| `developmentTools` | `true` runs `mise install` at each repository root before readiness. Defaults to `false`. |
| `docker` | `true` requires runner support through `local_worker.allow_host_docker`, `docker.private_daemon.isolation`, or `kubernetes.docker`. Launch rejects unavailable runners before creation. Defaults to `false`. |

Use `piConfig.appendSystemPromptTemplate` to append Mustache-rendered instructions to the base system prompt. `piConfig.sessionCwdTemplate` sets the Pi session working directory, which defaults to the workspace root.

For Kubernetes, `resolveStorageSize({ params, projects })` must synchronously return a positive quantity such as `128Mi` or `1Gi`, or `undefined` for the global default. Keep the resolver free of side effects. An explicit `process_configs.<id>.storage_size` bypasses it. Local and Docker runners ignore it. Existing volumes are never resized. See [Configuration](../admin/configuration.md).

## Mapped LLM turns

`mappedLlmTurn` represents a batch as one graph node. Each frozen item gets its own turn record, Chronicle card, and rail row.

```ts
const investigate = mappedLlmTurn<Params, State, Candidate, InvestigationResult>({
  description: "Investigate one candidate",
  executionPurpose: "candidate_investigation",
  optionalConsumedProducts: ["plan"],
  prompt: ({ item, input }) => [item.service, item.pattern, input.plan].join("\n"),
  turnResultMarkdown: requiredOutcomeMarkdown,
  outcomes: {
    classified: {
      description: "Classify the candidate",
      parameters: { summary: requiredString("Explain the classification") },
    },
  },
  forEach: {
    items: ({ state }) => state.candidates,
    itemCodec: candidateCodec,
    resultCodec: investigationResultCodec,
    key: ({ item }) => item.id,
    label: ({ item }) => item.service,
    stateAfterSnapshot: ({ state }) => ({ ...state, candidates: [] }),
    yields: {
      classified: ({ ctx, event }) => validateResult(ctx.item, event.params),
    },
    collect: ({ state }, results) => ({ ...state, dispositions: [...results] }),
    routing: {
      kind: "branches",
      branches: { review: "check_writing", done: "deliver" },
      choose: ({ state }) => state.dispositions.some(needsReview) ? "review" : "done",
    },
  },
});
```

1. On entry, the server evaluates `items` once and parses up to 500 items with `itemCodec`. Keys must be unique and nonempty. Keys and plain-text labels are limited to 200 characters each. Labels default to keys. `stateAfterSnapshot` can clear the source list in the same transaction.
2. The worker receives the current `item`, `itemKey`, `itemLabel`, zero-based `itemIndex`, and `itemCount`. Each item resolves its model independently. Preparation and prompts can use the typed item.
3. Each outcome needs a matching function in `forEach.yields`. It returns a value checked by `resultCodec` on the server. Throw `SafeOutcomePlanningError(code, message)` to reject an invalid result. Item outcomes cannot route, change state, or publish a product. Leaf-outcome capture receives `mappedResult` on acceptance.
4. `collect` receives results in frozen order and returns the next state. Use `routing: { kind: "static", to: "review" }`, a static terminal `lifecycleStatus`, or branches as above. An empty list collects immediately without allocating a worker.

Retry and Continue resume the failed item without repeating finished items. Re-entering the turn freezes a new list. See [Agent tools](agent-tools.md#outcome-tools) for `validateOutcome`, contextual `resolveParameters`, nested `anyOf`, and `strictSchema`.

## Server extension events

Server extensions subscribe to lifecycle events via `api.events.on(name, handler)` in `setupServer`. Events emitted during a process mutation are deferred until the process lock is released, so handlers never deadlock with `ProcessEngine`.

| Event (`ServerExtensionEventMap`) | Key payload fields |
| --- | --- |
| `process_created` | `instanceId`, `process`, `projects`, `launcherId?` |
| `process_updated` | `instanceId`, `process`, `changedFields` |
| `turn_started` | `instanceId`, `turnRecord` |
| `turn_outcome` | `instanceId`, `turnRecordId`, `turnId`, `outcome`, `params`, `turnResultMarkdown?` |
| `turn_failed` | `instanceId`, `turnRecord`, `errorSummary`, `errorClass?` |
| `leaf_outcome_captured` | `instanceId`, `snapshot` |
| `question_requested` | `instanceId`, `request` |
| `review_requested` | `instanceId`, `changedProjects`, `workerId?` |
| `plan_saved`, `plan_approved`, `plan_revision_requested`, `review_completed` | Domain-specific plan/review payloads for coding workflows |

Mutate processes from event handlers via `deps.commands` or `deps.launchRuns` (from `api.require(coreHostCapabilities.serverSetup)`); never write to SQLite directly.

## Automatic recovery

Server setup no longer exposes `retryProcess` or `retryStartupAutomatically`. In `setupServer`, obtain `deps` from `api.require(coreHostCapabilities.serverSetup)`. Use the optional `deps.recoveryEligibility` API to tell the server whether the work still applies. The server decides when and how often to retry.

| Method | When to use it |
| --- | --- |
| `register(processId, check)` | Register a read-only async check when the server can query your integration on demand. The server passes the current `ProcessInstance` before retrying startup, resuming inference, requesting a correction or accepting a recovered outcome. |
| `observe(instanceId, startId, { observation })` | Use a poller's fresh evidence for one [startup recovery check](launchers-and-readiness.md#automatic-startup-recovery). Pass the `instanceId` and `startRecordId` from `deps.listCurrentStartupFailures?.(processId)`. Observations apply only to unaccepted starts. |

A registered check takes precedence over observations. Return `true` only if the work still applies. Returning `false` or throwing blocks that recovery decision.

For `observe`, set `observation.expected` to the unmodified process snapshot captured before reading the external source. The server rejects stale snapshots. Each report expires within 60 seconds. Set `observation.expiresAt` to an earlier exclusive deadline in Unix milliseconds if needed. Read the source again before submitting another report.

## Built-in extensions

These first-party extensions ship in the repository and load through the same `extension_loading.sources` contract as external packages. Each owns its configuration schema and process behavior in its package README.

### Showcase & examples

| Extension | Purpose |
| --- | --- |
| [showcase-processes](../../extensions/showcase-processes/README.md) | Poem Creator process, filesystem watcher, and custom leaf-outcome renderer. |
| [example-processes](../../extensions/example-processes/README.md) | Single Prompt, Done Tool, External Complete, and Kubernetes smoke processes. |
| [process-analysis](../../extensions/process-analysis/README.md) | Read-only analysis launcher for inspecting an existing process. |

### Core capabilities & skills

| Extension | Purpose |
| --- | --- |
| [models](../../extensions/models/README.md) | Standard Pi API-key providers and config-defined custom gateways. |
| [skills](../../extensions/skills/README.md) | Extension-bundled skills automatically available to workers. |
| [mattpocock-skills](../../extensions/mattpocock-skills/README.md) | Selectable skill pack built from pinned upstream skills and patches. |
| [coding](../../extensions/coding/README.md) | Shared repository-change turn graph, commit-message rules, and branch finalization. |
| [git-ssh](../../extensions/git-ssh/README.md) | Pinned SSH key and `known_hosts` repository credential profiles. |
| [ticket-creation](../../extensions/ticket-creation/README.md) | Derived draft ticket process, destination snapshots, and approval flow. |
| [telegram](../../extensions/telegram/README.md) | Telegram forum-topic bridge for process interaction. |

### Provider integrations & workflows

| Extension | Purpose |
| --- | --- |
| [github](../../extensions/github/README.md) | GitHub issues, pull requests, watchers, and external actions. |
| [github-repo-change](../../extensions/github-repo-change/README.md) | GitHub issue and UI-launched repository changes with pull-request delivery. |
| [gitlab](../../extensions/gitlab/README.md) | GitLab issues, merge requests, watchers, external actions, and MR maintenance. |
| [gitlab-repo-change](../../extensions/gitlab-repo-change/README.md) | GitLab issue and UI-launched repository changes with merge-request delivery. |
| [forgejo](../../extensions/forgejo/README.md) | Forgejo issues, pull requests, watchers, and external actions. |
| [forgejo-repo-change](../../extensions/forgejo-repo-change/README.md) | Forgejo issue and UI-launched repository changes with pull-request delivery. |
| [woodpecker](../../extensions/woodpecker/README.md) | Woodpecker CI profiles and pipeline integration tools. |
| [jira](../../extensions/jira/README.md) | Jira Data Center issue integration, watchers, and scoped project settings. |
| [jira-gitlab-change](../../extensions/jira-gitlab-change/README.md) | Multi-component Jira and GitLab delivery workflow. |
| [jira-issue-split](../../extensions/jira-issue-split/README.md) | Split Jira epics or issues into scoped child tickets per repository. |
