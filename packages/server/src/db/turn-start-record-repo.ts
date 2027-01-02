import type {
	ProcessTurnType,
	TurnStartKind,
	TurnStartRecord,
	TurnStartRecordState,
} from "@leitwerk-dev/domain";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { LeitwerkDb } from "./database.js";
import { type HistoryWindow, historyWindow } from "./history-window.js";
import { generateId, mappedItemRef, now } from "./repo-helpers.js";
import * as s from "./schema.js";

function map(row: typeof s.turnStartRecords.$inferSelect): TurnStartRecord {
	return {
		id: row.id,
		instanceId: row.instanceId,
		turnId: row.turnId,
		turnType: row.turnType as Extract<ProcessTurnType, "llm" | "automatic">,
		proposedTurnRecordId: row.proposedTurnRecordId,
		startKind: row.startKind as TurnStartKind,
		recoveryTurnRecordId: row.recoveryTurnRecordId ?? null,
		continuation: row.continuationJson ?? null,
		state: row.stateJson,
		iteration: mappedItemRef(row),
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
	};
}

/** @internal */
export function createTurnStartRecordRepo(db: LeitwerkDb) {
	return {
		/** @internal */
		create(
			input: Omit<TurnStartRecord, "id" | "createdAt" | "updatedAt"> & {
				/** @internal */
				id?: string;
			},
		): TurnStartRecord {
			const ts = now();
			const id = input.id ?? generateId("tsr");
			const value = {
				id,
				instanceId: input.instanceId,
				turnId: input.turnId,
				turnType: input.turnType,
				proposedTurnRecordId: input.proposedTurnRecordId,
				startKind: input.startKind,
				recoveryTurnRecordId: input.recoveryTurnRecordId,
				continuationJson: input.continuation ?? null,
				stateJson: input.state,
				createdAt: ts,
				updatedAt: ts,
				mappedRunId: input.iteration?.runId ?? null,
				mappedItemKey: input.iteration?.itemKey ?? null,
				mappedItemIndex: input.iteration?.itemIndex ?? null,
			};
			db.insert(s.turnStartRecords).values(value).run();
			return map(value);
		},
		/** @internal */
		getById(id: string): TurnStartRecord | null {
			const value = db.select().from(s.turnStartRecords).where(eq(s.turnStartRecords.id, id)).get();
			return value ? map(value) : null;
		},
		/** @internal */
		listCurrentBootstrapFailures(processId: string) {
			const start = s.turnStartRecords;
			const process = s.processInstances;
			return db
				.select({ instanceId: process.id, startRecordId: start.id, turnId: start.turnId })
				.from(process)
				.innerJoin(start, eq(process.currentWorkerStartId, start.id))
				.where(
					and(
						eq(process.processId, processId),
						eq(process.lifecycleStatus, "error"),
						eq(process.id, start.instanceId),
						eq(process.selectedTurnId, start.turnId),
						isNull(start.recoveryTurnRecordId),
						isNull(start.continuationJson),
						sql`json_extract(${start.stateJson}, '$.kind') = 'bootstrap_failed'`,
					),
				)
				.all();
		},
		/** @internal */
		listCurrentPreparationFailures() {
			const { id, instanceId, stateJson: state } = s.turnStartRecords;
			return db
				.select({ id, instanceId, state })
				.from(s.processInstances)
				.innerJoin(s.turnStartRecords, eq(s.processInstances.currentWorkerStartId, id))
				.where(eq(s.processInstances.lifecycleStatus, "error"))
				.all()
				.flatMap(({ id, instanceId, state }) =>
					state.kind === "preparation_failed" ? [{ id, instanceId, state }] : [],
				);
		},
		/** @internal */
		listStartup(instanceId: string): TurnStartRecord[] {
			const starts = s.turnStartRecords;
			const first = db
				.select({ createdAt: starts.createdAt })
				.from(starts)
				.where(
					and(
						eq(starts.instanceId, instanceId),
						sql`json_extract(${starts.stateJson}, '$.kind') = 'accepted'`,
					),
				)
				.orderBy(starts.createdAt)
				.limit(1)
				.get();
			// Include timestamp ties so startup evidence applies its usual stable ID order.
			return this.listByInstance(instanceId, { until: first?.createdAt });
		},
		/** @internal */
		listByInstance(instanceId: string, window?: HistoryWindow): TurnStartRecord[] {
			return db
				.select()
				.from(s.turnStartRecords)
				.where(
					and(
						eq(s.turnStartRecords.instanceId, instanceId),
						historyWindow(s.turnStartRecords.createdAt, window),
					),
				)
				.all()
				.map(map);
		},
		/** @internal */
		compareAndSetState(input: {
			/** @internal */
			id: string;
			/** @internal */
			expectedKind: TurnStartRecordState["kind"];
			/** @internal */
			state: TurnStartRecordState;
		}): TurnStartRecord | null {
			const current = this.getById(input.id);
			if (!current || current.state.kind !== input.expectedKind) return null;
			const state: TurnStartRecordState = {
				...input.state,
				automaticRetry: input.state.automaticRetry ?? current.state.automaticRetry,
			};
			const updated = db
				.update(s.turnStartRecords)
				.set({ stateJson: state, updatedAt: now() })
				.where(
					and(eq(s.turnStartRecords.id, input.id), eq(s.turnStartRecords.stateJson, current.state)),
				)
				.returning()
				.get();
			return updated ? map(updated) : null;
		},
	};
}
