import { createHash } from "node:crypto";
import type {
	ExecutionInspectionCapture,
	ExecutionInspectionRecord,
	InspectionContextObservation,
	InspectionModelInput,
} from "@leitwerk-dev/domain";
import { and, asc, desc, eq, inArray, type SQL, sql } from "drizzle-orm";
import type { LeitwerkDb } from "./database.js";
import { executionInspections, inspectionContents } from "./schema.js";

/** Trace assembly needs only the messages from model-input captures. @internal */
export type TraceInspectionCapture = Pick<
	ExecutionInspectionRecord,
	"id" | "workerLeaseId" | "timestamp"
> & {
	/** @internal */
	fact:
		| Extract<ExecutionInspectionCapture["fact"], { kind: "entry_link" }>
		| Pick<InspectionModelInput, "kind" | "messages">;
};

const DIGEST_BATCH_SIZE = 500;

/** Immutable content and incremental observation references. No session ancestry is copied. @internal */
export function createExecutionInspectionRepo(db: LeitwerkDb) {
	function pack(value: unknown): unknown {
		if (Array.isArray(value)) return value.map(pack);
		if (!value || typeof value !== "object") return value;
		const record = value as Record<string, unknown>;
		if ((record.state === "recorded" || record.state === "redacted") && "value" in record) {
			const contentJson = JSON.stringify(record.value);
			const digest = createHash("sha256").update(contentJson).digest("hex");
			db.insert(inspectionContents).values({ digest, contentJson }).onConflictDoNothing().run();
			return { state: record.state, contentDigest: digest };
		}
		return Object.fromEntries(Object.entries(record).map(([key, item]) => [key, pack(item)]));
	}
	function loadContents(digests: Iterable<string>): Map<string, unknown> {
		const loaded = new Map<string, unknown>();
		const all = [...digests];
		for (let i = 0; i < all.length; i += DIGEST_BATCH_SIZE) {
			const batch = all.slice(i, i + DIGEST_BATCH_SIZE);
			const rows = db
				.select()
				.from(inspectionContents)
				.where(inArray(inspectionContents.digest, batch))
				.all();
			for (const row of rows) {
				loaded.set(row.digest, JSON.parse(row.contentJson));
			}
		}
		return loaded;
	}
	// Facts are freshly parsed JSON: locate references once, then hydrate their slots in place.
	function hydrate<T extends { fact: unknown }>(entries: T[]): T[] {
		const slots: {
			parent: Record<string, unknown>;
			key: string;
			digest: string;
			state: unknown;
		}[] = [];
		function collect(parent: Record<string, unknown>, key: string) {
			const value = parent[key];
			if (!value || typeof value !== "object") return;
			const record = value as Record<string, unknown>;
			if (typeof record.contentDigest === "string") {
				slots.push({ parent, key, digest: record.contentDigest, state: record.state });
			} else for (const child of Object.keys(record)) collect(record, child);
		}
		for (const entry of entries) collect(entry, "fact");
		const contents = loadContents(new Set(slots.map(({ digest }) => digest)));
		for (const { parent, key, digest, state } of slots)
			parent[key] = contents.has(digest)
				? { state, value: contents.get(digest) }
				: { state: "unavailable", reason: "Recorded content is unavailable" };
		return entries;
	}
	const factKind = sql`json_extract(${executionInspections.factJson}, '$.kind')`;
	function captureScope(instanceId: string, turnIds: string | string[] | undefined, filter?: SQL) {
		return and(
			eq(executionInspections.instanceId, instanceId),
			typeof turnIds === "string"
				? eq(executionInspections.turnRecordId, turnIds)
				: turnIds && inArray(executionInspections.turnRecordId, turnIds),
			filter,
		);
	}
	function listCaptures(instanceId: string, turnIds: string | string[] | undefined, filter?: SQL) {
		return db
			.select()
			.from(executionInspections)
			.where(captureScope(instanceId, turnIds, filter))
			.orderBy(asc(executionInspections.sequence))
			.all()
			.map(
				({ capturedAt, factJson, ...row }): ExecutionInspectionRecord => ({
					...row,
					version: 1,
					timestamp: capturedAt,
					fact: JSON.parse(factJson) as ExecutionInspectionCapture["fact"],
				}),
			);
	}
	return {
		/** Model identities without loading retained prompts or message contents. @internal */
		modelInputSummary(
			instanceId: string,
			turnRecordId: string,
		): [number, InspectionModelInput["model"] | null] {
			const latest = db
				.select({
					count: sql<number>`count(*) over ()`,
					model: sql<string>`json_extract(${executionInspections.factJson}, '$.model')`,
				})
				.from(executionInspections)
				.where(captureScope(instanceId, turnRecordId, sql`${factKind} = 'model_input'`))
				.orderBy(desc(executionInspections.sequence))
				.limit(1)
				.get();
			return latest ? [latest.count, JSON.parse(latest.model)] : [0, null];
		},
		/** @internal */
		append(input: Omit<ExecutionInspectionRecord, "sequence">): "stored" | "replay" {
			return db.transaction(() => {
				const factJson = JSON.stringify(pack(input.fact));
				const existing = db
					.select()
					.from(executionInspections)
					.where(eq(executionInspections.id, input.id))
					.get();
				if (existing) {
					if (
						existing.instanceId !== input.instanceId ||
						existing.turnRecordId !== input.turnRecordId ||
						existing.factJson !== factJson
					)
						throw new Error("Inspection observation identity was reused with different evidence");
					return "replay";
				}
				db.insert(executionInspections)
					.values({
						id: input.id,
						instanceId: input.instanceId,
						turnRecordId: input.turnRecordId,
						startRecordId: input.startRecordId,
						workerLeaseId: input.workerLeaseId,
						capturedAt: input.timestamp,
						factJson,
					})
					.run();
				return "stored";
			});
		},
		/** Expanded evidence is read only on demand. @internal */
		list(instanceId: string, turnRecordId: string): ExecutionInspectionRecord[] {
			return hydrate(listCaptures(instanceId, turnRecordId));
		},
		/** Trace evidence: entry links and user prompt fallbacks only, without unpacking prompts, tools, or non-user messages. @internal */
		listForTrace(
			instanceId: string,
			turnRecordId: string,
			scope: "trace" | "links" = "trace",
		): TraceInspectionCapture[] {
			const projected = listCaptures(
				instanceId,
				turnRecordId,
				scope === "links"
					? sql`${factKind} = 'entry_link'`
					: sql`${factKind} IN ('entry_link', 'model_input')`,
			).flatMap<TraceInspectionCapture>(({ fact, ...capture }) => {
				if (fact.kind === "entry_link") return [{ ...capture, fact }];
				if (fact.kind !== "model_input" || !Array.isArray(fact.messages)) return [];
				const messages = fact.messages.filter(
					(message) => message?.role === "user" && typeof message.entryId === "string",
				);
				return messages.length ? [{ ...capture, fact: { kind: fact.kind, messages } }] : [];
			});
			return hydrate(projected);
		},
		/** Small origin/product references for compact lineage without loading prompts. @internal */
		listContextFacts(instanceId: string, turnRecordIds?: string[]): InspectionContextObservation[] {
			if (turnRecordIds?.length === 0) return [];
			return listCaptures(
				instanceId,
				turnRecordIds,
				sql`${factKind} IN ('supplied_context', 'product_consumed', 'entry_link')`,
			).flatMap<InspectionContextObservation>(({ id, turnRecordId, fact }) => {
				if (fact.kind === "entry_link" || fact.kind === "product_consumed")
					return [{ id, turnRecordId, fact }];
				if (fact.kind !== "supplied_context") return [];
				const products = fact.products.map(({ content: _content, ...source }) => source);
				return [{ id, turnRecordId, fact: { ...fact, products } }];
			});
		},
	};
}
