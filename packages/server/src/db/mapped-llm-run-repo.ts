import type {
	MappedItem,
	MappedRun,
	MappedRunStatus,
	MappedTurnItemRef,
	TurnId,
} from "@leitwerk-dev/domain";
import { and, asc, eq, getTableColumns, sql } from "drizzle-orm";
import type { LeitwerkDb } from "./database.js";
import { now } from "./repo-helpers.js";
import * as s from "./schema.js";

/** @internal */
export interface CreateMappedRunInput {
	id: string;
	instanceId: string;
	turnId: TurnId;
	status: MappedRunStatus;
	items: ReadonlyArray<Pick<MappedItem, "itemIndex" | "itemKey" | "label" | "itemJson">>;
}

/** @internal */
export interface CompleteMappedItemInput {
	runId: string;
	itemIndex: number;
	outcome: string;
	resultJson: string;
	turnRecordId: string;
}

/** @internal */
export function createMappedLlmRunRepo(db: LeitwerkDb) {
	return {
		/** @internal */
		create(input: CreateMappedRunInput): MappedRun {
			const ts = now();
			const run = {
				id: input.id,
				instanceId: input.instanceId,
				turnId: input.turnId,
				status: input.status,
				itemCount: input.items.length,
				nextIndex: input.status === "completed" ? input.items.length : 0,
				createdAt: ts,
				updatedAt: ts,
			};
			db.insert(s.mappedLlmRuns).values(run).run();
			for (const item of input.items) {
				db.insert(s.mappedLlmItems)
					.values({
						runId: input.id,
						instanceId: input.instanceId,
						itemIndex: item.itemIndex,
						itemKey: item.itemKey,
						label: item.label,
						itemJson: item.itemJson,
						status: "pending",
					})
					.run();
			}
			return run;
		},
		/** @internal */
		getById(id: string): MappedRun | null {
			return db.select().from(s.mappedLlmRuns).where(eq(s.mappedLlmRuns.id, id)).get() ?? null;
		},
		/** @internal */
		getActiveByInstance(instanceId: string): MappedRun | null {
			return (
				db
					.select()
					.from(s.mappedLlmRuns)
					.where(
						and(eq(s.mappedLlmRuns.instanceId, instanceId), eq(s.mappedLlmRuns.status, "active")),
					)
					.get() ?? null
			);
		},
		/** @internal */
		listByInstance(instanceId: string): MappedRun[] {
			return db
				.select()
				.from(s.mappedLlmRuns)
				.where(eq(s.mappedLlmRuns.instanceId, instanceId))
				.orderBy(asc(s.mappedLlmRuns.createdAt))
				.all();
		},
		/** @internal */
		listItems(runId: string): MappedItem[] {
			return db
				.select()
				.from(s.mappedLlmItems)
				.where(eq(s.mappedLlmItems.runId, runId))
				.orderBy(asc(s.mappedLlmItems.itemIndex))
				.all();
		},
		/** @internal */
		listItemsByInstance(instanceId: string): MappedItem[] {
			return db
				.select()
				.from(s.mappedLlmItems)
				.where(eq(s.mappedLlmItems.instanceId, instanceId))
				.all();
		},
		/** Only the visible iterations and the planned next item need labels. @internal */
		listForNavigation(instanceId: string, iterations: readonly MappedTurnItemRef[]) {
			const run = s.mappedLlmRuns;
			// Drive the joins from the page so SQLite seeks by run and position
			// instead of checking every item retained for the process.
			const runIds = iterations.map((ref) => ref.runId);
			const runs = db
				.select(getTableColumns(run))
				.from(sql`(
					select id from ${run} where instance_id = ${instanceId} and status = 'active'
					union select value from json_each(${JSON.stringify(runIds)})
				) requested`)
				.crossJoin(run)
				.where(and(eq(run.id, sql`requested.id`), eq(run.instanceId, instanceId)))
				.all();
			const positions = iterations.map(({ runId, itemIndex }) => ({ runId, itemIndex }));
			const active = runs.find((row) => row.status === "active");
			if (active && active.nextIndex + 1 < active.itemCount) {
				positions.push({ runId: active.id, itemIndex: active.nextIndex + 1 });
			}
			if (positions.length === 0) return { runs, items: [] };
			const { runId, itemIndex, itemKey, label } = s.mappedLlmItems;
			// Several attempts can refer to the same item.
			const items = db
				.selectDistinct({ runId, itemIndex, itemKey, label })
				.from(sql`json_each(${JSON.stringify(positions)}) requested`)
				.crossJoin(s.mappedLlmItems)
				.where(
					and(
						eq(s.mappedLlmItems.instanceId, instanceId),
						eq(runId, sql`json_extract(requested.value, '$.runId')`),
						eq(itemIndex, sql`json_extract(requested.value, '$.itemIndex')`),
					),
				)
				.all();
			return { runs, items };
		},
		/** @internal */
		getItem(runId: string, itemIndex: number): MappedItem | null {
			return (
				db
					.select()
					.from(s.mappedLlmItems)
					.where(and(eq(s.mappedLlmItems.runId, runId), eq(s.mappedLlmItems.itemIndex, itemIndex)))
					.get() ?? null
			);
		},
		/**
		 * Records one item result and advances the run. Fails unless the item is the
		 * run's current pending item, so a replayed outcome cannot complete it twice.
		 * @internal
		 */
		completeItem(input: CompleteMappedItemInput): MappedRun {
			const run = this.getById(input.runId);
			if (!run || run.status !== "active" || run.nextIndex !== input.itemIndex) {
				throw new Error(`Mapped item ${input.itemIndex} of run '${input.runId}' is not current`);
			}
			const ts = now();
			const updated = db
				.update(s.mappedLlmItems)
				.set({
					status: "completed",
					outcome: input.outcome,
					resultJson: input.resultJson,
					turnRecordId: input.turnRecordId,
					completedAt: ts,
				})
				.where(
					and(
						eq(s.mappedLlmItems.runId, input.runId),
						eq(s.mappedLlmItems.itemIndex, input.itemIndex),
						eq(s.mappedLlmItems.status, "pending"),
					),
				)
				.run();
			if (updated.changes !== 1) {
				throw new Error(`Mapped item ${input.itemIndex} of run '${input.runId}' is not pending`);
			}
			const nextIndex = input.itemIndex + 1;
			db.update(s.mappedLlmRuns)
				.set({
					nextIndex,
					status: nextIndex === run.itemCount ? "completed" : "active",
					updatedAt: ts,
				})
				.where(eq(s.mappedLlmRuns.id, input.runId))
				.run();
			return this.getById(input.runId) as MappedRun;
		},
		/** @internal */
		abortActiveByInstance(instanceId: string): number {
			return Number(
				db
					.update(s.mappedLlmRuns)
					.set({ status: "aborted", updatedAt: now() })
					.where(
						and(eq(s.mappedLlmRuns.instanceId, instanceId), eq(s.mappedLlmRuns.status, "active")),
					)
					.run().changes,
			);
		},
	};
}

/** @internal */
export type MappedLlmRunRepo = ReturnType<typeof createMappedLlmRunRepo>;
