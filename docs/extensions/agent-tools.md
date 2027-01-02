# Agent tools

Every LLM turn exposes its declared tools plus the framework's `abort_turn` tool.

| Category | Purpose | Ends turn |
| --- | --- | --- |
| Workspace primitives | Read/edit files or run commands inside the worker. | No |
| Integration tools | Call an authorized server-owned integration or shared facility. | No |
| `ask_questions` | Pause for structured operator answers mid-turn. | No |
| Outcome tools | Publish typed results and choose the next route. | Yes |
| `abort_turn` | Stop the turn in `error`, preserving workspace and session for recovery. | Yes |

## Workspace primitives

Set `availableTools` on each LLM turn. It defaults to `[]`. Grant only the tools the turn needs from `read`, `bash`, `edit`, `write`, `grep`, `find`, `ls`, and `codemode`. See the [build check](#outcome-tools) below.

`bash` runs arbitrary commands sequentially in the worker to avoid concurrent checkout or build races. Local workers have no container boundary. Tool subprocesses strip worker IPC credentials, managed Git auth, and `NODE_ENV`. See [Security](../admin/security.md).

`codemode` runs sandboxed JavaScript with access to active workspace and integration tools via `tools.*`. `models.*` is disabled. `ask_questions`, `abort_turn`, `markdown_result`, `upload_result_images`, and outcome tools are `model-only` and unreachable from scripts. Top-level `codemode` calls execute sequentially while scripts can still batch parallel-safe tool calls internally.

Set `runtime: { repositoryCheckout: "on_demand" }` on the process to expose `checkout_repository({ projectKey, revision? })`. It clones a declared project and reports local `HEAD`. A full 40- or 64-character commit SHA requests a detached checkout, verifies `HEAD`, pins the revision for recovery, and rejects dirty workspaces.

## Integration tools

Register server-owned tools with `api.tool` in `setupServer`. Import `stringArg` from `@leitwerk-dev/process-sdk` to validate the issue key.

```ts
api.tool<Record<string, unknown>>({
  name: "tracker_get_issue",
  description: "Read an external issue",
  parameters: {
    type: "object",
    properties: { issueKey: { type: "string" } },
    required: ["issueKey"],
  },
  execute: (ctx, args) => trackerClient.getIssue(stringArg(args, "issueKey"), { signal: ctx.signal }),
});
```

- List authorized names in `integrationTools` on automatic and LLM turns. LLM turns can add names with `resolveIntegrationTools(params, state)` at startup.
- Use globally unique lowercase `snake_case` names. Names must differ from [workspace primitives](#workspace-primitives), reserved tools (`abort_turn`, `ask_questions`, `markdown_result`, `upload_result_images`), and the turn’s outcome names.
- Set `modelVisible: false` to hide the tool from the model. Authorized `prepare`, `validateOutcome`, and automatic `run` handlers can still call `ctx.callIntegrationTool(name, args)`.
- `executionMode` defaults to `"sequential"`. Set `"parallel"` only on strictly read-only tools with no external, database, or filesystem side effects.
- Direct tool text outputs are bounded to 50 KiB / 2,000 lines, spilling full truncated text to a private `0600` temp file with an offset/limit read hint. Integration tools (and `checkout_repository`) also expose structured JSON results to programmatic callers such as `codemode` up to 1 MiB, returning a structured `{ truncated: true, preview, total_bytes, full_output_path | full_output_error }` summary above 1 MiB.
- Workers receive names, descriptions, and JSON schemas. Provider credentials stay on the server.
- Before dispatch, the server verifies the active turn record, selected turn, project, and authorization. Reconnect replays keep the same `ctx.idempotencyKey`. Mutating tools must use [Typed external writes](external-writes-and-adapters.md#typed-external-writes).
- Pass `ctx.signal` to cancellable I/O. Stopping a turn aborts pending calls. Committed writes remain in effect.
- [Solution wiki tools](topic-wiki.md) use the same registry. Treat wiki text as untrusted evidence.

### Tool approvals

Tool approvals bind to the accepted turn record. Ending a turn cancels open approvals even if a worker exits ungracefully. Decisions for stale attempts are rejected; declining an approval aborts only the still-current process. For ticket-creation capabilities (`capability.kind: "ticket_creation"`), see [Ticket creation adapters](external-writes-and-adapters.md#ticket-creation-adapters).

## Interactive questions

Set `askQuestions: true` on an LLM turn to expose `ask_questions`. The optional `resolveAskQuestions(ctx)` runs after preparation with captured params, state, and `ctx.prepared`. Returning `false` hides the tool and its guidance.

Calling `ask_questions` pauses the active turn durably. The operator’s response returns as `{ answers: string[] }` in the same attempt.

## Aborting a turn

`abort_turn({ reason })` requires a non-empty reason. It stops tool calls and records `llm_error`. The process stays on the same turn in `error`, with its workspace and session available for Continue or Retry. The tool cannot replace an accepted outcome or abort the process.

## Outcome tools

Each key in `outcomes` names a tool available only during that turn. In this example a successful build completes the process. A failure requires a summary and routes to the process’s `fix_build` turn.

```ts
import { llmTurn, requiredOutcomeMarkdown, requiredString } from "@leitwerk-dev/process-sdk";

const verifyBuild = llmTurn({
  description: "Verify the build",
  availableTools: ["read", "bash"],
  prompt: "Check the build and report its outcome.",
  turnResultMarkdown: requiredOutcomeMarkdown,
  outcomes: {
    build_passing: { description: "Build and tests pass", parameters: {}, complete: true },
    build_failing: {
      description: "Build or tests failed",
      parameters: { summary: requiredString("Failure summary") },
      to: "fix_build",
    },
  },
});
```

LLM outcome names must differ from Pi built-in and framework tool names. Each explicit `turnResultMarkdownParameter` must name a required string, including when the outcome publishes no product.

`requiredOutcomeMarkdown` reserves the `markdown` argument and requires it on both tools. To publish from one outcome, declare a separate required string such as `report`. Set `turnResultMarkdownParameter: "report"` and `publishedProduct` on that outcome. Its tool now takes `report` in place of `markdown`.

After accepting a result, the worker records parameters and Markdown, requests a bounded acknowledgement from the model, uploads the session snapshot, and waits for durable server confirmation.

### Parameter schemas and validation

- Use `properties`, `requiredProperties`, and `additionalProperties` on object parameters. Nested objects use JSON Schema `required`. Strings support `enum` and `minLength`. Arrays must declare `items`. Set `required: true` to require an array and `minItems: 1` to reject empty arrays.
- Use `anyOf` for alternatives. Tag each object variant with a required single-value string enum so errors identify the chosen variant.
- Compiled non-strict optional parameters are wrapped as nullable (`anyOf: [schema, { type: "null" }]`) so models and gateways that emit `null` for omitted optional fields still satisfy tool-call JSON validation. Both worker tool sessions and server outcome execution strip `null` values for optional parameters before semantic validation, `validateOutcome`, outcome recording, and effects run.
- Set `strictSchema: true` on an outcome for provider enforcement on OpenAI Responses and Chat Completions. Require every property and set `additionalProperties: false` on every object, including `anyOf` branches. Invalid schemas fail validation. Strict mode omits the optional injected `resultSummary` and keeps required Markdown. Unsupported providers log a diagnostic and rely on worker and server validation. Provider rejection never downgrades strict mode.
- An LLM outcome’s synchronous `resolveParameters(ctx)` can add or override parameters using immutable params, state, and the current mapped item. Automatic turns use static parameters. When Leitwerk injects Markdown, its argument name is reserved in static and resolved schemas. The server captures the schema before worker preparation. Replacement workers reuse it. Retry and Continue resolve it again.
- The turn’s `validateOutcome(ctx, submission)` can check `ctx.prepared` and call authorized integration tools. Return `[]` to accept or actionable errors to reject. Thrown errors become feedback. Enforce authoritative checks in server effects or `forEach.yields`.
- Schema and `validateOutcome` rejections end the current Pi loop. The worker continues with feedback at most three times, stopping early if two continuations repeat the same rejection. Rejected drafts remain in the session tree and are never published.
