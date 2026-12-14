import type { MappedTurnItemRef } from "@leitwerk-dev/domain";
import { desc, inArray, type SQL } from "drizzle-orm";
import type { SQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core";
import type { LeitwerkDb } from "./database.js";

export function mappedItemRef(row: {
	mappedRunId: string | null;
	mappedItemKey: string | null;
	mappedItemIndex: number | null;
}): MappedTurnItemRef | null {
	return row.mappedRunId !== null && row.mappedItemKey !== null && row.mappedItemIndex !== null
		? { runId: row.mappedRunId, itemKey: row.mappedItemKey, itemIndex: row.mappedItemIndex }
		: null;
}

export function generateId(prefix: string): string {
	const ts = Date.now().toString(36);
	const rand = Math.random().toString(36).slice(2, 10);
	return `${prefix}_${ts}${rand}`;
}

export function now(): string {
	return new Date().toISOString();
}

export function sqliteLikePatterns(value: string | undefined): string[] {
	return (value?.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean) ?? []).map(
		(term) => `%${term.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_")}%`,
	);
}

/** @internal */
export function pruneExcessRows(
	db: LeitwerkDb,
	input: {
		table: SQLiteTable;
		idCol: SQLiteColumn;
		updatedAtCol: SQLiteColumn;
		createdAtCol: SQLiteColumn;
		where: SQL | undefined;
		limit: number;
	},
): void {
	const staleIds = db
		.select({ id: input.idCol })
		.from(input.table)
		.where(input.where)
		.orderBy(desc(input.updatedAtCol), desc(input.createdAtCol))
		.all()
		.slice(input.limit)
		.map((row) => row.id as string);
	if (staleIds.length > 0) {
		db.delete(input.table).where(inArray(input.idCol, staleIds)).run();
	}
}
