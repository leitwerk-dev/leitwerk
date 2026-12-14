import { and, desc, eq } from "drizzle-orm";
import type { LeitwerkDb } from "./database.js";
import { generateId, now, pruneExcessRows } from "./repo-helpers.js";
import * as s from "./schema.js";

/** @internal */
export interface TicketDestinationRecent {
	/** @internal */
	id: string;
	/** @internal */
	actorKey: string;
	/** @internal */
	toolName: string;
	/** @internal */
	destinationId: string;
	/** @internal */
	createdAt: string;
	/** @internal */
	updatedAt: string;
}

/** @internal */
export function createTicketDestinationRecentRepo(db: LeitwerkDb) {
	return {
		/** @internal */
		list(actorKey: string, toolName: string, limit = 5): TicketDestinationRecent[] {
			return db
				.select()
				.from(s.ticketDestinationRecents)
				.where(
					and(
						eq(s.ticketDestinationRecents.actorKey, actorKey),
						eq(s.ticketDestinationRecents.toolName, toolName),
					),
				)
				.orderBy(
					desc(s.ticketDestinationRecents.updatedAt),
					desc(s.ticketDestinationRecents.createdAt),
				)
				.limit(limit)
				.all();
		},

		/** @internal */
		record(input: {
			/** @internal */
			actorKey: string;
			/** @internal */
			toolName: string;
			/** @internal */
			destinationId: string;
			/** @internal */
			limit?: number;
		}): TicketDestinationRecent {
			const updatedAt = now();
			const row = db
				.insert(s.ticketDestinationRecents)
				.values({
					id: generateId("tdr"),
					actorKey: input.actorKey,
					toolName: input.toolName,
					destinationId: input.destinationId,
					createdAt: updatedAt,
					updatedAt,
				})
				.onConflictDoUpdate({
					target: [
						s.ticketDestinationRecents.actorKey,
						s.ticketDestinationRecents.toolName,
						s.ticketDestinationRecents.destinationId,
					],
					set: { updatedAt },
				})
				.returning()
				.get();
			pruneExcessRows(db, {
				table: s.ticketDestinationRecents,
				idCol: s.ticketDestinationRecents.id,
				updatedAtCol: s.ticketDestinationRecents.updatedAt,
				createdAtCol: s.ticketDestinationRecents.createdAt,
				where: and(
					eq(s.ticketDestinationRecents.actorKey, input.actorKey),
					eq(s.ticketDestinationRecents.toolName, input.toolName),
				),
				limit: input.limit ?? 5,
			});
			return row;
		},
	};
}
