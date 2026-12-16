# Development sandbox harness

`@leitwerk-dev/dev-sandbox` runs the application with an explicit
`SandboxCompositionFactory`. It imports no extensions. The factory receives paths,
scripted/real mode, UI/backend origins, and the selected model profile. It supplies
the catalog, process configuration, named launch configurations, scripted Pi
factory, initialization, controls, polling and cleanup. Adapters own their storage
and scenario counters; construct them from `SandboxInput` rather than ambient
credentials. Keep local adapter factories and seeds in an extension's `/testing`
export. Use `StubToolCallScriptResolver`,
`StubPiTreeHandleFactory({ recordSessionTrace: true })`, and ordinary callbacks.

A composition wraps the production catalog; it is not a second process
implementation. Scenarios that exercise a production process should set `launcherId`
to its existing launcher. Add `withSandboxLaunchers` only for an intentional local
launcher. Put tests using the same factory under a manifest `test_roots` directory
and start them with `startSandboxHarness(factory)` for ephemeral ports and disposable
storage.

`withSandboxLaunchers` adds a `sandbox.<name>` UI launcher for each scenario with a
`launch` callback. Use it only in a development composition; SDK definition identity
and turn semantics are retained. The process's own launchers remain available unless
`{ ownLaunchers: "replace" }` hides them. Repeated calls replace earlier scenarios.
The name identifies the launcher. Set `title` in the launch configuration to give
the resulting process a task name. A blank or omitted title uses `Local: <name>`.
A scenario may instead set `launcherId` to use an existing launcher.

`POST /__local/scenarios` accepts `{ name, requestId, input? }` and admits the launch
through `/api/launchers/.../launch-runs` with `requestId` as its idempotency key.
Optional `prepareLaunch(requestId, input, existingLaunch)` seeds adapters and returns
launcher input. If the scenario moved to a shared launcher, its earlier
`sandbox.<name>` IDs still replay. IDs from other launchers return HTTP 409.
For the same launcher, `existingLaunch` lets a scenario detect a previous admission,
including one from the UI. Its durable writes must be idempotent. Throw
`SandboxControlError(status, message)` to reject a request. Startup delays belong to
scenario registrations. Controls may emit local events and invoke `/__local/poll`;
they must not assign process lifecycle state.

HTTP 202 confirms admission. Read `GET /api/launch-runs/{launchRunId}` to check
preparation and process creation. Keep local script choices associated with
the request across restarts. Let the launcher set external IDs, repository
bindings and branch names.

In scripted mode, use `scriptedSandboxModel` with the profile configured by
`sandboxConfig`. `readSandboxSettings(input, name)` reads local composition settings,
such as webhooks, from
`<workspace>/.leitwerk/sandbox/<name>.yaml`. The file must have mode `0600`. Reset
retains it, and preflight reads the same file.

`sandboxConfig(input)` builds isolated defaults for launchers and tests.
`createSandboxApp(config, input, factory)` applies the composition's process
configuration. It returns the application context, polling, and an idempotent
`stop()` that closes workers, the application and the composition. Register a
composition-owned page at `/__local`. `/__local/state` contains `mode`,
scenario descriptions, processes and configured URLs alongside composition-owned
state. Register scenarios for the selected mode and advertise controls alongside
the routes that implement them. Provider state alone does not imply a control
is available.
Controls accept only same-origin browser requests. Listeners use `127.0.0.1`.

Use `startSandboxHarness(factory)` from `@leitwerk-dev/dev-sandbox/testing` to test a
scripted composition with an ephemeral port and disposable storage.
The listener binds after the factory runs. Read `input.urls.backend` when
creating browser links. A restart can bind a different port. Keep installation
identities and repository aliases stable across listener changes.

Use `leitwerk-dev sandbox` with installed packages, or call the `/launcher` export
with `{ publicRoot, workspaceRoot, compositionEntry }` from a source checkout.
The entry default-exports its factory. Reset storage before switching compositions.
Both lanes reload configuration and support custom backend/preflight entries.
`/preflight` uses disposable storage and never starts background services.

Storage lives at `<workspace>/.leitwerk/sandbox/{scripted,real}`. `/storage` exports
the confined reset operation. It verifies supervisor identity, retains storage on
shutdown failure, rejects symlinked storage, and keeps the sibling `model.json`.
The launcher passes an allowlisted environment: isolated home/configuration, local
Git identity and file-only Git transport. Ambient provider, Pi, SSH and Node
overrides are excluded. This is a development environment, not a security boundary
for hostile compositions or repository code.

Scripted mode substitutes Pi and bypasses only Docker preflight. Real mode uses
the ordinary Pi SDK and preserves process runtime requirements. Supply dedicated
`model.json` credentials with mode `0600`, containing `default_model_profile` (an ID in `model_profiles`), `model_profiles`, and
`providers` (the models extension configuration). Production credentials are never
read. Ports default to UI `5173` and backend `18082`; use `--ui-port` and
`--backend-port` to choose strict alternative ports.

Scripted mode exposes `sandbox` and `sandbox-alternate` profiles backed by the same
scripted provider. Use them to exercise instance model editing and inheritance
without real model credentials.
