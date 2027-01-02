import { getColumnTable, getTableName, is, SQL } from "drizzle-orm";
import {
	getTableConfig,
	type SQLiteColumn,
	SQLiteDialect,
	SQLiteTable,
} from "drizzle-orm/sqlite-core";

const sqliteDialect = new SQLiteDialect();

function renderSql(value: SQL): string {
	const query = sqliteDialect.sqlToQuery(value);
	if (query.params.length > 0) throw new Error("DDL constraints must not contain bound parameters");
	return query.sql;
}

function sqlStringLiteral(value: string): string {
	return `'${value.replaceAll("'", "''")}'`;
}

function defaultLiteral(column: SQLiteColumn): string {
	const raw = column.default;
	if (is(raw, SQL)) throw new Error(`Unsupported SQLite default expression on ${column.name}`);
	// Keep the existing TRUE/FALSE spelling, including on migrated tables.
	if (column.dataType === "boolean" && typeof raw === "boolean") return String(raw);
	const value: unknown = column.mapToDriverValue(raw);
	if (typeof value === "number" && Number.isFinite(value)) return String(value);
	if (typeof value === "string") return sqlStringLiteral(value);
	throw new Error(`Unsupported SQLite default on ${column.name}`);
}

function columnDefinition(column: SQLiteColumn, reference?: string): string {
	if (column.isUnique) throw new Error(`Use a named uniqueIndex for ${column.name}`);
	if (
		column.generated ||
		column.generatedIdentity ||
		column.defaultFn ||
		column.onUpdateFn ||
		("autoIncrement" in column && column.autoIncrement)
	)
		throw new Error(`Unsupported SQLite column generation on ${column.name}`);
	const parts = [column.name, column.getSQLType()];
	if (column.primary) parts.push("PRIMARY KEY");
	if (column.notNull) parts.push("NOT NULL");
	if (column.default !== undefined) parts.push(`DEFAULT ${defaultLiteral(column)}`);
	if (reference) parts.push(reference);
	return parts.join(" ");
}

function tableDefinition(table: SQLiteTable, extraConstraints: readonly string[] = []) {
	const config = getTableConfig(table);
	const { name } = config;
	if (config.uniqueConstraints.length || config.primaryKeys.length)
		throw new Error(
			`Unsupported table constraint on ${name}. Use column primary keys and named unique indexes.`,
		);

	const references = new Map<string, string>();
	const constraints: string[] = [];
	for (const fk of config.foreignKeys) {
		const ref = fk.reference();
		const destination = getTableName(ref.foreignTable);
		const columns = ref.foreignColumns.map((column) => column.name).join(", ");
		const clause = [`REFERENCES ${destination}(${columns})`];
		if (fk.onDelete) clause.push(`ON DELETE ${fk.onDelete.toUpperCase()}`);
		if (fk.onUpdate) clause.push(`ON UPDATE ${fk.onUpdate.toUpperCase()}`);
		const source = ref.columns.map((column) => column.name).join(", ");
		if (ref.columns.length === 1 && !ref.name && !references.has(source)) {
			references.set(source, clause.join(" "));
		} else {
			const prefix = ref.name ? `CONSTRAINT ${ref.name} ` : "";
			constraints.push(`${prefix}FOREIGN KEY (${source}) ${clause.join(" ")}`);
		}
	}
	for (const check of config.checks)
		constraints.push(`CONSTRAINT ${check.name} CHECK (${renderSql(check.value)})`);
	const definitions = [
		...config.columns.map((column) => columnDefinition(column, references.get(column.name))),
		...constraints,
		...extraConstraints,
	];
	const sql = `CREATE TABLE IF NOT EXISTS ${name} (\n\t${definitions.join(",\n\t")}\n)`;
	const indexes = new Map<string, string>();
	for (const { config: index } of config.indexes) {
		if (indexes.has(index.name)) throw new Error(`Duplicate SQLite index ${index.name}`);
		const columns = index.columns.map((column) => {
			if (is(column, SQL) || getColumnTable(column) !== table)
				throw new Error(`Unsupported SQLite index expression in ${index.name}`);
			return column.name;
		});
		const unique = index.unique ? "UNIQUE " : "";
		const where = index.where ? ` WHERE ${renderSql(index.where)}` : "";
		indexes.set(
			index.name,
			`CREATE ${unique}INDEX IF NOT EXISTS ${index.name} ON ${name}(${columns.join(", ")})${where}`,
		);
	}
	return { name, sql, indexes };
}

/** Creation, migration and drift checks consume the same set of declared tables and indexes. @internal */
export function compileSchema(
	declarations: Readonly<Record<string, SQLiteTable>>,
	constraints: Readonly<Record<string, readonly string[]>>,
) {
	const tables = new Map<string, ReturnType<typeof tableDefinition>>();
	const indexes = new Map<string, string>();
	for (const [key, table] of Object.entries(declarations)) {
		if (!is(table, SQLiteTable)) throw new Error(`Unsupported SQLite declaration ${key}`);
		const definition = tableDefinition(table, constraints[getTableName(table)]);
		if (tables.has(definition.name)) throw new Error(`Duplicate SQLite table ${definition.name}`);
		tables.set(definition.name, definition);
		for (const [name, sql] of definition.indexes) {
			if (indexes.has(name)) throw new Error(`Duplicate SQLite index ${name}`);
			indexes.set(name, sql);
		}
	}
	for (const name of Object.keys(constraints)) {
		if (!tables.has(name)) throw new Error(`Unknown SQLite table in constraints: ${name}`);
	}
	return { tables, indexes };
}
