import type { MappedItem, MappedRun, MappedRunStatus, TurnId } from "@leitwerk-dev/domain";
import type { ProcessTimelineIteration } from "@leitwerk-dev/protocol";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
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
		/** Read frozen labels by recorded position, including failed attempts without a result. @internal */
		listTimelineIterations(instanceId: string, recordIds: string[]) {
			const iterations = new Map<string, ProcessTimelineIteration>();
			if (!recordIds.length) return iterations;
			const { turnRecords: turns, mappedLlmRuns: runs, mappedLlmItems: items } = s;
			const rows = db
				.select({
					id: turns.id,
					runId: runs.id,
					itemKey: turns.mappedItemKey,
					index: turns.mappedItemIndex,
					count: runs.itemCount,
					label: items.label,
				})
				.from(turns)
				.innerJoin(runs, and(eq(runs.id, turns.mappedRunId), eq(runs.instanceId, turns.instanceId)))
				.leftJoin(
					items,
					and(
						eq(items.runId, runs.id),
						eq(items.itemIndex, turns.mappedItemIndex),
						eq(items.instanceId, turns.instanceId),
					),
				)
				.where(and(eq(turns.instanceId, instanceId), inArray(turns.id, recordIds)))
				.all();
			for (const { id, runId, itemKey, index, count, label } of rows) {
				if (itemKey === null || index === null) continue;
				iterations.set(id, { runId, itemKey, index, count, label: label ?? itemKey });
			}
			return iterations;
		},
		/** The cursor identifies the current item, even before its first accepted turn. @internal */
		nextTimelineIteration(instanceId: string, turnId: TurnId): ProcessTimelineIteration | null {
			const { mappedLlmRuns: runs, mappedLlmItems: items } = s;
			return (
				db
					.select({
						runId: runs.id,
						itemKey: items.itemKey,
						index: items.itemIndex,
						count: runs.itemCount,
						label: items.label,
					})
					.from(runs)
					.innerJoin(
						items,
						and(
							eq(items.runId, runs.id),
							eq(items.instanceId, runs.instanceId),
							eq(items.itemIndex, sql`${runs.nextIndex} + 1`),
						),
					)
					.where(
						and(
							eq(runs.instanceId, instanceId),
							eq(runs.status, "active"),
							eq(runs.turnId, turnId),
						),
					)
					.get() ?? null
			);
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
