# Give a developer a private test session

Use one session per trusted developer. They build on their own machine and send changed files over HTTPS. A dedicated Pod runs a normal Leitwerk server, its UI and local workers in the test environment. The Pod needs no access to the developer's repository. The developer needs no shell, image registry or Kubernetes access.

**Treat a deployment grant as permission to run code with the test account's privileges.** Checking a revision already executes imports and extension setup. The upload API never serves credential files, configuration, logs or exception text. Uploaded code can still read and disclose anything the runtime can access. Restrict its test accounts, network access and destinations accordingly. For untrusted code, use a [scripted sandbox](index.md).

## Prepare the runtime

Build the image from the same Leitwerk version used by the workspace and make it available in your private registry. Choose a unique tag for each build.

```sh
docker build --target development -f deploy/images/Dockerfile.server \
  -t registry.example.com/leitwerk-dev:alice-1 .
docker push registry.example.com/leitwerk-dev:alice-1
```

Create two Secrets in the test namespace through your existing secret manager.

| Secret | Contents |
| --- | --- |
| `alice-config` | One key named `leitwerk.yaml` with the configuration below. |
| `alice-runtime` | A new, stable `LEITWERK_CREDENTIAL_ENCRYPTION_KEY` for this session, the approved test `OPENAI_API_KEY` and `LEITWERK_OIDC_CLIENT_SECRET`. Only the runtime container receives these variables. |

Use the same approved provider secret reference as the test installation when both may use that account. Generate a separate 32-byte base64 encryption key inside the test environment. Retain it with the session's database. [Stored provider credentials](models.md#encrypted-credential-initialization) take precedence on restart. If a credential only exists in another server's encrypted store, provision a separate credential or an approved gateway. Never share a live SQLite volume, worker directory or refresh-token store between servers.

Adapt the model, allowed user and [OIDC registration](security.md#configure-oidc-login) to your environment. Register `https://alice.test.example.com/auth/callback` for this example. Use absolute storage paths below `/state`. The server listens on loopback. Browser login uses the public UI origin, and workers connect over loopback inside the runtime container.

```yaml
server:
  host: 127.0.0.1
  port: 8080
  base_url: https://alice.test.example.com

storage:
  sqlite_path: /state/leitwerk.sqlite
  process_workspaces_dir: /state/workspaces
  tree_files_dir: /state/trees

workers:
  runner: local

pi:
  agent_dir: /state/pi
  default_model_profile: test
  model_profiles:
    - id: test
      provider: openai
      model_id: gpt-4o

extension_loading:
  sources: ["@leitwerk-dev/models"]

extensions:
  models:
    openai:
      api_key: env:OPENAI_API_KEY

auth:
  enabled: true
  providers:
    - id: company
      kind: oidc
      issuer: https://identity.example.com
      client_id: leitwerk-alice
      client_secret: "${LEITWERK_OIDC_CLIENT_SECRET}"
      access:
        mode: restricted
        users: [alice]
```

Use package names for image-provided sources. The runtime combines the operator and developer source lists. It resolves a package name to the uploaded copy when present and falls back to the image. Preflight rejects attempts to override a package pinned to an explicit filesystem path. The loader combines repeated references to the same entry. Two distinct entries that claim the same extension ID fail preflight, even if the package names differ.

Configure only the integrations this developer may exercise. Use scratch destinations and manual launchers. The image includes Git and CA certificates so a worker can clone a scratch project over HTTPS. Provision any required project access separately. Uploads require no Git credentials or SSH service. Leave pollers and webhooks disabled unless the session has its own event source.

## Expose two private HTTPS origins

Save the following as `alice.values.yaml`. Provision private DNS and a TLS certificate covering both names. Restrict direct access to the Service and Pod ports. Use an ingress controller that enforces HTTPS, preserves the upload `Authorization` header and request length, and proxies UI WebSockets. Allow request bodies up to 64 MiB for individual files and 2 MiB for the manifest. Set controller-specific options in `ingress.uploadAnnotations` and `ingress.uiAnnotations`.

```yaml
image: registry.example.com/leitwerk-dev:alice-1
uiHost: alice.test.example.com
uploadHost: alice-upload.test.example.com
target: "Alice / test account / scratch project"
configSecret: alice-config
runtimeSecret: alice-runtime
ingress:
  enabled: true
  className: private
  tlsSecret: alice-tls
```

If an existing private gateway handles TLS, leave `ingress.enabled` at its default of `false`. Route the upload host to port `8090` and the UI host to port `5173` on the `alice-dev` Service. Only set `authenticatedGateway: true` and omit Leitwerk login if the gateway authenticates all UI traffic, including WebSockets, and direct access is blocked. The upload host always requires its own grant.

## Issue a grant and install the session

Create a random deployment token in a private file outside any checkout. These commands produce a four-hour grant. Only its SHA-256 digest and expiry go into Helm.

```sh
grant_file="$HOME/.config/leitwerk/alice.grant"
mkdir -p "$(dirname "$grant_file")"
digest=$(node --input-type=module -e '
  import { hash, randomBytes } from "node:crypto"
  import { writeFileSync } from "node:fs"
  const grant = randomBytes(32).toString("hex")
  writeFileSync(process.argv[1], grant, { mode: 0o600, flag: "wx" })
  console.log(hash("sha256", grant))
' "$grant_file") || exit 1
expires=$(node -p 'new Date(Date.now() + 4 * 3600000).toISOString()')

helm upgrade --install alice deploy/kubernetes/helm/leitwerk-dev \
  --namespace test -f alice.values.yaml \
  --set-string grant.sha256="$digest" \
  --set-string grant.expiresAt="$expires" --wait
```

The uploader checks its private connection to the launcher at `/healthz`. A ready Pod can accept the first build. The UI starts after that build passes its check. Confirm an unauthenticated `GET /v1/session` returns HTTP 401. Give the developer the upload URL, the grant file through a private channel, and the [first run instructions](../extensions/development-setup.md#use-a-prepared-test-workspace). Check that the UI requires sign-in and the first draft reaches review.

## Manage the session

- **Storage.** The chart starts one Pod with a private 5 GiB persistent claim. Set `storage.existingClaim` to reuse a dedicated claim. The uploader writes an ephemeral revision cache. The runtime mounts it read-only. Only the runtime mounts `/state` and the configuration. The Pod has no Kubernetes API token.
- **Updates.** A code upload restarts the server inside the Pod when idle. On Pod shutdown the UI proxy allows up to 20 seconds for login and write responses to finish. A Pod replacement clears the uploaded files. Have the developer push again to reopen the same session data. The claim is retained on uninstall. Follow your test-data retention policy for the claim, configuration and keys.
- **Configuration changes.** The launcher validates the operator configuration once at startup. Checks, activations and recoveries use that same configuration, even if Kubernetes updates the mounted Secret. Restart the Pod while idle to apply changes, then have the developer push again.
- **Expiry.** An expired grant blocks further deployment requests. An already running server continues. To revoke access, block the upload route, end UI access and stop the session. Rotate the grant with a fresh file and Helm upgrade while idle. Replacing the Pod interrupts running work.
- **Compatibility.** Use the standard local worker with host Docker disabled. A change to native modules or platform dependencies needs a new development image. For a custom dependency set, choose a distinct `base` value and give the author the same `LEITWERK_DEV_BASE`. The default compares Node major and server version. It cannot detect arbitrary changes to installed dependencies.
- **Failed activation.** The launcher tries the previous revision only if it can still open a scratch copy of the current database. If recovery fails, inspect the session before the next push. Preserve the volume and encryption key. See [upload and reload behavior](../maintainers/development-compositions.md#remote-development-sessions).
