import type {
	Actor,
	InputKind,
	InputSource,
	ProcessInput,
	ProcessInputTarget,
} from "@leitwerk-dev/domain";
import { parseActorOrSystem, SYSTEM_ACTOR, serializeActor } from "@leitwerk-dev/domain";
import { and, asc, eq, isNull, max, or, type SQL } from "drizzle-orm";
import type { LeitwerkDb } from "./database.js";
import { type HistoryWindow, historyWindow } from "./history-window.js";
import { generateId, now } from "./repo-helpers.js";
import * as s from "./schema.js";

/** @internal */
export interface CreateProcessInputInput {
	instanceId: string;
	sequence: number;
	source: InputSource;
	kind: InputKind;
	target?: ProcessInputTarget | null;
	bodyMarkdown: string;
	actor?: Actor;
}

function toProcessInputTarget(
	semanticRef: string | null,
	productName: string | null,
): ProcessInputTarget | null {
	if (productName) {
		return { productName };
	}
	return semanticRef
		? { semanticRef: semanticRef as NonNullable<ProcessInputTarget["semanticRef"]> }
		: null;
}

function rowToProcessInput(row: typeof s.processInputs.$inferSelect): ProcessInput {
	return {
		id: row.id,
		instanceId: row.instanceId,
		sequence: row.sequence,
		source: row.source as InputSource,
		kind: row.kind as InputKind,
		target: toProcessInputTarget(row.targetSemanticRef, row.targetProductName),
		bodyMarkdown: row.bodyMarkdown,
		actor: parseActorOrSystem(row.actor),
		receivedAt: row.receivedAt,
		consumedAt: row.consumedAt,
	};
}

/** @internal */
export function createProcessInputRepo(db: LeitwerkDb) {
	const pending = isNull(s.processInputs.consumedAt);
	const list = (instanceId: string, filter?: SQL): ProcessInput[] =>
		db
			.select()
			.from(s.processInputs)
			.where(and(eq(s.processInputs.instanceId, instanceId), filter))
			.orderBy(asc(s.processInputs.sequence))
			.all()
			.map(rowToProcessInput);
	return {
		/** @internal */
		create(input: CreateProcessInputInput): ProcessInput {
			const id = generateId("inp");
			const ts = now();
			const values = {
				id,
				instanceId: input.instanceId,
				sequence: input.sequence,
				source: input.source,
				kind: input.kind,
				targetSemanticRef: input.target?.semanticRef ?? null,
				targetProductName: input.target?.productName ?? null,
				bodyMarkdown: input.bodyMarkdown,
				actor: serializeActor(input.actor ?? SYSTEM_ACTOR),
				receivedAt: ts,
				consumedAt: null as string | null,
			};
			db.insert(s.processInputs).values(values).run();
			return rowToProcessInput(values);
		},

		/** @internal */
		listByInstance: (instanceId: string) => list(instanceId),
		/** @internal */
		listUnconsumed: (instanceId: string) => list(instanceId, pending),
		/** Chronicle orders consumed inputs by receipt time. Keep all pending inputs. @internal */
		listForTimeline(instanceId: string, window: HistoryWindow): ProcessInput[] {
			const received = historyWindow(s.processInputs.receivedAt, window);
			return list(instanceId, received && or(pending, received));
		},

		/** @internal */
		markConsumed(id: string): boolean {
			const result = db
				.update(s.processInputs)
				.set({ consumedAt: now() })
				.where(eq(s.processInputs.id, id))
				.run();
			return result.changes > 0;
		},

		/** @internal */
		delete(id: string): boolean {
			const result = db.delete(s.processInputs).where(eq(s.processInputs.id, id)).run();
			return result.changes > 0;
		},

		/** @internal */
		getMaxSequence(instanceId: string): number {
			const row = db
				.select({ sequence: max(s.processInputs.sequence) })
				.from(s.processInputs)
				.where(eq(s.processInputs.instanceId, instanceId))
				.get();
			return row?.sequence ?? 0;
		},
	};
}
