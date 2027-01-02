# Development compositions

A composition connects an extension workspace, runtime configuration, and optional external test roots without changing core production behavior or the public publish set. For external extension development without a core checkout, see [Development setup](../extensions/development-setup.md).

## Core-maintainer compositions

A core checkout can run dev and full validation against a sibling extension workspace:

```text
checkout/
├── leitwerk/
└── my-extensions/
    ├── package.json
    ├── package-lock.json
    ├── leitwerk.composition.yaml
    ├── leitwerk.yaml
    ├── packages/
    ├── extensions/
    └── tests/
```

Manifest schema (`leitwerk.composition.yaml`):

```yaml
version: 1
leitwerk:
  root: ../leitwerk
workspace_root: .
runtime_config: ./leitwerk.yaml
extensions:
  - ./extensions/example
test_roots:
  - ./tests
sandboxes:
  example: ./sandbox/example/composition.ts
```

- Paths resolve relative to the manifest; `workspace_root` defaults to its directory and `runtime_config` is required.
- `leitwerk.root`, when set, must match the executing core checkout.
- `test_roots` contribute integration, E2E, UI integration, and `*.browser.test.ts` suites.

Run composed commands from the core checkout:

```sh
npm run dev -- --composition=../my-extensions/leitwerk.composition.yaml
npm run test:full -- --composition=../my-extensions/leitwerk.composition.yaml
```

Without `--composition`, core commands validate only the public repository. Composed packages are excluded from public releases and license staging.

### Reload and hooks

- Source dev watches configured extension and workspace packages. Runtime changes preflight before swapping the backend, using an SQLite snapshot and disposable workspace, tree, and Pi directories. Configured storage is untouched, and failed preflight leaves the healthy backend running. Config or manifest changes restart the session; retry failed turns manually after reload.
- Run `leitwerk-dev bundle:check DIRECTORY --config FILE` to boot-check a bundle with external configuration, disposable storage, and background services stopped.
- Extension workspaces may define `leitwerk:before-test` and `leitwerk:after-typecheck` package hooks; see `packages/dev-tools/README.md`.

## Remote development sessions

The [development Pod](../admin/remote-development.md) runs `leitwerk-dev dev:upload` and `leitwerk-dev dev:runtime`. The uploader owns the writable revision cache. The launcher owns the application process, operator configuration and state. They communicate over a private Unix socket. A server crash leaves the upload endpoint available. The normal Leitwerk API has no deployment routes.

Run `npm run dev:test` in this checkout to build local core with the extension sources in `leitwerk.yaml.example`. The default composition lives at `deploy/kubernetes/dev/leitwerk.composition.yaml`. Pass `-- --composition PATH` to select another manifest. In an [extension workspace](../extensions/development-setup.md#use-a-prepared-test-workspace), the same command follows the workspace's core selection.

### Revision contents

The client freezes built files in memory. Released mode uses the image's `@leitwerk-dev` packages. Local mode takes the compiled server, migrations, worker, UI, selected built-ins and reachable core packages from the checkout it built, even when the extension workspace has its own installation. The launcher passes its validated configuration to each child over private IPC. Package names resolve from the revision first. See [testing an installed extension fix](../extensions/development-setup.md#test-a-fix-for-an-installed-extension).

The local and remote development commands build and watch all npm workspaces under `workspace_root` plus editable packages listed in `extensions`. An unselected workspace extension builds locally and stays out of the upload unless a selected source depends on it. Turbo builds the core workspaces. The client builds other projects separately, even inside the checkout, and type-checks them even if their builds only transpile. Optional workspace dependencies build before their consumers when present. The client skips build scripts for installed packages.

For `extension_loading.sources`, use a package name, package directory, `package.json` or the declared extension entry. Paths can be relative to the runtime configuration, absolute, `~/` paths or `file:` URLs. An upload selects a package by name, so it cannot substitute a different entry file.

Workspace packages and selected extensions contribute runtime metadata, `dist/` and declared Pi resources and skills. An extension keeps this layout even if another source lists it as a dependency first. The bundle and remote exporters resolve dependencies from the package that declares them, including required peers and installed optional dependencies. A missing required dependency fails the export. Deduplicate conflicting installations before packaging. In local mode, a portable dependency must match the installed version used by core if both resolve the same package. The Pod never installs dependencies.

Portable dependencies use the files selected by npm with lifecycle scripts disabled, including runtime JavaScript and JSON published under `src/`. The exporter omits dotfiles, TypeScript, source maps and local configuration. Keep secrets out of build output and declared resources.

The version 1 manifest contains `base`, `mode`, ordered `sources` and a list of `files`. Each file declares a relative `node_modules/<package>/…` path, byte size, mode (0644 or 0755) and lowercase SHA-256 digest. The revision is the SHA-256 of the validated JSON with files sorted by path. Source order matters. Limits are 2 MiB of metadata, 8,192 files, 64 MiB per file and 256 MiB total. Files with conflicting paths, traversal, links or unsupported modes fail validation.

### Private upload API

Send the session grant in `Authorization: Bearer …` over HTTPS. Only loopback permits HTTP for tests. The client refuses redirects. All responses are JSON.

| Request | Contract |
| --- | --- |
| `GET /v1/session` | Read the target, UI URL, default profile, base, grant expiry, active and previous revisions and current generation. |
| `POST /v1/uploads` | Submit the manifest. HTTP 201 gives the upload `id`, `revision`, `expectedGeneration` and `missing` hashes. |
| `PUT /v1/uploads/{id}/blobs/{sha256}` | Send one declared file as raw bytes with `Content-Length`. The uploader verifies length and digest before caching. Repeated PUTs are safe until check seals the upload. |
| `GET /v1/uploads/{id}` | Read phase, missing hashes and filtered errors. Resume by sending only missing files. |
| `POST /v1/uploads/{id}/check` | Seal a complete transfer, assemble and verify the revision, then preflight it. |
| `POST /v1/uploads/{id}/activate` | Supply `revision` and `expectedGeneration` from the checked upload. A stale generation returns HTTP 409. |
| `POST /v1/session/stop` | Supply the owned `expectedGeneration` to stop an idle server. Busy returns HTTP 423. |

Check and activate return HTTP 202. Poll the upload until `checking` or `activating` finishes. A busy activation returns to `checked` with an error so it can be retried. After a lost response, read status before retrying. An upload becomes `superseded` if another activation replaces its generation, even when a later watcher deploys identical bytes. Only stop a generation your watcher activated or recovered.

When the connection returns, the watcher looks up its original upload ID before sending another revision or stopping the server. Abandoned uploads expire after 30 minutes. If the record is gone, the watcher leaves the server running. The cache keeps the active and previous trees and builds one candidate at a time. Checked uploads share verified file contents until expiry or a generation change. A renamed file can reuse cached bytes. Omitting a path removes it from the next tree.

### Reload and recovery

Only disposable children import a revision. The check child boots the candidate on temporary storage with a backup of the existing SQLite database, if any. It verifies HTTP health with background services stopped. The launcher removes the temporary directory even if the child times out. A failed import, registration or schema check leaves the previous server and its worker files untouched.

At activation the serving child briefly blocks new browser requests. It declines the pause if mutations, pollers, launches, processes, leases or session transfers are busy. Login callbacks and HTTP writes count even after a client disconnects. The child tracks post-commit handlers and integration tools independently of the process lock.

The watcher retries busy requests until the next edit. It still checks the outcome of requests already sent so it knows which generation it can stop. If a pause times out, the launcher cancels it. The serving child resumes polling and accepts requests again. A late reply cannot authorize a subsequent restart.

When idle, the launcher stops the old process, starts the checked revision on the same storage and waits for `/api/ready` and the UI listener. This causes a short interruption. A startup failure triggers a fresh compatibility check of the previous revision against the current database before recovery. No database or external write is rolled back. If recovery fails, the launcher leaves the session stopped.

Preflight cannot exercise a new worker or every turn. Start a fresh process after applying a change. Check turn failures and external writes before explicitly retrying. Filtered status reports the failed stage, exception class and location in an uploaded file when available. Application output, host paths and stacks stay out of the upload protocol.

## Source sandboxes

`npm run dev:sandbox` runs the public source sandbox without provider credentials (`sandbox/README.md`). Custom compositions implement `SandboxCompositionFactory` from `@leitwerk-dev/dev-sandbox` (`packages/dev-sandbox/README.md`) to supply catalogs, scripted Pi behavior, controls, and provider fixtures without placing extension code in `packages/`.

In an extension workspace, declare the sandbox factory and its test directory in the workspace manifest:

```yaml
test_roots:
  - ./sandbox
sandboxes:
  example: ./sandbox/composition.ts
```

Run `leitwerk-dev sandbox` to start the only declared sandbox or pass `--sandbox=NAME` to choose among several. Launcher options such as `--llm=real` and `reset` pass through. Press Ctrl-C to stop it. The sandbox runs from installed packages in release mode; selecting local core uses the source supervisor and built-in source scenarios. Keep local settings in `.leitwerk/sandbox/<name>.yaml` and use a released `@leitwerk-dev/dev-sandbox` matching the other `@leitwerk-dev/*` pins.

## Keeping a sandbox in sync

When a workflow changes, update the owning contract, affected scenarios and
operator guidance together. Identify the last human decision before each
external write. Exercise a revision, approval or bypass through the application
and inspect the saved result and the provider effect.

| When changing | Check |
| --- | --- |
| Launchers and provider setup | Admit the same seed through the named scenario and UI launcher. Verify a saved repository override, request replay and a denied preparation check. |
| Turns and scripts | Select by process and turn before checking tools. Reject unsupported turns. Confirm each result has the meaning the next turn expects. |
| Questions and approvals | Choose a nondefault option. Verify the draft, zero writes before approval and one matching receipt after response loss. |
| Controls and URLs | Exercise visible actions in each supported mode. Follow complete links on distinct ports and restart with retained settings on another port. |

Use the production launcher for production processes. Keep deliberate local
differences in the composition guide and identify where the production path is
verified. Keep extension-dependent checks outside core packages. See
[Testing](testing.md) for source and built validation.

## Standalone UI and API prototypes

- **Workflow graph preview (`tools/workflow-graph-prototype`):** `npm run dev:workflow-graph` serves synthetic workflows through `@leitwerk-dev/workflow-graph` on `http://127.0.0.1:4320` with no server or credentials. Validate changes with `npm run check --prefix tools/workflow-graph-prototype` (plus `npm run test:full` if shared `@leitwerk-dev/workflow-graph` changes).
- **API explorer (`tools/api-explorer-prototype`):** Localhost-only workbench (`http://127.0.0.1:4318`) and read-only findings API (`/api/v1/schema`, `/api/v1/findings*`) reading JSON reports from `.leitwerk/api-explorer/reports/` (or `--reports-dir`). Validate confined changes with `npm run check --prefix tools/api-explorer-prototype` and visual browser checks; see `tools/api-explorer-prototype/README.md`.

### Portable API evidence

Generate `catalog.json` and `usage-*.json` reports explicitly after a build (`npm run build` never auto-generates API reports; pass `--output-dir` to write elsewhere):

```sh
npm run build
npm run api:report -- --built
npm run api:report -- --built --composition /path/to/leitwerk.composition.yaml
```

Installed consumers can run `leitwerk-dev api:report --usage-only`. Run `leitwerk-dev api:check --workspace PATH` or `npm run api:check` to validate `@public`/`@internal` export classifications.
