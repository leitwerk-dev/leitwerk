import type { Actor, NormalizedQuestion, ProcessQuestionRequest } from "@leitwerk-dev/domain";
import { and, asc, eq, inArray } from "drizzle-orm";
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
	const list = (
		instanceId?: string,
		openOnly = false,
		turnRecordIds?: string[],
	): ProcessQuestionRequest[] => {
		const requests = s.processQuestionRequests;
		return db
			.select()
			.from(requests)
			.where(
				and(
					instanceId ? eq(requests.instanceId, instanceId) : undefined,
					openOnly ? eq(requests.status, "open") : undefined,
					turnRecordIds ? inArray(requests.turnRecordId, turnRecordIds) : undefined,
				),
			)
			.orderBy(asc(s.processQuestionRequests.askedAt))
			.all()
			.map(map);
	};
	return {
		/** @internal */
		getById,
		/** @internal */
		listByInstance: (instanceId: string, turnRecordIds?: string[]) =>
			list(instanceId, false, turnRecordIds),
		/** @internal */
		listOpen: (instanceId?: string) => list(instanceId, true),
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
