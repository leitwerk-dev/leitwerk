import { and, desc, eq } from "drizzle-orm";
import type { LeitwerkDb } from "./database.js";
import { generateId, now, pruneExcessRows } from "./repo-helpers.js";
import * as s from "./schema.js";

/** @internal */
export interface LauncherRecentValue {
	/** @internal */
	id: string;
	/** @internal */
	launcherId: string;
	/** @internal */
	fieldId: string;
	/** @internal */
	value: string;
	/** @internal */
	createdAt: string;
	/** @internal */
	updatedAt: string;
}

/** @internal */
export function createLauncherRecentValueRepo(db: LeitwerkDb) {
	return {
		/** @internal */
		listByLauncher(launcherId: string): LauncherRecentValue[] {
			return db
				.select()
				.from(s.launcherRecentValues)
				.where(eq(s.launcherRecentValues.launcherId, launcherId))
				.orderBy(desc(s.launcherRecentValues.updatedAt), desc(s.launcherRecentValues.createdAt))
				.all();
		},

		/** @internal */
		recordValue(input: {
			/** @internal */
			launcherId: string;
			/** @internal */
			fieldId: string;
			/** @internal */
			value: string;
			/** @internal */
			limit?: number;
		}): LauncherRecentValue {
			const ts = now();
			const row = db
				.insert(s.launcherRecentValues)
				.values({
					id: generateId("lrv"),
					launcherId: input.launcherId,
					fieldId: input.fieldId,
					value: input.value,
					createdAt: ts,
					updatedAt: ts,
				})
				.onConflictDoUpdate({
					target: [
						s.launcherRecentValues.launcherId,
						s.launcherRecentValues.fieldId,
						s.launcherRecentValues.value,
					],
					set: { updatedAt: ts },
				})
				.returning()
				.get();
			this.pruneField(input.launcherId, input.fieldId, input.limit ?? 5);
			return row;
		},

		/** @internal */
		pruneField(launcherId: string, fieldId: string, limit = 5): void {
			pruneExcessRows(db, {
				table: s.launcherRecentValues,
				idCol: s.launcherRecentValues.id,
				updatedAtCol: s.launcherRecentValues.updatedAt,
				createdAtCol: s.launcherRecentValues.createdAt,
				where: and(
					eq(s.launcherRecentValues.launcherId, launcherId),
					eq(s.launcherRecentValues.fieldId, fieldId),
				),
				limit,
			});
		},
	};
}
