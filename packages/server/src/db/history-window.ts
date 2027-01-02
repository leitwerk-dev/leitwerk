import { and, eq, gte, inArray, lte, not } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
import type { processQuestionRequests, processToolApprovalRequests } from "./schema.js";

/** @internal */
export interface HistoryWindow {
	since?: string;
	until?: string;
}

/** @internal */
export function historyWindow(column: SQLiteColumn, window?: HistoryWindow) {
	return and(
		window?.since ? gte(column, window.since) : undefined,
		window?.until ? lte(column, window.until) : undefined,
	);
}

/** Keep open requests on every page. Only read resolved requests for visible turns. @internal */
export function timelineRequestScope(
	requests: typeof processQuestionRequests | typeof processToolApprovalRequests,
	instanceId: string,
	turnRecordIds: readonly string[],
) {
	const owner = eq(requests.instanceId, instanceId);
	const open = eq(requests.status, "open");
	// Keep these disjoint so UNION ALL can use the status and turn indexes separately.
	return {
		pending: and(owner, open),
		recorded: and(owner, not(open), inArray(requests.turnRecordId, turnRecordIds)),
	};
}
