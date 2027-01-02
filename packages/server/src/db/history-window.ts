import { and, gte, lt, lte } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";

/** @internal */
export interface HistoryWindow {
	since?: string;
	/** Page boundaries assign timestamp ties to the newer page. @internal */
	before?: string;
	/** Startup evidence includes all starts tied with the first acceptance. @internal */
	until?: string;
}

/** @internal */
export function historyWindow(column: SQLiteColumn, window?: HistoryWindow) {
	return and(
		window?.since ? gte(column, window.since) : undefined,
		window?.before ? lt(column, window.before) : undefined,
		window?.until ? lte(column, window.until) : undefined,
	);
}
