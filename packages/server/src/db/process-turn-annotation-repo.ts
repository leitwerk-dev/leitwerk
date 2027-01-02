import {
	asUnknownRecord,
	type ProcessTurnAnnotation,
	parseTurnAnnotationReferences,
	type TurnAnnotationReference,
} from "@leitwerk-dev/domain";
import { and, asc, eq, getTableColumns, inArray, or, type SQL, sql } from "drizzle-orm";
import type { SQLiteUpdateSetSource } from "drizzle-orm/sqlite-core";
import type { LeitwerkDb } from "./database.js";
import { type HistoryWindow, historyWindow } from "./history-window.js";
import { generateId, now } from "./repo-helpers.js";
import * as s from "./schema.js";

/** @internal */
export interface CreateProcessTurnAnnotationInput {
	id?: string;
	instanceId: string;
	annotationType: string;
	/** Null means append-only and therefore not addressable via upsert key. @internal */
	annotationKey?: string | null;
	references?: readonly TurnAnnotationReference[];
	payload?: Record<string, unknown>;
	createdAt?: string;
	updatedAt?: string;
}

/** @internal */
export interface UpdateProcessTurnAnnotationInput {
	annotationType?: string;
	/** Null means append-only and therefore not addressable via upsert key. @internal */
	annotationKey?: string | null;
	references?: readonly TurnAnnotationReference[];
	payload?: Record<string, unknown>;
	updatedAt?: string;
}

function rowToProcessTurnAnnotation(
	row: typeof s.turnAnnotations.$inferSelect,
): ProcessTurnAnnotation {
	return {
		id: row.id,
		instanceId: row.instanceId,
		annotationType: row.annotationType,
		annotationKey: row.annotationKey ?? null,
		references: parseTurnAnnotationReferences(row.referencesJson),
		payload: asUnknownRecord(row.payloadJson) ?? {},
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
	};
}

/** @internal */
export function createProcessTurnAnnotationRepo(db: LeitwerkDb) {
	const referencesTurn = (ids: string[]) => sql`exists (
		select 1 from json_each(${s.turnAnnotations.referencesJson}) as ref
		where json_extract(ref.value, '$.kind') = 'turn_record'
			and ${inArray(sql`json_extract(ref.value, '$.turnRecordId')`, ids)}
	)`;
	const list = (instanceId: string, filter: SQL | undefined, compact: boolean) =>
		db
			.select({
				...getTableColumns(s.turnAnnotations),
				payloadJson: compact
					? sql<
							Record<string, unknown>
						>`CASE WHEN json_valid(${s.turnAnnotations.payloadJson}) THEN json_remove(${s.turnAnnotations.payloadJson}, '$.event') ELSE '{}' END`.mapWith(
							s.turnAnnotations.payloadJson,
						)
					: s.turnAnnotations.payloadJson,
			})
			.from(s.turnAnnotations)
			.where(and(eq(s.turnAnnotations.instanceId, instanceId), filter))
			.orderBy(asc(s.turnAnnotations.createdAt))
			.all()
			.map(rowToProcessTurnAnnotation);
	return {
		/** @internal */
		create(input: CreateProcessTurnAnnotationInput): ProcessTurnAnnotation {
			const id = input.id ?? generateId("tan");
			const createdAt = input.createdAt ?? now();
			const updatedAt = input.updatedAt ?? createdAt;
			const values = {
				id,
				instanceId: input.instanceId,
				annotationType: input.annotationType,
				annotationKey: input.annotationKey ?? null,
				referencesJson: [...(input.references ?? [])],
				payloadJson: input.payload ?? {},
				createdAt,
				updatedAt,
			};
			db.insert(s.turnAnnotations).values(values).run();
			return rowToProcessTurnAnnotation(values);
		},

		/** @internal */
		getById(id: string): ProcessTurnAnnotation | null {
			const row = db.select().from(s.turnAnnotations).where(eq(s.turnAnnotations.id, id)).get();
			return row ? rowToProcessTurnAnnotation(row) : null;
		},

		/** @internal */
		findByKey(instanceId: string, annotationKey: string): ProcessTurnAnnotation | null {
			const key = annotationKey.trim();
			if (key.length === 0) {
				return null;
			}
			const row = db
				.select()
				.from(s.turnAnnotations)
				.where(
					and(
						eq(s.turnAnnotations.instanceId, instanceId),
						eq(s.turnAnnotations.annotationKey, key),
					),
				)
				.get();
			return row ? rowToProcessTurnAnnotation(row) : null;
		},

		/** @internal */
		listByInstance(instanceId: string, window?: HistoryWindow): ProcessTurnAnnotation[] {
			return list(instanceId, historyWindow(s.turnAnnotations.createdAt, window), false);
		},

		/** @internal */
		listByTurnRecord(instanceId: string, turnRecordId: string): ProcessTurnAnnotation[] {
			return list(instanceId, referencesTurn([turnRecordId]), false);
		},

		/** Actions can initiate a turn on the following page. Omit the raw source event. @internal */
		listForTimeline(instanceId: string, turnRecordIds?: string[]): ProcessTurnAnnotation[] {
			const filter =
				turnRecordIds &&
				or(
					referencesTurn(turnRecordIds),
					and(
						inArray(s.turnAnnotations.annotationType, ["acceptance_state", "external_trigger"]),
						inArray(
							sql`json_extract(${s.turnAnnotations.payloadJson}, '$.targetTurnRecordId')`,
							turnRecordIds,
						),
					),
				);
			return list(instanceId, filter, true);
		},

		/** @internal */
		update(id: string, input: UpdateProcessTurnAnnotationInput): ProcessTurnAnnotation | null {
			const setValues: SQLiteUpdateSetSource<typeof s.turnAnnotations> = {
				updatedAt: input.updatedAt ?? now(),
				annotationType: input.annotationType,
				annotationKey: input.annotationKey,
			};
			if (input.references !== undefined) setValues.referencesJson = [...input.references];
			if (input.payload !== undefined) setValues.payloadJson = input.payload;

			const updated = db
				.update(s.turnAnnotations)
				.set(setValues)
				.where(eq(s.turnAnnotations.id, id))
				.returning()
				.get();
			return updated ? rowToProcessTurnAnnotation(updated) : null;
		},

		/** @internal */
		delete(id: string): boolean {
			const result = db.delete(s.turnAnnotations).where(eq(s.turnAnnotations.id, id)).run();
			return result.changes > 0;
		},
	};
}
