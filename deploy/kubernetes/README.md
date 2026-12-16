# Kubernetes deployment

For a private session that runs a developer's compiled code with test credentials,
use the separate [development chart](../../docs/admin/remote-development.md). The
regular Leitwerk deployment has no code upload endpoint.

This directory contains the Kubernetes packaging:

- `../images/Dockerfile.server` builds the singleton server image.
- `../images/Dockerfile.worker-generic` builds the generic worker runtime profile image.
- Both runtime images separate installed dependencies, workspace metadata and compiled application payloads with linked copy layers. Source-only changes reuse dependency layers; worker compile-cache output is refreshed separately. The generic worker keeps Chromium, Docker and mise in separate tool layers.
- `Dockerfile.server` and `Dockerfile.worker-generic` are compatibility symlinks to the shared image definitions.
- `Dockerfile.worker-specialized-smoke` extends the generic image with a deterministic tool used by the optional Kind process-level suite to validate specialized runtime-profile images.
- `helm/leitwerk` is the Helm chart for the server Deployment, Service, PVC, RBAC, optional internal TLS Secret mount, and rendered leitwerk config.

Published charts are available at `oci://ghcr.io/leitwerk-dev/charts/leitwerk` and as GitHub Release assets. The release workflow replaces the source defaults with digest-pinned server and generic-worker images before packaging the chart.

Worker Pods, per-process worker ServiceAccounts, process PVCs, and per-process server-CA ConfigMaps are not Helm-managed. They are created dynamically by the server's Kubernetes runner and reconciled by the server lifecycle. To enable process definitions that declare `runtime.docker`, set `kubernetes.docker.enabled`, `runtimeClassName`, `hostUsers`, and `processStorageClassName`. The chart does not install the referenced RuntimeClass, runtime handler, nodes, or StorageClass. For production internal TLS, set `internalTls.enabled=true`, provide a Secret containing the server cert/key and CA bundle, and let the chart render `kubernetes.server_ca_file`; the runner copies that CA into each process namespace for worker Pods.

For chart-generated configuration, set `server.config.piModelProfiles` and
`server.config.piDefaultModelProfile` to an ID in that catalog, and load the
owning provider extension. The server rejects a missing or unknown default.

Set `server.existingConfigSecret` to mount an operator-managed Secret whose
`leitwerk.yaml` key contains the complete server configuration. Helm values do
not modify that file; put worker host aliases and other runtime settings in the
external configuration. Restart the server Deployment after changing the
Secret. Set `server.credentialEncryption.existingSecret` and `.key` to supply
`LEITWERK_CREDENTIAL_ENCRYPTION_KEY` without storing it in Helm values.

For [GitHub collaborator login](../../docs/admin/security.md#configure-github-login),
set `server.githubLogin.existingSecret` to an existing Secret with keys
`private-key.pem` and `webhook-secret`. The server and upgrade preflight mount
these files read-only at `/etc/leitwerk/github-login`. Keep the Secret out of
worker namespaces and restart the server after rotating it.

Set `server.storage.existingClaim` to mount an operator-managed server PVC. The
chart does not create or own a PVC when this value is set.

Set `server.preflight.enabled=true` only with an operator-managed
`server.existingConfigSecret` and `server.storage.existingClaim`. On upgrade,
Helm runs the candidate server image as a `pre-upgrade` Job on the current
server's node. The Job mounts the production PVC writable because SQLite may
need WAL/SHM sidecars, opens the production database read-only, uses SQLite's
online backup API to create a consistent copy in `emptyDir`, redirects all
server writes to that scratch volume, loads the candidate configuration and
extensions, migrates the copy, and verifies `/api/health`. It never starts
workers, extension start hooks, or Telegram polling. Helm retains a failed Job
for log inspection; a failed hook aborts before the singleton Deployment is
changed.

The server Deployment uses `Recreate`: there is no old/new server overlap.
`/api/health` is a process liveness endpoint. `/api/ready` remains 503 until
startup reconciliation and every extension start hook have completed, and
becomes 503 before shutdown hooks run. Startup and liveness probes use health;
readiness uses ready. Keep a termination grace period long enough for polling
integrations and worker detachment to finish.

For private worker images, configure `kubernetes.imagePullSecrets` and
`kubernetes.imagePullSecretCopies`. The chart grants the server `get` only on
the named source Secrets in its namespace and `create`/`patch` on managed target
Secrets. Admission restricts targets to the configured names and process
namespace prefix. Secret values are never Helm values.

Enable `kubernetes.processVolume.preProvision.enabled` and its `count` to maintain
a pool of fresh process volumes. Enable `kubernetes.imagePreload.enabled` to
prepare all digest-qualified worker profile images on eligible worker nodes.
With an existing config Secret, set `kubernetes.process_volume.pre_provision`
and `kubernetes.image_preload.enabled` there too. Apply RBAC and admission updates
before enabling those settings. Preparation is asynchronous and does not gate
readiness; deployment verification should check ready volumes and successful
image-preparation Pods. See [Kubernetes deployment](../../docs/admin/deploy-kubernetes.md) and [configuration](../../docs/admin/configuration.md) for
the preparation and replenishment contracts.

Set `gateway.enabled=true` to serve the revision-matched SPA through Caddy. An
init container copies the UI from the server image, and the gateway proxies API,
authentication, WebSocket, and extension-UI routes to Fastify. The gateway
currently requires `internalTls.enabled=false`. When `internalTls.enabled=true`,
`server.ingress` alone routes only to `leitwerk-server` (which does not serve
the UI SPA); provide an external proxy that serves the extracted
`/app/packages/ui/dist` SPA and proxies `/api/*`, `/auth/*`, `/ws`, and
`/ext-ui/*` over HTTPS.

Use `server.nodeSelector`/`server.tolerations` and the corresponding
`gateway.nodeSelector`/`gateway.tolerations` values when both Deployments must
run on an opt-in or tainted workload node. Dynamic workers use the separate
`kubernetes.pod` scheduling configuration.

`server.hostAliases` configures the server Pod. With chart-generated
configuration, `kubernetes.pod.hostAliases` configures dynamic worker Pods.
Each alias requires an IPv4 or IPv6 address and at least one lowercase DNS
hostname. With `server.existingConfigSecret`, configure worker aliases as
`kubernetes.pod.host_aliases` in that Secret instead.

Use the server and gateway security-context values to satisfy Pod Security
policy. Server settings also apply to the preflight Job; the gateway init
container has separate settings. The chart supplies no defaults. Caddy may need
`NET_BIND_SERVICE` when all other capabilities are dropped. Use
`server.extraEnv`, `server.extraEnvFrom`, and `gateway.extraEnv` for non-secret
deployment wiring; inject secrets through Secret references.

Docker Desktop deployment scripts are under `scripts/k8s/docker-desktop`. They
always target the `docker-desktop` context, retain state outside the checkout,
and expose the gateway through a loopback-only port-forward on port `18081`.
Because Docker Desktop's Kind-backed containerd does not share the Docker image
store, `load-images.sh` uses a short-lived privileged pod to import the two
revision-tagged images into the single local node. Do not use that loader on a
shared or remote cluster. The scripts use the ignored local `leitwerk.yaml` as
configuration input, including any configured provider extensions. `backup.sh` stops the server,
archives the server and process PVCs, checksums the protected result, and then
restores service. `undeploy.sh stop` retains all durable resources; its explicit
`purge` mode requires a checksummed backup and the full deployment id.

For local smoke tests, see the [Kind guide](../../docs/admin/deploy-kubernetes.md#kind).

## Resource quotas

Set resource requests/limits on every `workerRuntimeProfiles.*.resources` entry before using a shared cluster. Kubernetes scheduling and namespace `ResourceQuota` admission use those requests/limits; omitting them can leave worker pods unschedulable or let a single process consume a disproportionate share of the namespace. A typical production namespace should define a `ResourceQuota` and `LimitRange` that cover CPU, memory, pod count, and persistent volume claim count/storage. Keep the singleton server resources separate from worker profile resources so operator/API availability is not tied to a large repository build.

## Retained process PVC cleanup

Stopping or idling retains the process PVC for resume. Set
`kubernetes.process_volume.reclaim_on_close: true` (Helm:
`kubernetes.processVolume.reclaimOnClose=true`) to discard workspaces on completion,
abort or explicit process deletion. The default is false and preserves retention.

With this opt-in, each owned PV gets Delete policy before its PVC is released;
the shared StorageClass is unchanged. Space is available only after CSI removes
the PV and backing storage. Error and result-image retention are unchanged.

Automatic reclamation requires exact ownership, a bound dynamic CSI volume and no
live Pod references. Pending provisioning, static, foreign or ambiguous storage
requires resolution before release.
PV ownership and disposal records identify the process, claim/PV UIDs and closure.
The server needs PV `get`/`patch` permissions even without a warm pool.

Leitwerk does not back up or restore process PVCs. Back them up and test restoration
before lowering retention.
