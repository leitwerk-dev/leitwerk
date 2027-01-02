# Backup and upgrades

The server owns durable process state in SQLite and retained session snapshots/diagnostics under `storage.tree_files_dir`. Workers keep repository checkouts and tooling in process volumes. Protect both when unpushed workspace edits matter—a database backup cannot reconstruct lost process volumes.

## What to protect

| Asset | Requirement |
| --- | --- |
| SQLite database + `tree_files_dir` | Back up together at a consistent recovery point. |
| `LEITWERK_CREDENTIAL_ENCRYPTION_KEY` | Store securely paired with the database backup; losing it makes encrypted provider credentials unreadable. |
| Config and release references | Retain `leitwerk.yaml`, deployment manifests/values, and immutable image/extension digests. |
| Process volumes | Snapshot or back up independently if workspace recovery is required. Leitwerk does not back up or restore worker volumes. |

Retention (`workers.cleanup.*`) controls deletion, not backups. Automatic pre-migration SQLite copies protect only the migration step, not the whole deployment.

## Consistent backup

1. Pause new launches and operator mutations.
2. Stop the server so nothing writes SQLite or `tree_files_dir`. Quiesce workers before snapshotting process volumes.
3. Copy SQLite (including `-wal` and `-shm` if present) together with `tree_files_dir`, preserving ownership and permissions.
4. Record release versions/digests and protect `leitwerk.yaml` and `LEITWERK_CREDENTIAL_ENCRYPTION_KEY`.
5. Verify the archive is readable, then restart the server and check `/api/ready`.

SQLite's online backup API creates a consistent copy of the database alone, but does not synchronize it with `tree_files_dir`. Never back up a live `.sqlite` file by raw file copy. See [Docker backup](deploy-docker.md#backup) or `scripts/k8s/docker-desktop/backup.sh` for stopped-server commands.

## Restore

1. Restore into an isolated environment first, using a schema-compatible server binary and the matching encryption key. Disable real provider polling and external writes during verification.
2. Verify database integrity, retained process history, artifacts, and any restored process volumes.
3. Never start two servers against the same storage. Before replacing production, stop the old server and preserve the current data for investigation.

Restoring an older backup discards work committed after that point; external systems (Git, issues, merge requests) are not rolled back with SQLite.

## SQLite migrations and upgrades

On startup against an existing file-backed database, the server checks `KNOWN_MIGRATIONS`:

1. Validates the pre-migration baseline schema against all non-migrating tables.
2. Runs `PRAGMA wal_checkpoint(TRUNCATE)` and copies the database (and any `-wal`/`-shm` sidecars) to `<sqlite_dir>/backups/<filename>.<timestamp>.bak`.
3. Applies matched migrations atomically inside a transaction (`BEGIN` … `COMMIT`), re-verifies schema compatibility, and runs `PRAGMA foreign_key_check` (rolling back on any error).
4. Rejects unknown schema drift with a startup error (`DatabaseSchemaMismatchError`).

Never delete or reset configured storage to bypass a migration or schema error.

The server checks index column order and the exact text of quoted defaults.
Unrecognized views and triggers also stop startup. Preserve the database and
review the differences before applying an explicit migration.

On older databases, startup moves each saved launch intent into its process.
If a process is missing or already holds a conflicting intent, the migration
rolls back. Compare the rows in `process_launch_intents` with
`process_instances.launch_intent_json` on a copy of the backup before
reconciling them. Keep both versions until you can verify the original input.

Upgrading from a release with a SQLite title queue removes `process_title_jobs`
after backup. Pending title requests and retries expire. Existing titles,
processes, and launch history survive the upgrade.

### Duplicate launch keys

The launch migration makes each non-null `launch_runs.idempotency_key` unique.
Launches without a key remain valid. If two rows share a key, startup stops
after backup and rolls back all pending migrations. No launch or replay is
discarded.

Keep the server stopped. On a read-only copy of the backup, identify the
groups of conflicting launch IDs without printing the keys.

```sql
SELECT group_concat(id) AS launch_ids
FROM launch_runs
WHERE idempotency_key IS NOT NULL
GROUP BY idempotency_key
HAVING count(*) > 1;
```

Review the launches and their linked processes before deciding which attempt
should retain each key. Test a data-preserving correction on a copy before
applying it to the stopped server's database and retrying the upgrade.

### Upgrade checklist

1. Review target release compatibility notes. Upgrade the server and every worker image together, including custom images. Keep previous image digests. Worker API `2027-01-02` requires IPC v2 and cannot adopt running v1 workers. Let active turns finish before crossing this boundary.
2. Take a consistent backup of server storage, config, and the encryption key (plus process volumes if needed).
3. Validate candidate configuration and extensions; in Kubernetes, run the `pre-upgrade` [preflight Job](deploy-kubernetes.md#safe-singleton-upgrades).
4. Replace the singleton server, then verify `/api/ready`, authentication, startup recovery, and one test process before reopening traffic.

### Browser UI after an upgrade

Serve the new UI build with `Cache-Control: no-cache` on `index.html`, SPA fallback responses, and `/fonts/fonts.css`. The font stylesheet is not fingerprinted and must revalidate when its hashed font URLs change. Missing `/assets/*` and `/fonts/*` files must return `404`, not the SPA HTML. Apply the current gateway rules to custom proxies. For the Docker example, merge the [current Caddyfile](../examples/docker/Caddyfile) into the deployed copy and recreate the `web` service to load it.

If an open tab can no longer load a UI chunk, Leitwerk can reload it automatically. It attempts a reload only if it can record the cooldown in the tab's session storage. If the page still fails to load, refresh it manually once the rollout is complete.

### Rollback limits

- Rolling back an image is safe only if the older binary accepts the current SQLite schema.
- Helm `--atomic` does not reverse a migration committed during real startup. Prefer a schema-compatible forward fix; rolling back SQLite requires restoring an earlier backup and accepting data loss after that point.
- For private Docker workers, verify `docker info --format '{{.Driver}}'` before upgrading against retained `overlay2` stores; processes created under a different storage driver must finish on the old image unless migrated separately.

## Startup failure triage

| Symptom | Meaning and action |
| --- | --- |
| `/api/health` is `200`, `/api/ready` is `503` | Server is alive, but reconciliation or extension start hooks have not completed (or shutdown started). Inspect server logs. |
| Process queued for worker capacity | Normal admission queueing under `workers.max_parallel_processes`. Check active work before raising limits. |
| Worker bootstrap failure | Check image compatibility, repository access, resource snapshot verification, and runtime prerequisites. No turn attempt exists before acceptance. |
| Turn failure after acceptance | Inspect failure details in the Chronicle and use the offered Retry or Continue action. |
| Schema mismatch (`DatabaseSchemaMismatchError`) | Preserve storage and compare server binary version against database schema. Never auto-reset. |
| Credential decryption failure | Verify `LEITWERK_CREDENTIAL_ENCRYPTION_KEY` matches the database. Generating a new key cannot decrypt existing rows. |

Diagnostic traces can contain repository or tool output. Sanitize them before sharing, and never share encryption keys, session-transfer links, or provider credentials.
