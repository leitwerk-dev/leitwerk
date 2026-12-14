import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { drizzle } from "drizzle-orm/node-sqlite";
import {
	assertBaselineSchema,
	DatabaseSchemaMismatchError,
	hasExistingSchema,
	initializeSchema,
	applyKnownMigrations as runKnownMigrations,
} from "./migrations.js";

export type { AppliedMigrationSummary, InitializeSchemaOptions } from "./migrations.js";
export { DatabaseSchemaMismatchError, initializeSchema };

/** @public */
export type LeitwerkDb = ReturnType<typeof drizzle>;

/** @internal */
export interface DatabaseOptions {
	/** @internal */
	sqlitePath: string;
	/** @internal */
	enableWAL?: boolean;
}

function backupSqliteFiles(sqlite: DatabaseSync, sqlitePath: string): string {
	const stamp = new Date().toISOString().replaceAll(/[:.]/g, "-");
	const backupDir = join(dirname(sqlitePath), "backups");
	mkdirSync(backupDir, { recursive: true });
	const backupBasePath = join(backupDir, `${basename(sqlitePath)}.${stamp}.bak`);

	// Fold committed WAL pages into the main file before taking the startup copy.
	sqlite.prepare("PRAGMA wal_checkpoint(TRUNCATE)").all();
	for (const suffix of ["", "-wal", "-shm"]) {
		const source = `${sqlitePath}${suffix}`;
		if (existsSync(source)) copyFileSync(source, `${backupBasePath}${suffix}`);
	}
	return backupBasePath;
}

/** @internal */
export function applyKnownMigrations(sqlite: DatabaseSync, sqlitePath: string) {
	return runKnownMigrations(sqlite, sqlitePath, backupSqliteFiles);
}

/** @internal */
export function createDatabase(opts: DatabaseOptions) {
	const fileBacked = opts.sqlitePath !== ":memory:";
	const existingFileBackedDatabase = fileBacked && existsSync(opts.sqlitePath);
	if (fileBacked) {
		mkdirSync(dirname(opts.sqlitePath), { recursive: true });
	}

	const sqlite = new DatabaseSync(opts.sqlitePath, { timeout: 5_000 });
	try {
		if (opts.enableWAL !== false) {
			sqlite.prepare("PRAGMA journal_mode = WAL").get();
		}
		sqlite.exec("PRAGMA foreign_keys = ON");

		if (existingFileBackedDatabase && hasExistingSchema(sqlite)) {
			const applied = applyKnownMigrations(sqlite, opts.sqlitePath);
			if (applied) {
				console.info(
					`[database] Applied SQLite migration(s): ${applied.migrationIds.join(", ")}. Backup: ${applied.backupPath}`,
				);
			}
			assertBaselineSchema(sqlite, opts.sqlitePath);
		} else {
			initializeSchema(sqlite, { sqlitePath: opts.sqlitePath });
		}
		return drizzle({ client: sqlite });
	} catch (error) {
		sqlite.close();
		throw error;
	}
}

/** @internal */
export function createInMemoryDatabase() {
	return createDatabase({ sqlitePath: ":memory:", enableWAL: false });
}

/** @internal */
export function closeDatabase(db: LeitwerkDb): void {
	const sqlite = (db as unknown as { $client?: DatabaseSync }).$client;
	sqlite?.close();
}
