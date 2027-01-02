# Development setup

Build your extension on macOS or Linux with Node.js 26 and npm. If your team keeps credentials in the test environment, set up the workspace below and [run the extension there](#use-a-prepared-test-workspace). You need the private upload URL and a short-lived deployment grant.

For the local example, you’ll also need OpenSSL and an OpenAI API key. See [Models & gateways](../admin/models.md) for other providers.

## Start with released packages

Start by creating the workspace and its first extension directory.

```sh
mkdir -p leitwerk-extensions/extensions/first-process/src
cd leitwerk-extensions
```

Save this as the root `package.json`. Replace `0.4.0` in both manifests with the exact version from the [latest release](https://github.com/leitwerk-dev/leitwerk/releases/latest). Keep all Leitwerk package versions in sync when upgrading.

```json
{
  "name": "leitwerk-extensions",
  "private": true,
  "workspaces": ["extensions/*"],
  "scripts": {
    "dev": "leitwerk-dev dev",
    "dev:test": "leitwerk-dev dev:test",
    "build": "leitwerk-dev build",
    "core:use-local": "leitwerk-dev core:use-local",
    "core:status": "leitwerk-dev core:status",
    "core:use-release": "leitwerk-dev core:use-release"
  },
  "dependencies": {
    "@leitwerk-dev/models": "0.4.0",
    "@leitwerk-dev/server": "0.4.0",
    "@leitwerk-dev/ui": "0.4.0",
    "@leitwerk-dev/worker": "0.4.0"
  },
  "devDependencies": {
    "@leitwerk-dev/dev-tools": "0.4.0",
    "typescript": "^6.0.2"
  }
}
```

Save this as `extensions/first-process/package.json`. Reserve `dist/` for generated files. The build clears it before emitting `dist/index.js` so deleted files cannot survive a rebuild.

```json
{
  "name": "@example/first-process",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "scripts": {
    "build": "rm -rf ./dist && tsc -p tsconfig.json"
  },
  "dependencies": {
    "@leitwerk-dev/process-sdk": "0.4.0"
  },
  "leitwerk": {
    "extension": {
      "source": "./src/index.ts",
      "import": "./dist/index.js"
    }
  }
}
```

Save these compiler options as `extensions/first-process/tsconfig.json`.

```json
{
  "compilerOptions": {
    "target": "ES2023",
    "module": "NodeNext",
    "strict": true,
    "skipLibCheck": true,
    "noEmitOnError": true,
    "rootDir": "./src",
    "outDir": "./dist"
  },
  "include": ["src/**/*.ts"]
}
```

Download [first-process.ts](../examples/first-process.ts) and save it as `extensions/first-process/src/index.ts`.

## Choose the extension to run

Save this as `leitwerk.composition.yaml` in the workspace root. The development command adds the extension in the composition to the ones listed in the runtime configuration.

```yaml
version: 1
runtime_config: ./leitwerk.yaml
extensions:
  - ./extensions/first-process
```

With released packages, `npm run build`, `npm run dev` and `npm run dev:test` build every npm workspace package and any additional local extension listed in the composition. An unlisted workspace extension still builds, but it runs only if the runtime configuration selects it. Installed packages under `node_modules` keep their published builds.

## Use a prepared test workspace

Ask the operator of a [development session](../admin/remote-development.md) for the matching release, upload URL and grant file. Keep the grant outside your checkout and readable only by you. It authorizes code execution with the session's permissions. You can work without a provider key, SSH or Kubernetes access.

Save this minimal `leitwerk.yaml` next to the composition. The client reads just the list of extension sources from this file. The remote server supplies the model profiles, credentials and storage.

```yaml
extension_loading:
  sources:
    - "@leitwerk-dev/models"
```

Install the workspace once with `npm install`. In a checkout with a committed lockfile use `npm ci`. Set the two values for your session and run the watcher.

```sh
export LEITWERK_DEV_URL=https://alice-upload.test.example.com
export LEITWERK_DEV_TOKEN_FILE="$HOME/.config/leitwerk/alice.grant"
npm run dev:test
```

If your installed `leitwerk-dev` predates this command, use a matching Leitwerk checkout with `npm ci` already run. From that checkout, run `npm run dev:test -- --workspace /path/to/leitwerk-extensions` with the same environment variables. Both directories stay on your machine.

1. Check the printed target, model profile and UI address. The command builds from your working files, including uncommitted changes. It sends a manifest and uploads only the compiled files and runtime resources the session lacks. An empty session starts automatically after the first successful check.
2. Open the private UI when the terminal prints `Ready`. Select **Start a process** → **First Process**, enter a short prompt and read the draft in the **Chronicle**. Leave it at review.
3. Edit the prompt in `extensions/first-process/src/index.ts` and save. When the terminal prints `Checked`, press **Enter** to apply the change. If the server is busy, the watcher retries. Saving again stops further retries. A request already sent can still finish. Wait for the new `Checked` and press **Enter** to apply the latest edit.
4. When you see `Ready`, refresh the UI and run a fresh process with the same input. The first draft stays in history.
5. Press **Ctrl+C** to stop watching. If this watcher activated the serving revision, it waits for idle and stops that server. Session data stays on the test host. Use `npm run dev:test -- --once` to apply once while idle and leave the server running.

A compile error stops the push. A bad import, such as reading a property on `undefined` during setup, fails the remote check and leaves the running revision in place. Correct the code and save again. An error that only happens inside a turn appears in the Chronicle. After fixing and applying the code, use **Retry** to run that turn again. Reloading never replays it automatically.

If the connection drops, press **Enter** again to retry. The watcher checks whether its last activation succeeded and reuses files the session has already verified. **Ctrl+C** only stops a server the watcher can still identify as its own. If your grant has expired, obtain a fresh one and restart the command. An expired grant leaves the running server in place.

### Test a fix for an installed extension

Keep the same npm package name and extension ID. Put the local package path in the composition's `extensions` list and run `npm run dev:test`. If the operator selected that package by name, the uploaded build takes its place in this session. You can keep the same version. The image and other sessions stay unchanged. If the operator pinned the package to a filesystem path, preflight rejects the override. Ask the operator to select it by package name instead.

For a built-in such as `@leitwerk-dev/models`, [select local core](#optional-local-core), edit the extension in the selected checkout and list its package name in `extension_loading.sources`. Run the same `npm run dev:test` command. Released mode uses the image's built-ins and rejects local replacements for them.

Local core also includes your changes to the server, worker, UI and their core packages. The Pod needs matching platform dependencies. Ask the operator for an updated image when those change. To work directly in a core checkout, see [remote development sessions](../maintainers/development-compositions.md#remote-development-sessions).

## Configure the local runtime

For a local run, save this as `leitwerk.yaml` in the workspace root. Choose an OpenAI model ID available to your account.

```yaml
server:
  host: 127.0.0.1
  port: 8080
  base_url: http://127.0.0.1:8080

storage:
  sqlite_path: ./.leitwerk/leitwerk.sqlite
  process_workspaces_dir: ./.leitwerk/workspaces
  tree_files_dir: ./.leitwerk/trees

workers:
  runner: local

pi:
  agent_dir: ./.leitwerk/pi
  default_model_profile: example_model
  model_profiles:
    - id: example_model
      provider: openai
      model_id: gpt-4o

extension_loading:
  sources:
    - "@leitwerk-dev/models"

extensions:
  models:
    openai:
      api_key: env:OPENAI_API_KEY
```

Export `OPENAI_API_KEY` in your shell, then generate a credential encryption key for this workspace.

```sh
mkdir -p .leitwerk
if [ ! -e .leitwerk/credential-key ] && [ ! -e .leitwerk/leitwerk.sqlite ]; then
  (set -C; umask 077; openssl rand -base64 32 > .leitwerk/credential-key)
fi
```

Load the same key into your shell each time you start Leitwerk. If the database exists and the key file is missing, restore its key before starting. Keep `.leitwerk/` out of Git.

```sh
read -r LEITWERK_CREDENTIAL_ENCRYPTION_KEY < .leitwerk/credential-key
export LEITWERK_CREDENTIAL_ENCRYPTION_KEY
npm install
npm run dev
```

Open the UI URL the command prints, usually `http://127.0.0.1:5173`, and [run your process](first-process.md#run-your-process). Stop with `Ctrl+C`. Commit `package-lock.json` and use `npm ci` to reproduce this installation. Use `npm run build` to compile without starting Leitwerk.

## Add workspace checks

To use `leitwerk-dev typecheck`, provide a root TypeScript configuration that includes or references your extension projects. `leitwerk-dev test:full` additionally requires `@biomejs/biome` and `vitest` in the workspace, plus `@playwright/test` if you add a Playwright configuration. Both released and local-core modes support two optional npm hooks.

- `leitwerk:before-test` runs repository-specific checks before the test suite.
- `leitwerk:after-typecheck` runs auxiliary type builds after typechecking.

For packages with typed exports, build the declarations first. Then run `npm exec -- leitwerk-dev api:check --workspace .` to check API classifications and public signature dependencies. See [API compatibility](process-sdk.md#api-compatibility) for `@public` and `@internal` rules.

## Optional local core

Keep using `npm ci` and `npm run dev` for extension work. If the extension needs a change to core, keep the released dependencies in your manifests and npm lockfile. Ignore `.leitwerk-base/` and `.leitwerk/` in Git.

Download `leitwerk-base.lock.yaml` from the matching [release assets](https://github.com/leitwerk-dev/leitwerk/releases) and save it in the workspace root. On first use the CLI creates a separate Git checkout in `.leitwerk-base/`. Its `development` branch starts at the source commit used to build the release, so your upstream changes omit the release's version edits.

```sh
npm run core:use-local
npm run core:status
npm run dev
```

If the source cannot be verified, the CLI uses the pinned release commit. To choose an exact commit or tag, or to start without a release lock, use `npm run core:use-local -- --revision <commit-or-tag>` on first use. To clone a fork, pass `--repository` with a credential-free URL. Use SSH or a Git credential helper for authentication.

Reusing an existing checkout preserves its branch and edits. Check the selected branch, commit and local changes with `npm run core:status`.

The CLI installs each repository's locked dependencies, builds core and links the workspace's `node_modules/@leitwerk-dev` to core's installed scope. All extensions must resolve the same core packages. If you change either lockfile or reinstall dependencies, rerun `npm run core:use-local`. The selected checkout runs `dev`, `build`, `typecheck` and `test:full`. Source launchers use the `source` export condition for Leitwerk and extensions and the published import entries for Pi.

Commit the core change and its tests in the core checkout. Commit the extension separately. After the core change ships, update the release lock, package versions and npm lockfile together. Return to the released packages and verify the extension.

```sh
npm run core:use-release
npm run build
```

You can switch back at any time. The checkout and your work stay on disk. Ordinary development commands never clone, fetch or switch dependency modes implicitly.

## Local reload behavior {#reload-behavior}

- **Released packages** (`leitwerk-dev dev`) rebuild workspace extensions and check the built candidate on disposable storage before restarting the backend. A failed build or preflight keeps the previous backend running. A new worker can still load changed files from `dist`. Fix the error and wait for a successful reload before launching more work.
- **Core source mode** (`npm run dev` in core or a selected local checkout) watches TypeScript directly. Runtime edits pass an import and Fastify readiness check before replacing the backend. Configuration or extension metadata changes restart the session.

Restarting during a turn can interrupt it. Check the Chronicle before retrying. Docker and Kubernetes workers need the same built extension files at matching paths in their images.

For core-maintainer compositions, sandboxes, and API reports, see [Development compositions](../maintainers/development-compositions.md).
