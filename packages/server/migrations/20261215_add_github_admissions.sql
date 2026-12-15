CREATE TABLE IF NOT EXISTS github_admissions (
	actor_id TEXT PRIMARY KEY NOT NULL,
	user_id INTEGER NOT NULL,
	bound_at TEXT NOT NULL,
	organization TEXT NOT NULL,
	repository TEXT,
	source TEXT NOT NULL
);
