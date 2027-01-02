import { sql } from "drizzle-orm";
import { index, integer, primaryKey, sqliteTable, text, unique } from "drizzle-orm/sqlite-core";
import { expect, it } from "vitest";
import { compileSchema } from "./schema-ddl.js";

it.each([
	["inline unique", sqliteTable("sample", { key: text("key").unique() })],
	["table unique", sqliteTable("sample", { key: text("key") }, (t) => [unique().on(t.key)])],
	[
		"composite primary key",
		sqliteTable("sample", { a: text("a"), b: text("b") }, (t) => [
			primaryKey({ columns: [t.a, t.b] }),
		]),
	],
	[
		"autoincrement",
		sqliteTable("sample", { id: integer("id").primaryKey({ autoIncrement: true }) }),
	],
	["runtime default", sqliteTable("sample", { key: text("key").$defaultFn(() => "key") })],
	["SQL default", sqliteTable("sample", { key: text("key").default(sql`CURRENT_TIMESTAMP`) })],
	[
		"index expression",
		sqliteTable("sample", { key: text("key") }, (t) => [index("idx").on(sql`lower(${t.key})`)]),
	],
] as const)("rejects an unsupported %s instead of silently omitting it", (_feature, table) => {
	expect(() => compileSchema({ table }, {})).toThrow(/Unsupported|named uniqueIndex/);
});
