# Development setup

Use released npm packages to build and run an extension in its own workspace. You’ll need macOS or Linux with Node.js 26, npm, OpenSSL, and access to an LLM provider. This example uses an OpenAI API key. See [Models & gateways](../admin/models.md) for other providers.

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

Save this as `extensions/first-process/package.json`. The build writes the extension’s runtime entry point to `dist/index.js`.

```json
{
  "name": "@example/first-process",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "scripts": {
    "build": "tsc -p tsconfig.json"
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

## Configure the local runtime

Save this as `leitwerk.composition.yaml` in the workspace root. The development command adds the extension in the composition to the ones listed in the runtime configuration.

```yaml
version: 1
runtime_config: ./leitwerk.yaml
extensions:
  - ./extensions/first-process
```

Save this as `leitwerk.yaml` in the workspace root. Choose an OpenAI model ID available to your account.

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

## Reload behavior

- **Standalone released mode (`leitwerk-dev dev`):** Runs in the `dist` runtime lane. On file changes, it rebuilds workspace extensions; build failures keep the running backend up, and successful builds stop and restart the backend with the rebuilt artifacts.
- **Core source mode (`npm run dev` / local core):** Watches TypeScript sources directly. Runtime edits pass an import and Fastify readiness preflight before replacing the backend; a failed preflight leaves the healthy backend running. Configuration or extension-metadata changes restart the session.

Local workers load composed source roots directly. Docker and Kubernetes workers do not read host source paths; package built extension artifacts into worker images for isolated runners.

For core-maintainer compositions, sandboxes, and API reports, see [Development compositions](../maintainers/development-compositions.md).
