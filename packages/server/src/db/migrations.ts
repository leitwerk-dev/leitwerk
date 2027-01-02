import type { DatabaseSync } from "node:sqlite";
import { getTableColumns, getTableName } from "drizzle-orm";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import * as schema from "./schema.js";
import { compileSchema } from "./schema-ddl.js";

/** @internal */
export interface InitializeSchemaOptions {
	sqlitePath?: string;
}

/** @internal */
export interface AppliedMigrationSummary {
	backupPath: string;
	migrationIds: string[];
}

/** @internal */
export class DatabaseSchemaMismatchError extends Error {
	/** @internal */
	constructor(
		/** @internal */
		readonly sqlitePath: string,
		/** @internal */
		readonly tableName: string,
	) {
		super(
			`SQLite schema mismatch for table "${tableName}" at ${sqlitePath}. ` +
				`Known migrations were applied automatically when possible. Stop the server, ` +
				`back up the configured SQLite database, add or apply the required explicit ` +
				`migration for this unknown drift, and restart. Leitwerk never resets ` +
				`configured storage automatically.`,
		);
		this.name = "DatabaseSchemaMismatchError";
	}
}

const { BASELINE_TABLE_CONSTRAINTS, ...schemaTables } = schema;
const baseline = compileSchema(schemaTables, BASELINE_TABLE_CONSTRAINTS);

function definitionFor(table: SQLiteTable) {
	const definition = baseline.tables.get(getTableName(table));
	if (!definition) throw new Error(`Unknown SQLite table ${getTableName(table)}`);
	return definition;
}

function createIndex(sqlite: DatabaseSync, name: string) {
	const sql = baseline.indexes.get(name);
	if (!sql) throw new Error(`Unknown SQLite index ${name}`);
	sqlite.exec(sql);
}

function createTableWithIndexes(sqlite: DatabaseSync, table: SQLiteTable): void {
	const { sql, indexes } = definitionFor(table);
	sqlite.exec(sql);
	for (const statement of indexes.values()) sqlite.exec(statement);
}

function existingTableSql(sqlite: DatabaseSync, tableName: string): string | null {
	const row = sqlite
		.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
		.get(tableName) as { sql?: string | null } | undefined;
	return typeof row?.sql === "string" ? row.sql : null;
}

function tableHasColumn(sqlite: DatabaseSync, tableName: string, columnName: string): boolean {
	return (sqlite.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name: string }>).some(
		(column) => column.name === columnName,
	);
}

function hasIndex(sqlite: DatabaseSync, name: string): boolean {
	return Boolean(
		sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(name),
	);
}

// Some supported sources predate these indexes. A matching name alone does
// not authorize dropping an index or replacing it during a table rebuild.
function assertIndexIfPresent(
	sqlite: DatabaseSync,
	sqlitePath: string,
	name: string,
	expectedSql: string,
): void {
	const index = sqlite
		.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?")
		.get(name) as { sql: string } | undefined;
	if (index && normalizeSchemaSql(index.sql) !== normalizeSchemaSql(expectedSql))
		throw new DatabaseSchemaMismatchError(sqlitePath, `index:${name}`);
}

/** @internal */
export function hasExistingSchema(sqlite: DatabaseSync): boolean {
	return Boolean(
		sqlite.prepare("SELECT 1 FROM sqlite_master WHERE name NOT GLOB 'sqlite_*' LIMIT 1").get(),
	);
}

function normalizeSchemaSql(sql: string): string {
	// Preserve quoted literals and identifiers. Only top-level table definitions
	// can move when ALTER TABLE appends a column. Index and key order matters.
	const tokens =
		sql
			.replace(/^\s*CREATE\s+((?:UNIQUE\s+)?INDEX|TABLE)\s+IF\s+NOT\s+EXISTS\s+/i, "CREATE $1 ")
			.match(/'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|[\w$]+|\S/g)
			?.map((token) => (/^\w/.test(token) ? token.toLowerCase() : token)) ?? [];
	if (tokens[1] !== "table" || tokens[3] !== "(" || tokens.at(-1) !== ")") return tokens.join(" ");
	const definitions: string[] = [];
	let start = 4;
	let depth = 0;
	for (let i = start; i < tokens.length - 1; i++) {
		if (tokens[i] === "(") depth++;
		if (tokens[i] === ")") depth--;
		if (tokens[i] === "," && depth === 0) {
			definitions.push(tokens.slice(start, i).join(" "));
			start = i + 1;
		}
	}
	definitions.push(tokens.slice(start, -1).join(" "));
	return `${tokens.slice(0, 4).join(" ")} ${definitions.sort().join(", ")} )`;
}

const expectedSchema = new Map<string, string>();
for (const { name, sql } of baseline.tables.values())
	expectedSchema.set(name, normalizeSchemaSql(sql));
for (const [name, sql] of baseline.indexes)
	expectedSchema.set(`index:${name}`, normalizeSchemaSql(sql));

/** @internal */
export function assertBaselineSchema(
	sqlite: DatabaseSync,
	sqlitePath: string,
	migratingTables: ReadonlySet<string> = new Set(),
	migratingLegacyIndexes: ReadonlySet<string> = new Set(),
): void {
	const migrating = new Set(migratingTables);
	for (const name of migratingLegacyIndexes) migrating.add(`index:${name}`);
	for (const table of migratingTables) {
		for (const name of baseline.tables.get(table)?.indexes.keys() ?? [])
			migrating.add(`index:${name}`);
	}
	const objects = sqlite
		.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT GLOB 'sqlite_*'")
		.all() as Array<{ type: string; name: string; sql: string }>;
	const missing = new Set(expectedSchema.keys());
	for (const { type, name, sql } of objects) {
		const key = type === "table" ? name : `${type}:${name}`;
		if (!migrating.has(key) && expectedSchema.get(key) !== normalizeSchemaSql(sql)) {
			throw new DatabaseSchemaMismatchError(sqlitePath, key);
		}
		missing.delete(key);
	}
	for (const key of missing)
		if (!migrating.has(key)) throw new DatabaseSchemaMismatchError(sqlitePath, key);
}

const PROCESS_QUESTION_REQUESTS_WITH_DRAFT_STATE_SQL = `CREATE TABLE process_question_requests (
	id text PRIMARY KEY NOT NULL,
	instance_id text NOT NULL REFERENCES process_instances(id) ON DELETE CASCADE,
	turn_record_id text NOT NULL,
	worker_lease_id text NOT NULL,
	tool_call_id text NOT NULL,
	questions_json text NOT NULL,
	draft_json text NOT NULL,
	draft_revision integer NOT NULL DEFAULT 0,
	status text NOT NULL DEFAULT 'open',
	answers_json text,
	asked_at text NOT NULL,
	answered_at text,
	answered_by_json text,
	cancelled_at text,
	CONSTRAINT question_requests_revision CHECK ("process_question_requests"."draft_revision" >= 0),
	CONSTRAINT question_requests_status CHECK ("process_question_requests"."status" in ('open', 'answered', 'cancelled')),
	CONSTRAINT question_requests_questions_json CHECK (json_valid("process_question_requests"."questions_json")),
	CONSTRAINT question_requests_draft_json CHECK (json_valid("process_question_requests"."draft_json")),
	CONSTRAINT question_requests_answers_json CHECK ("process_question_requests"."answers_json" is null or json_valid("process_question_requests"."answers_json")),
	CONSTRAINT fk_question_requests_turn FOREIGN KEY (instance_id, turn_record_id) REFERENCES turn_records(instance_id, id),
	CONSTRAINT fk_question_requests_lease FOREIGN KEY (instance_id, worker_lease_id) REFERENCES worker_leases(instance_id, id)
)`;

const PROVIDER_CREDENTIALS_WITH_SCHEMA_VERSION_SQL = `CREATE TABLE provider_credentials (
	provider_id text PRIMARY KEY NOT NULL,
	credential_schema_version integer NOT NULL,
	revision integer NOT NULL,
	encrypted_payload text NOT NULL,
	created_at text NOT NULL,
	updated_at text NOT NULL,
	CONSTRAINT provider_credentials_positive_revision CHECK ("provider_credentials"."revision" > 0),
	CONSTRAINT provider_credentials_positive_schema_version CHECK ("provider_credentials"."credential_schema_version" > 0)
)`;

function assertMigrationSource(
	sqlite: DatabaseSync,
	sqlitePath: string,
	tableName: string,
	expectedSql: string,
	expectedIndexes: readonly string[],
): void {
	if (
		normalizeSchemaSql(existingTableSql(sqlite, tableName) ?? "") !==
		normalizeSchemaSql(expectedSql)
	) {
		throw new DatabaseSchemaMismatchError(sqlitePath, tableName);
	}
	const actualIndexes = sqlite
		.prepare(
			"SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL",
		)
		.all(tableName) as Array<{ sql: string }>;
	if (
		actualIndexes.length !== expectedIndexes.length ||
		actualIndexes.some(
			(actual) =>
				!expectedIndexes.some(
					(expected) => normalizeSchemaSql(actual.sql) === normalizeSchemaSql(expected),
				),
		)
	) {
		throw new DatabaseSchemaMismatchError(sqlitePath, `indexes:${tableName}`);
	}
}

const TITLE_JOB_INDEXES = {
	idx_process_title_jobs_due: "status, next_run_at",
	idx_process_title_jobs_process_instance: "process_instance_id",
	idx_process_title_jobs_future_execution: "future_execution_id",
	idx_process_title_jobs_launch_run: "launch_run_id",
};

const SESSION_TRANSFER_ATTEMPTS_WITH_PROGRESS_SQL = `CREATE TABLE session_transfer_attempts (
	id text PRIMARY KEY NOT NULL,
	grant_id text NOT NULL REFERENCES session_transfer_grants(id) ON DELETE CASCADE,
	instance_id text NOT NULL REFERENCES process_instances(id) ON DELETE CASCADE,
	state text NOT NULL,
	phase text NOT NULL,
	created_at text NOT NULL,
	lease_until text NOT NULL,
	hard_deadline text NOT NULL,
	entries_total integer,
	entries_processed integer NOT NULL DEFAULT 0,
	logical_bytes_total integer,
	logical_bytes_processed integer NOT NULL DEFAULT 0,
	compressed_bytes integer,
	stream_sha256 text,
	failure_code text,
	completed_at text,
	CONSTRAINT session_transfer_attempts_state CHECK ("session_transfer_attempts"."state" in ('queued', 'exporting', 'awaiting_ack', 'cancelled', 'failed', 'consumed'))
)`;

interface KnownMigration {
	id: string;
	tableNames: readonly string[];
	legacyIndexNames?: readonly string[];
	matches(sqlite: DatabaseSync): boolean;
	validateSource?(sqlite: DatabaseSync, sqlitePath: string, backupPath: string): void;
	apply(sqlite: DatabaseSync): void;
}

function addTablesMigration(
	id: string,
	tables: readonly SQLiteTable[],
	matches: KnownMigration["matches"],
): KnownMigration {
	return {
		id,
		tableNames: tables.map(getTableName),
		matches,
		apply(sqlite) {
			for (const table of tables) createTableWithIndexes(sqlite, table);
		},
	};
}

function credentialEvidenceMigration(
	id: string,
	column: string,
	type: "integer" | "text",
): KnownMigration {
	const tableNames = ["auth_sessions", "api_tokens"];
	return {
		id,
		tableNames,
		matches: (sqlite) =>
			existingTableSql(sqlite, "auth_sessions") !== null &&
			tableNames.some((table) => !tableHasColumn(sqlite, table, column)),
		apply(sqlite) {
			for (const table of tableNames) {
				if (!tableHasColumn(sqlite, table, column))
					sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
			}
		},
	};
}

const HISTORY_INDEXES = [
	"idx_turn_records_page",
	"idx_turn_annotations_created",
	"idx_worker_leases_started",
	"idx_worker_leases_exited",
] as const;

const LAUNCH_KEY_INDEX = "uq_launch_runs_idempotency_key";
const LEGACY_LAUNCH_KEY_INDEX = "idx_launch_runs_idempotency_key";

const KNOWN_MIGRATIONS: readonly KnownMigration[] = [
	addTablesMigration(
		"20261215_add_github_admissions",
		[schema.githubAdmissions],
		(sqlite) => hasExistingSchema(sqlite) && existingTableSql(sqlite, "github_admissions") === null,
	),
	addTablesMigration(
		"20261009_add_watcher_checks",
		[schema.watcherChecks],
		(sqlite) => hasExistingSchema(sqlite) && existingTableSql(sqlite, "watcher_checks") === null,
	),
	{
		id: "20261008_remove_repository_instruction_overrides",
		tableNames: [],
		matches: (sqlite) =>
			existingTableSql(sqlite, "settings_overrides") !== null &&
			Boolean(
				sqlite
					.prepare("SELECT 1 FROM settings_overrides WHERE key = ? LIMIT 1")
					.get("coding.repository_instructions"),
			),
		apply(sqlite) {
			sqlite
				.prepare("DELETE FROM settings_overrides WHERE key = ?")
				.run("coding.repository_instructions");
		},
	},
	addTablesMigration(
		"20260930_add_topic_wiki",
		[schema.wikiTopics, schema.wikiPages, schema.wikiRevisions, schema.topicPublications],
		(sqlite) => hasExistingSchema(sqlite) && existingTableSql(sqlite, "wiki_topics") === null,
	),
	addTablesMigration(
		"20260925_add_execution_inspections",
		[schema.inspectionContents, schema.executionInspections],
		(sqlite) =>
			hasExistingSchema(sqlite) && existingTableSql(sqlite, "execution_inspections") === null,
	),
	addTablesMigration(
		"20260926_add_scoped_settings",
		[schema.settingsSubjects, schema.settingsAliases, schema.settingsOverrides],
		(sqlite) =>
			existingTableSql(sqlite, "process_instances") !== null &&
			existingTableSql(sqlite, "settings_subjects") === null &&
			existingTableSql(sqlite, "settings_aliases") === null &&
			existingTableSql(sqlite, "settings_overrides") === null,
	),
	addTablesMigration(
		"20260926_add_settings_subject_redirects",
		[schema.settingsSubjectRedirects],
		(sqlite) =>
			hasExistingSchema(sqlite) && existingTableSql(sqlite, "settings_subject_redirects") === null,
	),
	addTablesMigration(
		"20260911_add_startup_observations",
		[schema.startupObservations],
		(sqlite) =>
			hasExistingSchema(sqlite) && existingTableSql(sqlite, "startup_observations") === null,
	),
	addTablesMigration(
		"20260823_add_ticket_destination_recents",
		[schema.ticketDestinationRecents],
		(sqlite) =>
			hasExistingSchema(sqlite) && existingTableSql(sqlite, "ticket_destination_recents") === null,
	),
	{
		id: "20260909_add_reasoning_summaries",
		tableNames: ["process_events", "turn_summaries", "session_summaries"],
		matches: (sqlite) =>
			existingTableSql(sqlite, "process_events") !== null &&
			!tableHasColumn(sqlite, "process_events", "event_sequence"),
		validateSource(sqlite, sqlitePath) {
			assertMigrationSource(
				sqlite,
				sqlitePath,
				"process_events",
				`CREATE TABLE process_events (
    id text PRIMARY KEY NOT NULL, instance_id text NOT NULL REFERENCES process_instances(id) ON DELETE CASCADE,
    event_type text NOT NULL, data text NOT NULL DEFAULT '{}', created_at text NOT NULL
   )`,
				[
					"CREATE INDEX idx_process_events_instance ON process_events(instance_id)",
					"CREATE INDEX idx_process_events_instance_created ON process_events(instance_id, created_at)",
					"CREATE INDEX idx_process_events_type ON process_events(event_type)",
				],
			);
		},
		apply(sqlite) {
			// rowid preserves ingestion order for legacy events, including equal timestamps.
			sqlite.exec(`CREATE TEMP TABLE staged_reasoning_events AS SELECT rowid AS event_sequence, * FROM process_events;
    DROP TABLE process_events;`);
			createTableWithIndexes(sqlite, schema.processEvents);
			sqlite.exec(`INSERT INTO process_events (id, instance_id, event_type, data, created_at, event_sequence, turn_record_id)
    SELECT id, instance_id, event_type, data, created_at, event_sequence, json_extract(data, '$.turnRecordId') FROM staged_reasoning_events;
    DROP TABLE staged_reasoning_events;`);
			createTableWithIndexes(sqlite, schema.turnSummaries);
			createTableWithIndexes(sqlite, schema.sessionSummaries);
		},
	},
	addTablesMigration(
		"20260908_add_api_tokens",
		[schema.apiTokens],
		(sqlite) =>
			existingTableSql(sqlite, "auth_sessions") !== null &&
			existingTableSql(sqlite, "api_tokens") === null,
	),
	credentialEvidenceMigration("20260909_add_oidc_evidence", "oidc_evidence_json", "text"),
	credentialEvidenceMigration("20261215_bind_github_credentials", "github_user_id", "integer"),
	{
		id: "20260901_add_session_transfers",
		tableNames: ["session_transfer_grants", "session_transfer_attempts"],
		matches: (sqlite) =>
			hasExistingSchema(sqlite) &&
			(existingTableSql(sqlite, "session_transfer_grants") === null ||
				existingTableSql(sqlite, "session_transfer_attempts") === null),
		apply(sqlite) {
			if (existingTableSql(sqlite, "session_transfer_grants") === null) {
				createTableWithIndexes(sqlite, schema.sessionTransferGrants);
			}
			if (existingTableSql(sqlite, "session_transfer_attempts") === null) {
				createTableWithIndexes(sqlite, schema.sessionTransferAttempts);
			}
		},
	},
	{
		id: "20260902_session_transfer_phase_state_and_progress",
		tableNames: ["session_transfer_attempts"],
		matches: (sqlite) =>
			existingTableSql(sqlite, "session_transfer_attempts") !== null &&
			(tableHasColumn(sqlite, "session_transfer_attempts", "state") ||
				tableHasColumn(sqlite, "session_transfer_attempts", "entries_processed") ||
				tableHasColumn(sqlite, "session_transfer_attempts", "logical_bytes_processed")),
		validateSource(sqlite, sqlitePath) {
			const legacyIndexes = [...definitionFor(schema.sessionTransferAttempts).indexes.values()].map(
				(statement) =>
					statement.includes("uq_session_transfer_active_instance")
						? `CREATE UNIQUE INDEX uq_session_transfer_active_instance ON session_transfer_attempts(instance_id) WHERE "session_transfer_attempts"."state" in ('queued', 'exporting', 'awaiting_ack')`
						: statement,
			);
			assertMigrationSource(
				sqlite,
				sqlitePath,
				"session_transfer_attempts",
				SESSION_TRANSFER_ATTEMPTS_WITH_PROGRESS_SQL,
				legacyIndexes,
			);
		},
		apply(sqlite) {
			for (const index of [
				"uq_session_transfer_active_instance",
				"idx_session_transfer_attempts_grant",
				"idx_session_transfer_attempts_instance",
				"idx_session_transfer_attempts_deadlines",
			]) {
				sqlite.exec(`DROP INDEX IF EXISTS ${index}`);
			}
			sqlite.exec(
				"ALTER TABLE session_transfer_attempts RENAME TO session_transfer_attempts_legacy",
			);
			createTableWithIndexes(sqlite, schema.sessionTransferAttempts);
			sqlite.exec(`
				INSERT INTO session_transfer_attempts (
					id, grant_id, instance_id, phase, created_at, lease_until, hard_deadline,
					entries_total, logical_bytes_total, compressed_bytes, stream_sha256,
					failure_code, completed_at
				)
				SELECT id, grant_id, instance_id, phase, created_at, lease_until, hard_deadline,
					entries_total, logical_bytes_total, compressed_bytes, stream_sha256,
					failure_code, completed_at
				FROM session_transfer_attempts_legacy
			`);
			sqlite.exec("DROP TABLE session_transfer_attempts_legacy");
		},
	},
	{
		id: "20260827_add_worker_startup_observations",
		tableNames: ["worker_leases"],
		matches: (sqlite) =>
			existingTableSql(sqlite, "worker_leases") !== null &&
			(!tableHasColumn(sqlite, "worker_leases", "turn_start_record_id") ||
				!tableHasColumn(sqlite, "worker_leases", "connected_at") ||
				!tableHasColumn(sqlite, "worker_leases", "workspace_preparation_started_at") ||
				!tableHasColumn(sqlite, "worker_leases", "ready_at")),
		apply(sqlite) {
			if (!tableHasColumn(sqlite, "worker_leases", "turn_start_record_id")) {
				sqlite.exec(
					"ALTER TABLE worker_leases ADD COLUMN turn_start_record_id text REFERENCES turn_start_records(id)",
				);
			}
			if (!tableHasColumn(sqlite, "worker_leases", "connected_at")) {
				sqlite.exec("ALTER TABLE worker_leases ADD COLUMN connected_at text");
			}
			if (!tableHasColumn(sqlite, "worker_leases", "workspace_preparation_started_at")) {
				sqlite.exec("ALTER TABLE worker_leases ADD COLUMN workspace_preparation_started_at text");
			}
			if (!tableHasColumn(sqlite, "worker_leases", "ready_at")) {
				sqlite.exec("ALTER TABLE worker_leases ADD COLUMN ready_at text");
			}
			sqlite.exec(
				"CREATE INDEX IF NOT EXISTS idx_worker_leases_turn_start ON worker_leases(turn_start_record_id)",
			);
		},
	},
	{
		id: "20260826_add_launch_runs",
		tableNames: ["launch_runs", "launch_run_replays"],
		matches: (sqlite) =>
			hasExistingSchema(sqlite) &&
			(existingTableSql(sqlite, "launch_runs") === null ||
				existingTableSql(sqlite, "launch_run_replays") === null),
		apply(sqlite) {
			if (existingTableSql(sqlite, "launch_runs") === null) {
				createTableWithIndexes(sqlite, schema.launchRuns);
			}
			if (existingTableSql(sqlite, "launch_run_replays") === null) {
				createTableWithIndexes(sqlite, schema.launchRunReplays);
			}
		},
	},
	{
		id: "20260823_add_ticket_approval_destination",
		tableNames: ["process_tool_approval_requests"],
		matches: (sqlite) =>
			existingTableSql(sqlite, "process_tool_approval_requests") !== null &&
			!tableHasColumn(sqlite, "process_tool_approval_requests", "destination_json"),
		apply(sqlite) {
			sqlite.exec("ALTER TABLE process_tool_approval_requests ADD COLUMN destination_json text");
		},
	},
	{
		id: "20260727_remove_process_question_draft_state",
		tableNames: ["process_question_requests"],
		legacyIndexNames: ["idx_question_requests_turn"],
		matches: (sqlite) =>
			normalizeSchemaSql(existingTableSql(sqlite, "process_question_requests") ?? "") ===
			normalizeSchemaSql(PROCESS_QUESTION_REQUESTS_WITH_DRAFT_STATE_SQL),
		validateSource(sqlite, sqlitePath) {
			for (const [name, sql] of definitionFor(schema.processQuestionRequests).indexes)
				assertIndexIfPresent(sqlite, sqlitePath, name, sql);
			assertIndexIfPresent(
				sqlite,
				sqlitePath,
				"idx_question_requests_turn",
				"CREATE INDEX idx_question_requests_turn ON process_question_requests(turn_record_id)",
			);
		},
		apply(sqlite) {
			sqlite.exec(
				"ALTER TABLE process_question_requests RENAME TO process_question_requests_before_20260727",
			);
			sqlite.exec(definitionFor(schema.processQuestionRequests).sql);
			sqlite.exec(`INSERT INTO process_question_requests
				(id, instance_id, turn_record_id, tool_call_id, questions_json, status,
				 answers_json, asked_at, answered_at, answered_by_json, cancelled_at)
			SELECT id, instance_id, turn_record_id, tool_call_id, questions_json, status,
				answers_json, asked_at, answered_at, answered_by_json, cancelled_at
			FROM process_question_requests_before_20260727`);
			sqlite.exec("DROP TABLE process_question_requests_before_20260727");
			for (const statement of definitionFor(schema.processQuestionRequests).indexes.values()) {
				sqlite.exec(statement);
			}
		},
	},
	addTablesMigration(
		"20260726_add_sql_backed_skills",
		[schema.skills, schema.skillRevisions, schema.processSkills],
		(sqlite) =>
			existingTableSql(sqlite, "process_instances") !== null &&
			existingTableSql(sqlite, "skills") === null,
	),
	{
		id: "20260728_add_skill_catalog_and_invocations",
		tableNames: ["skills", "skill_catalog_entries", "skill_invocations"],
		matches: (sqlite) =>
			existingTableSql(sqlite, "skills") === null ||
			!tableHasColumn(sqlite, "skills", "registration_kind") ||
			existingTableSql(sqlite, "skill_catalog_entries") === null ||
			!tableHasColumn(sqlite, "skill_catalog_entries", "available") ||
			tableHasColumn(sqlite, "skill_catalog_entries", "skill_markdown") ||
			existingTableSql(sqlite, "skill_invocations") === null,
		apply(sqlite) {
			if (!tableHasColumn(sqlite, "skills", "registration_kind")) {
				sqlite.exec(
					"ALTER TABLE skills ADD COLUMN registration_kind text NOT NULL DEFAULT 'configuration'",
				);
			}
			if (existingTableSql(sqlite, "skill_catalog_entries") === null) {
				createTableWithIndexes(sqlite, schema.skillCatalogEntries);
			} else {
				if (!tableHasColumn(sqlite, "skill_catalog_entries", "available")) {
					sqlite.exec(
						"ALTER TABLE skill_catalog_entries ADD COLUMN available integer NOT NULL DEFAULT true",
					);
				}
				if (tableHasColumn(sqlite, "skill_catalog_entries", "skill_markdown")) {
					sqlite.exec("ALTER TABLE skill_catalog_entries DROP COLUMN skill_markdown");
				}
			}
			if (existingTableSql(sqlite, "skill_invocations") === null) {
				createTableWithIndexes(sqlite, schema.skillInvocations);
			}
		},
	},
	{
		id: "20261006_add_extension_skill_provenance",
		tableNames: ["skills", "skill_revisions"],
		matches: (sqlite) =>
			!tableHasColumn(sqlite, "skills", "owner_extension_id") ||
			!tableHasColumn(sqlite, "skill_revisions", "provenance_json"),
		apply(sqlite) {
			if (!tableHasColumn(sqlite, "skills", "owner_extension_id")) {
				sqlite.exec("ALTER TABLE skills ADD COLUMN owner_extension_id text");
			}
			if (!tableHasColumn(sqlite, "skill_revisions", "provenance_json")) {
				sqlite.exec("ALTER TABLE skill_revisions ADD COLUMN provenance_json text");
			}
		},
	},
	addTablesMigration(
		"20260729_add_skill_revision_dependencies",
		[schema.skillRevisionDependencies],
		(sqlite) => existingTableSql(sqlite, "skill_revision_dependencies") === null,
	),
	addTablesMigration(
		"20260726_add_process_question_requests",
		[schema.processQuestionRequests],
		(sqlite) => existingTableSql(sqlite, "process_question_requests") === null,
	),
	{
		id: "20260725_add_model_policy_provenance_and_future_blocks",
		tableNames: ["process_instances", "future_executions", "turn_records"],
		matches: (sqlite) =>
			!tableHasColumn(sqlite, "process_instances", "selected_turn_model_kind") &&
			!tableHasColumn(sqlite, "future_executions", "model_profile_id") &&
			!tableHasColumn(sqlite, "turn_records", "model_selection_kind"),
		apply(sqlite) {
			sqlite.exec(`
				ALTER TABLE process_instances ADD COLUMN selected_turn_model_kind text;
				ALTER TABLE future_executions ADD COLUMN model_profile_id text;
				ALTER TABLE future_executions ADD COLUMN model_selection_kind text;
				ALTER TABLE future_executions ADD COLUMN model_selection_source text;
				ALTER TABLE future_executions ADD COLUMN blocked_reason_json text;
				ALTER TABLE turn_records ADD COLUMN model_selection_kind text;
				ALTER TABLE turn_records ADD COLUMN model_selection_source text;
				UPDATE process_instances SET
					selected_turn_model_kind = CASE
						WHEN selected_turn_model_profile_id IS NULL THEN NULL
						WHEN selected_turn_model_source IN ('action_override','instance_turn_config','instance_default') THEN 'explicit'
						ELSE 'inherited' END,
					selected_turn_model_source = CASE
						WHEN selected_turn_model_profile_id IS NOT NULL AND (selected_turn_model_source IS NULL OR selected_turn_model_source NOT IN ('action_override','instance_turn_config','process_config_turn','instance_default','process_config_default','catalog_default')) THEN 'legacy_persisted'
						ELSE selected_turn_model_source END;
				UPDATE turn_records SET model_selection_kind = 'inherited', model_selection_source = 'legacy_persisted'
					WHERE model_profile_id IS NOT NULL;
			`);
		},
	},
	{
		id: "20260730_add_process_launch_intent",
		tableNames: ["process_instances", "process_launch_intents"],
		matches: (sqlite) =>
			!tableHasColumn(sqlite, "process_instances", "launch_intent_json") ||
			existingTableSql(sqlite, "process_launch_intents") !== null,
		apply(sqlite) {
			if (!tableHasColumn(sqlite, "process_instances", "launch_intent_json")) {
				sqlite.exec("ALTER TABLE process_instances ADD COLUMN launch_intent_json text");
			}
			if (existingTableSql(sqlite, "process_launch_intents") !== null) {
				sqlite.exec(`
					UPDATE process_instances
					SET launch_intent_json = (
						SELECT json_object(
							'launcherId', launcher_id,
							'launcherInput', json(launcher_input_json),
							'selectedSkillIds', json(selected_skill_ids_json)
						)
						FROM process_launch_intents
						WHERE instance_id = process_instances.id
					)
					WHERE launch_intent_json IS NULL
						AND id IN (SELECT instance_id FROM process_launch_intents);
					DROP TABLE process_launch_intents;
				`);
			}
		},
	},
	{
		id: "20260725_add_process_relations_and_tool_approvals",
		tableNames: ["process_relations", "process_tool_approval_requests"],
		matches: (sqlite) =>
			hasExistingSchema(sqlite) &&
			(existingTableSql(sqlite, "process_relations") === null ||
				existingTableSql(sqlite, "process_tool_approval_requests") === null),
		apply(sqlite) {
			if (existingTableSql(sqlite, "process_relations") === null) {
				createTableWithIndexes(sqlite, schema.processRelations);
			}
			if (existingTableSql(sqlite, "process_tool_approval_requests") === null) {
				createTableWithIndexes(sqlite, schema.processToolApprovalRequests);
			}
		},
	},
	{
		id: "20260724_remove_provider_credential_schema_version",
		tableNames: ["provider_credentials"],
		matches: (sqlite) =>
			normalizeSchemaSql(existingTableSql(sqlite, "provider_credentials") ?? "") ===
			normalizeSchemaSql(PROVIDER_CREDENTIALS_WITH_SCHEMA_VERSION_SQL),
		apply(sqlite) {
			sqlite.exec(
				"ALTER TABLE provider_credentials RENAME TO provider_credentials_before_20260724",
			);
			sqlite.exec(definitionFor(schema.providerCredentials).sql);
			sqlite.exec(`INSERT INTO provider_credentials
				(provider_id, revision, encrypted_payload, created_at, updated_at)
			SELECT provider_id, revision, encrypted_payload, created_at, updated_at
			FROM provider_credentials_before_20260724`);
			sqlite.exec("DROP TABLE provider_credentials_before_20260724");
		},
	},
	{
		// Runs before 20260821 so its legacy turn_records validation sees these columns.
		id: "20260922_add_mapped_llm_runs",
		tableNames: ["mapped_llm_runs", "mapped_llm_items", "turn_records", "turn_start_records"],
		matches: (sqlite) =>
			hasExistingSchema(sqlite) &&
			(existingTableSql(sqlite, "mapped_llm_runs") === null ||
				existingTableSql(sqlite, "mapped_llm_items") === null ||
				!tableHasColumn(sqlite, "turn_records", "mapped_run_id") ||
				!tableHasColumn(sqlite, "turn_start_records", "mapped_run_id")),
		apply(sqlite) {
			for (const table of ["turn_records", "turn_start_records"]) {
				if (!tableHasColumn(sqlite, table, "mapped_run_id")) {
					sqlite.exec(`ALTER TABLE ${table} ADD COLUMN mapped_run_id text;
						ALTER TABLE ${table} ADD COLUMN mapped_item_key text;
						ALTER TABLE ${table} ADD COLUMN mapped_item_index integer;`);
				}
			}
			if (existingTableSql(sqlite, "mapped_llm_runs") === null) {
				createTableWithIndexes(sqlite, schema.mappedLlmRuns);
			}
			if (existingTableSql(sqlite, "mapped_llm_items") === null) {
				createTableWithIndexes(sqlite, schema.mappedLlmItems);
			}
		},
	},
	{
		id: "20260821_remove_server_automatic_execution",
		tableNames: ["process_instances", "turn_records"],
		matches: (sqlite) =>
			tableHasColumn(sqlite, "process_instances", "current_server_turn_record_id") ||
			(existingTableSql(sqlite, "turn_records") ?? "").includes("server_automatic"),
		validateSource(sqlite, sqlitePath) {
			// Earlier migrations restore model provenance and launch-intent columns first.
			// Validate the complete source before rebuilding either table loses its DDL.
			const legacyProcessSql = definitionFor(schema.processInstances)
				.sql.replace("(\n", "(\ncurrent_server_turn_record_id text,\n")
				.replace(
					/\n\)$/,
					`,
				CONSTRAINT process_instances_one_current_execution CHECK (not ("process_instances"."current_worker_start_id" is not null and "process_instances"."current_server_turn_record_id" is not null)),
				CONSTRAINT fk_process_instances_server_turn FOREIGN KEY (id, current_server_turn_record_id) REFERENCES turn_records(instance_id, id)
				)`,
				);
			const legacyTurnSql = definitionFor(schema.turnRecords).sql.replace(
				"in ('llm', 'human', 'external', 'automatic')",
				"in ('llm', 'human', 'external', 'automatic', 'server_automatic')",
			);
			for (const [table, expectedSql] of [
				[schema.processInstances, legacyProcessSql],
				[schema.turnRecords, legacyTurnSql],
			] as const) {
				const indexes = new Map(definitionFor(table).indexes);
				// The separate 20261005 history migration runs after this rebuild.
				if (table === schema.turnRecords && !hasIndex(sqlite, "idx_turn_records_page"))
					indexes.delete("idx_turn_records_page");
				assertMigrationSource(sqlite, sqlitePath, getTableName(table), expectedSql, [
					...indexes.values(),
				]);
			}
		},
		apply(sqlite) {
			const endedAt = new Date().toISOString();
			sqlite
				.prepare(`UPDATE turn_records
					SET status = 'failed',
						error_summary = coalesce(error_summary, 'Server-automatic execution was removed'),
						ended_at = coalesce(ended_at, ?)
					WHERE turn_type = 'server_automatic' AND status = 'running'`)
				.run(endedAt);
			sqlite
				.prepare(`UPDATE process_instances
					SET lifecycle_status = 'aborted',
						closed_at = coalesce(closed_at, ?),
						updated_at = ?
					WHERE current_server_turn_record_id IS NOT NULL`)
				.run(endedAt, endedAt);
			sqlite
				.prepare(`INSERT INTO worker_leases
					(id, instance_id, worker_id, state, started_at, exited_at)
				SELECT 'wkr_migrated_20260821_' || id, instance_id,
					'server-automatic-migration:' || id, 'exited', started_at, coalesce(ended_at, ?)
				FROM turn_records WHERE turn_type = 'server_automatic'`)
				.run(endedAt);
			sqlite
				.prepare(`INSERT INTO turn_start_records
					(id, instance_id, turn_id, turn_type, proposed_turn_record_id, start_kind,
					 state_json, created_at, updated_at)
				SELECT 'tsr_migrated_20260821_' || id, instance_id, turn_id, 'automatic', id,
					'selected_turn',
					json_object(
						'kind', 'accepted',
						'start', json_object('kind', 'automatic'),
						'turnRecordId', id,
						'acceptedWorkerLeaseId', 'wkr_migrated_20260821_' || id,
						'acceptedAt', coalesce(ended_at, ?)
					),
					started_at, coalesce(ended_at, ?)
				FROM turn_records WHERE turn_type = 'server_automatic'`)
				.run(endedAt, endedAt);
			const stagedProcesses = "staged_process_instances_20260821";
			const stagedTurns = "staged_turn_records_20260821";
			sqlite.exec(`
				CREATE TEMP TABLE ${stagedProcesses} AS
				SELECT id, process_id, selected_turn_id, lifecycle_status, current_worker_start_id,
					plan_revision, title, external_id, external_url, metadata, default_model_profile_id,
					turn_configs_json, selected_turn_model_profile_id, params_json, state_json,
					created_at, updated_at, closed_at, initial_default_model_profile_id,
					selected_turn_model_source, selected_turn_model_kind, launch_intent_json
				FROM process_instances;

				CREATE TEMP TABLE ${stagedTurns} AS
				SELECT id, instance_id, turn_id,
					CASE turn_type WHEN 'server_automatic' THEN 'automatic' ELSE turn_type END AS turn_type,
					status, attempt_number, parent_turn_record_id,
					CASE turn_type
						WHEN 'server_automatic' THEN 'tsr_migrated_20260821_' || id
						ELSE turn_start_record_id
					END AS turn_start_record_id,
					CASE turn_type
						WHEN 'server_automatic' THEN 'wkr_migrated_20260821_' || id
						ELSE accepted_worker_lease_id
					END AS accepted_worker_lease_id,
					path_type, fork_pi_entry_id, result_pi_entry_id,
					model_profile_id, turn_result_markdown, error_summary, error_class, started_at,
					ended_at, model_selection_kind, model_selection_source
				FROM turn_records;

				DROP TABLE turn_records;
				DROP TABLE process_instances;
			`);
			sqlite.exec(definitionFor(schema.processInstances).sql);
			sqlite.exec(definitionFor(schema.turnRecords).sql);
			sqlite.exec(`
				INSERT INTO process_instances (
					id, process_id, selected_turn_id, lifecycle_status, current_worker_start_id,
					plan_revision, title, external_id, external_url, metadata, default_model_profile_id,
					turn_configs_json, selected_turn_model_profile_id, params_json, state_json,
					created_at, updated_at, closed_at, initial_default_model_profile_id,
					selected_turn_model_source, selected_turn_model_kind, launch_intent_json
				)
				SELECT * FROM ${stagedProcesses};

				INSERT INTO turn_records (
					id, instance_id, turn_id, turn_type, status, attempt_number, parent_turn_record_id,
					turn_start_record_id, accepted_worker_lease_id, path_type, fork_pi_entry_id,
					result_pi_entry_id, model_profile_id, turn_result_markdown, error_summary,
					error_class, started_at, ended_at, model_selection_kind, model_selection_source
				)
				SELECT * FROM ${stagedTurns};
				DROP TABLE ${stagedProcesses};
				DROP TABLE ${stagedTurns};
			`);
			for (const table of [schema.processInstances, schema.turnRecords]) {
				for (const statement of definitionFor(table).indexes.values()) sqlite.exec(statement);
			}
		},
	},
	{
		id: "20261005_add_process_history_indexes",
		tableNames: [],
		legacyIndexNames: [...HISTORY_INDEXES, "idx_leaf_outcomes_anchored"],
		matches(sqlite) {
			return (
				hasExistingSchema(sqlite) &&
				(hasIndex(sqlite, "idx_leaf_outcomes_anchored") ||
					HISTORY_INDEXES.some((name) => !hasIndex(sqlite, name)))
			);
		},
		validateSource(sqlite, sqlitePath) {
			assertIndexIfPresent(
				sqlite,
				sqlitePath,
				"idx_leaf_outcomes_anchored",
				"CREATE INDEX idx_leaf_outcomes_anchored ON process_leaf_outcome_snapshots(instance_id, anchored_at)",
			);
		},
		apply(sqlite) {
			for (const name of HISTORY_INDEXES) createIndex(sqlite, name);
			sqlite.exec("DROP INDEX IF EXISTS idx_leaf_outcomes_anchored");
		},
	},
	{
		id: "20261214_drop_process_title_jobs",
		tableNames: ["process_title_jobs"],
		legacyIndexNames: Object.keys(TITLE_JOB_INDEXES),
		matches: (sqlite) => existingTableSql(sqlite, "process_title_jobs") !== null,
		validateSource(sqlite, sqlitePath) {
			const hasLaunch = tableHasColumn(sqlite, "process_title_jobs", "launch_run_id");
			assertMigrationSource(
				sqlite,
				sqlitePath,
				"process_title_jobs",
				`CREATE TABLE process_title_jobs (
				id text PRIMARY KEY NOT NULL,
				target_kind text NOT NULL,
				process_definition_id text NOT NULL,
				process_instance_id text REFERENCES process_instances(id) ON DELETE CASCADE,
				future_execution_id text REFERENCES future_executions(id) ON DELETE CASCADE,
				${hasLaunch ? "launch_run_id text REFERENCES launch_runs(id) ON DELETE SET NULL," : ""}
				model_profile_id text NOT NULL,
				prompt text NOT NULL,
				expected_payload_json text,
				status text NOT NULL,
				attempt_count integer NOT NULL DEFAULT 0,
				max_attempts integer NOT NULL,
				next_run_at text NOT NULL,
				last_error text,
				created_at text NOT NULL,
				updated_at text NOT NULL
			)`,
				Object.entries(TITLE_JOB_INDEXES)
					.filter(([name]) => hasLaunch || name !== "idx_process_title_jobs_launch_run")
					.map(([name, columns]) => `CREATE INDEX ${name} ON process_title_jobs(${columns})`),
			);
		},
		apply(sqlite) {
			sqlite.exec("DROP TABLE IF EXISTS process_title_jobs");
		},
	},
	{
		id: "20270102_unique_launch_idempotency_key",
		tableNames: [],
		legacyIndexNames: [LAUNCH_KEY_INDEX],
		matches: (sqlite) =>
			existingTableSql(sqlite, "launch_runs") !== null &&
			!hasIndex(sqlite, LAUNCH_KEY_INDEX) &&
			!hasIndex(sqlite, LEGACY_LAUNCH_KEY_INDEX),
		validateSource(sqlite, sqlitePath, backupPath) {
			const duplicate = sqlite
				.prepare(`SELECT 1 FROM launch_runs
					WHERE idempotency_key IS NOT NULL
					GROUP BY idempotency_key HAVING COUNT(*) > 1 LIMIT 1`)
				.get();
			if (duplicate)
				throw new Error(
					`Duplicate launch idempotency keys at ${sqlitePath}. The backup is at ${backupPath}. ` +
						"Review the affected launch_runs with the server stopped before retrying. No keys were changed.",
				);
		},
		apply(sqlite) {
			createIndex(sqlite, LAUNCH_KEY_INDEX);
		},
	},
	{
		// The original 20260826 operator SQL used an inline UNIQUE constraint
		// plus a redundant index. Only this exact variant needs a table rebuild.
		id: "20270102_normalize_operator_launch_idempotency_key",
		tableNames: ["launch_runs"],
		legacyIndexNames: [LEGACY_LAUNCH_KEY_INDEX],
		matches: (sqlite) =>
			hasIndex(sqlite, LEGACY_LAUNCH_KEY_INDEX) && !hasIndex(sqlite, LAUNCH_KEY_INDEX),
		validateSource(sqlite, sqlitePath) {
			const { sql, indexes } = definitionFor(schema.launchRuns);
			assertMigrationSource(
				sqlite,
				sqlitePath,
				"launch_runs",
				sql.replace("idempotency_key text,", "idempotency_key text UNIQUE,"),
				[...indexes].map(([name, statement]) =>
					name === LAUNCH_KEY_INDEX
						? "CREATE INDEX idx_launch_runs_idempotency_key ON launch_runs(idempotency_key)"
						: statement,
				),
			);
		},
		apply(sqlite) {
			const columns = Object.values(getTableColumns(schema.launchRuns))
				.map((column) => column.name)
				.join(", ");
			sqlite.exec(`
				CREATE TEMP TABLE staged_launch_runs AS SELECT rowid AS old_rowid, ${columns} FROM launch_runs;
				DROP TABLE launch_runs;
			`);
			createTableWithIndexes(sqlite, schema.launchRuns);
			sqlite.exec(`
				INSERT INTO launch_runs (rowid, ${columns}) SELECT old_rowid, ${columns} FROM staged_launch_runs;
				DROP TABLE staged_launch_runs;
			`);
		},
	},
];

function inSchemaTransaction(sqlite: DatabaseSync, sqlitePath: string, apply: () => void) {
	sqlite.exec("BEGIN");
	try {
		apply();
		assertBaselineSchema(sqlite, sqlitePath);
		const violations = sqlite.prepare("PRAGMA foreign_key_check").all();
		if (violations.length > 0) {
			throw new Error(`SQLite migration produced ${violations.length} foreign-key violation(s)`);
		}
		sqlite.exec("COMMIT");
	} catch (error) {
		sqlite.exec("ROLLBACK");
		throw error;
	}
}

/** @internal */
export function applyKnownMigrations(
	sqlite: DatabaseSync,
	sqlitePath: string,
	backupSqlite: (sqlite: DatabaseSync, sqlitePath: string) => string,
): AppliedMigrationSummary | null {
	const migrations = KNOWN_MIGRATIONS.filter((migration) => migration.matches(sqlite));
	if (migrations.length === 0) return null;

	const migratingTables = new Set(migrations.flatMap((migration) => migration.tableNames));
	const migratingLegacyIndexes = new Set(
		migrations.flatMap((migration) => migration.legacyIndexNames ?? []),
	);
	assertBaselineSchema(sqlite, sqlitePath, migratingTables, migratingLegacyIndexes);
	const backupPath = backupSqlite(sqlite, sqlitePath);
	sqlite.exec("PRAGMA foreign_keys = OFF");
	try {
		inSchemaTransaction(sqlite, sqlitePath, () => {
			for (const migration of migrations) {
				migration.validateSource?.(sqlite, sqlitePath, backupPath);
				migration.apply(sqlite);
			}
		});
	} finally {
		sqlite.exec("PRAGMA foreign_keys = ON");
	}
	return { backupPath, migrationIds: migrations.map((migration) => migration.id) };
}

/** @internal */
export function initializeSchema(sqlite: DatabaseSync, opts: InitializeSchemaOptions = {}) {
	const sqlitePath = opts.sqlitePath ?? ":memory:";
	if (hasExistingSchema(sqlite)) return assertBaselineSchema(sqlite, sqlitePath);
	inSchemaTransaction(sqlite, sqlitePath, () => {
		for (const { sql } of baseline.tables.values()) sqlite.exec(sql);
		for (const sql of baseline.indexes.values()) sqlite.exec(sql);
	});
}
