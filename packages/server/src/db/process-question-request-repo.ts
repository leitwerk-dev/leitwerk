import type { Actor, NormalizedQuestion, ProcessQuestionRequest } from "@leitwerk-dev/domain";
import { and, asc, eq, inArray, not, type SQL } from "drizzle-orm";
import type { LeitwerkDb } from "./database.js";
import { generateId, now } from "./repo-helpers.js";
import * as s from "./schema.js";

function map(row: typeof s.processQuestionRequests.$inferSelect): ProcessQuestionRequest {
	return {
		id: row.id,
		instanceId: row.instanceId,
		turnRecordId: row.turnRecordId,
		toolCallId: row.toolCallId,
		questions: row.questionsJson,
		status: row.status as ProcessQuestionRequest["status"],
		answers: row.answersJson ?? null,
		askedAt: row.askedAt,
		answeredAt: row.answeredAt ?? null,
		answeredBy: row.answeredByJson ?? null,
		cancelledAt: row.cancelledAt ?? null,
	};
}

/** @internal */
export interface CreateQuestionRequestInput {
	instanceId: string;
	turnRecordId: string;
	toolCallId: string;
	questions: readonly NormalizedQuestion[];
	askedAt?: string;
}

/** @internal */
export function createProcessQuestionRequestRepo(db: LeitwerkDb) {
	const getById = (id: string): ProcessQuestionRequest | null => {
		const row = db
			.select()
			.from(s.processQuestionRequests)
			.where(eq(s.processQuestionRequests.id, id))
			.get();
		return row ? map(row) : null;
	};
	const open = eq(s.processQuestionRequests.status, "open");
	const list = (instanceId?: string, filter?: SQL): ProcessQuestionRequest[] => {
		return db
			.select()
			.from(s.processQuestionRequests)
			.where(
				and(instanceId ? eq(s.processQuestionRequests.instanceId, instanceId) : undefined, filter),
			)
			.orderBy(asc(s.processQuestionRequests.askedAt))
			.all()
			.map(map);
	};
	return {
		/** @internal */
		getById,
		/** @internal */
		listByInstance: (instanceId: string) => list(instanceId),
		/** Trace reads recorded evidence. Open requests come from the live process snapshot. @internal */
		listRecordedByTurn: (instanceId: string, turnRecordId: string) =>
			list(instanceId, and(eq(s.processQuestionRequests.turnRecordId, turnRecordId), not(open))),
		/** @internal */
		listOpen: (instanceId?: string) => list(instanceId, open),
		/** A pending request stays actionable even if its turn precedes the page. @internal */
		listForTimeline(instanceId: string, turnRecordIds: readonly string[]) {
			if (!turnRecordIds.length) return list(instanceId, open);
			const requests = s.processQuestionRequests;
			const owner = eq(requests.instanceId, instanceId);
			// Separate the status and turn lookups so each can use its own index.
			const matching = (filter: SQL | undefined) =>
				db.select().from(requests).where(and(owner, filter));
			return matching(open)
				.unionAll(matching(and(not(open), inArray(requests.turnRecordId, turnRecordIds))))
				.orderBy(asc(requests.askedAt))
				.all()
				.map(map);
		},
		/** @internal */
		createIdempotent(input: CreateQuestionRequestInput): {
			/** @internal */
			kind: "created" | "replay";
			/** @internal */
			request: ProcessQuestionRequest;
		} {
			const existingRow = db
				.select()
				.from(s.processQuestionRequests)
				.where(
					and(
						eq(s.processQuestionRequests.instanceId, input.instanceId),
						eq(s.processQuestionRequests.turnRecordId, input.turnRecordId),
						eq(s.processQuestionRequests.toolCallId, input.toolCallId),
					),
				)
				.get();
			if (existingRow) {
				const existing = map(existingRow);
				if (JSON.stringify(existing.questions) !== JSON.stringify(input.questions)) {
					throw new Error("Question request correlation was replayed with different questions");
				}
				return { kind: "replay", request: existing };
			}
			const row = db
				.insert(s.processQuestionRequests)
				.values({
					id: generateId("qst"),
					instanceId: input.instanceId,
					turnRecordId: input.turnRecordId,
					toolCallId: input.toolCallId,
					questionsJson: [...input.questions],
					askedAt: input.askedAt ?? now(),
				})
				.returning()
				.get();
			return { kind: "created", request: map(row) };
		},
		/** @internal */
		answer(input: {
			/** @internal */
			id: string;
			/** @internal */
			answers: readonly string[];
			/** @internal */
			actor: Actor;
			/** @internal */
			answeredAt?: string;
		}): ProcessQuestionRequest | null {
			const row = db
				.update(s.processQuestionRequests)
				.set({
					status: "answered",
					answersJson: [...input.answers],
					answeredAt: input.answeredAt ?? now(),
					answeredByJson: input.actor,
				})
				.where(
					and(
						eq(s.processQuestionRequests.id, input.id),
						eq(s.processQuestionRequests.status, "open"),
					),
				)
				.returning()
				.get();
			return row ? map(row) : null;
		},
		/** @internal */
		cancelOpenByTurn(instanceId: string, turnRecordId: string): number {
			return Number(
				db
					.update(s.processQuestionRequests)
					.set({ status: "cancelled", cancelledAt: now() })
					.where(
						and(
							eq(s.processQuestionRequests.instanceId, instanceId),
							eq(s.processQuestionRequests.turnRecordId, turnRecordId),
							eq(s.processQuestionRequests.status, "open"),
						),
					)
					.run().changes,
			);
		},
	};
}
