-- For a pre-upgrade server-created database. Stop the server and take a
-- consistent backup first. The statement fails atomically on duplicate
-- non-null keys. Preserve all launch rows for operator review in that case.
CREATE UNIQUE INDEX uq_launch_runs_idempotency_key ON launch_runs(idempotency_key);
