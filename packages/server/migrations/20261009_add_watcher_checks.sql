CREATE TABLE IF NOT EXISTS watcher_checks (
	watcher_key TEXT PRIMARY KEY NOT NULL,
	active_at TEXT,
	last_successful_at TEXT,
	last_started_at TEXT,
	recent TEXT NOT NULL
);
