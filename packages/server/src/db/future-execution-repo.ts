import type {
	DurableModelSelection,
	FutureExecution,
	FutureExecutionBlockReason,
	FutureExecutionKind,
	FutureExecutionScheduleKind,
} from "@leitwerk-dev/domain";
import type {
	ProcessSidebarBucket,
	ProcessSidebarInstance,
	ProcessSidebarInstancesResponseBody,
} from "@leitwerk-dev/protocol/http-contracts";
import {
	and,
	asc,
	count,
	desc,
	eq,
	inArray,
	lte,
	or,
	type SQL,
	type SQLWrapper,
	sql,
} from "drizzle-orm";
import type { SQLiteUpdateSetSource } from "drizzle-orm/sqlite-core";
import type { LeitwerkDb } from "./database.js";
import { generateId, now, sqliteLikePatterns } from "./repo-helpers.js";
import * as s from "./schema.js";

/** @internal */
interface FutureExecutionWritableFields {
	/** @internal */
	scheduleKind: FutureExecutionScheduleKind;
	/** @internal */
	processId: string;
	/** @internal */
	instanceId?: string | null;
	/** @internal */
	launcherId?: string | null;
	/** @internal */
	actionId?: string | null;
	/** @internal */
	payloadJson: string;
	/** @internal */
	cronExpression?: string | null;
	/** @internal */
	nextRunAt: string;
	/** @internal */
	modelSelection?: DurableModelSelection | null;
	/** @internal */
	blockedReason?: FutureExecutionBlockReason | null;
}

/** @internal */
export interface CreateFutureExecutionInput extends FutureExecutionWritableFields {
	/** @internal */
	id?: string;
	/** @internal */
	kind: FutureExecutionKind;
}

/** @internal */
export interface FutureExecutionOverviewQuery {
	/** @internal */
	query?: string;
	/** @internal */
	processType?: string;
	/** @internal */
	status?: "all" | "running" | "scheduled" | "needs_attention" | "completed" | "aborted";
	/** @internal */
	matchingLauncherIdsByTerm?: readonly (readonly string[])[];
}

/** @internal */
export interface FutureExecutionOverviewPageQuery extends FutureExecutionOverviewQuery {
	/** @internal */
	limit: number;
	/** @internal */
	offset: number;
}

/** @internal */
export interface FutureExecutionOverviewWindowQuery extends FutureExecutionOverviewQuery {
	/** @internal */
	limit: number;
	/** @internal */
	sortKey: "status" | "title" | "timeline";
	/** @internal */
	sortDirection: "asc" | "desc";
	/** @internal */
	launcherFallbackTitles: Readonly<Record<string, string>>;
}

/** @internal */
export type UpdateFutureExecutionInput = Partial<FutureExecutionWritableFields>;

function overviewPredicates(input: FutureExecutionOverviewQuery): SQL[] {
	// Scheduled actions already have a durable process row; only scheduled launches
	// are separate browse records.
	const predicates: SQL[] = [eq(s.futureExecutions.kind, "launch")];
	if (input.status === "needs_attention") {
		predicates.push(sql`${s.futureExecutions.blockedReasonJson} is not null`);
	} else if (input.status === "scheduled") {
		predicates.push(sql`${s.futureExecutions.blockedReasonJson} is null`);
	} else if (input.status && input.status !== "all") {
		predicates.push(sql`0 = 1`);
	}
	const processType = input.processType?.trim();
	if (processType) {
		predicates.push(eq(s.futureExecutions.processId, processType));
	}
	for (const [index, pattern] of sqliteLikePatterns(input.query).entries()) {
		const matchingLauncherIds = input.matchingLauncherIdsByTerm?.[index] ?? [];
		const launcherMatch =
			matchingLauncherIds.length > 0
				? inArray(s.futureExecutions.launcherId, [...matchingLauncherIds])
				: sql`0 = 1`;
		predicates.push(
			or(
				sql`lower(${s.futureExecutions.payloadJson}) LIKE ${pattern} ESCAPE '\\'`,
				sql`lower(${s.futureExecutions.processId}) LIKE ${pattern} ESCAPE '\\'`,
				sql`lower(coalesce(${s.futureExecutions.id}, '')) LIKE ${pattern} ESCAPE '\\'`,
				launcherMatch,
			) as SQL,
		);
	}
	return predicates;
}

function overviewWhere(input: FutureExecutionOverviewQuery): SQL | undefined {
	const predicates = overviewPredicates(input);
	return predicates.length ? and(...predicates) : undefined;
}

function validateBlockReason(
	parsed: FutureExecutionBlockReason | null,
): FutureExecutionBlockReason | null {
	if (!parsed) return null;
	if (
		typeof parsed !== "object" ||
		typeof parsed.code !== "string" ||
		typeof parsed.summary !== "string" ||
		typeof parsed.detectedAt !== "string" ||
		(parsed.availabilityRevision !== undefined && typeof parsed.availabilityRevision !== "number")
	) {
		throw new Error("Invalid persisted future execution block reason");
	}
	return parsed;
}

function selectionFromRow(
	row: typeof s.futureExecutions.$inferSelect,
): DurableModelSelection | null {
	const values = [row.modelProfileId, row.modelSelectionKind, row.modelSelectionSource];
	if (values.every((value) => value === null)) return null;
	if (
		typeof row.modelProfileId !== "string" ||
		(row.modelSelectionKind !== "explicit" && row.modelSelectionKind !== "inherited") ||
		typeof row.modelSelectionSource !== "string"
	) {
		throw new Error(`Incomplete model selection provenance for future execution '${row.id}'`);
	}
	return {
		modelProfileId: row.modelProfileId,
		provenance: {
			kind: row.modelSelectionKind,
			source: row.modelSelectionSource as DurableModelSelection["provenance"]["source"],
		},
	};
}

function modelSelectionColumns(selection: DurableModelSelection | null | undefined) {
	return {
		modelProfileId: selection?.modelProfileId ?? null,
		modelSelectionKind: selection?.provenance.kind ?? null,
		modelSelectionSource: selection?.provenance.source ?? null,
	};
}

function rowToFutureExecution(row: typeof s.futureExecutions.$inferSelect): FutureExecution {
	return {
		id: row.id,
		kind: row.kind as FutureExecutionKind,
		scheduleKind: row.scheduleKind as FutureExecutionScheduleKind,
		processId: row.processId,
		instanceId: row.instanceId ?? null,
		launcherId: row.launcherId ?? null,
		actionId: row.actionId ?? null,
		payloadJson: row.payloadJson,
		cronExpression: row.cronExpression ?? null,
		nextRunAt: row.nextRunAt,
		modelSelection: selectionFromRow(row),
		blockedReason: validateBlockReason(row.blockedReasonJson),
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
	};
}

function scheduledLaunchTitle(
	payload: SQLWrapper,
	launcherId: SQLWrapper,
	launcherTitles: Readonly<Record<string, string>>,
	fallback: SQL,
): SQL<string> {
	return sql<string>`coalesce(
		case when json_valid(${payload}) then coalesce(
			nullif(trim(json_extract(${payload}, '$.launchPlan.processInput.title')), ''),
			nullif(trim(json_extract(${payload}, '$.launchPlan.processInput.externalId')), '')) end,
		(select value from json_each(${JSON.stringify(launcherTitles)}) where key = ${launcherId}),
		${fallback}
	)`;
}

// Replace an action's owner before counting or filtering, including when the action is blocked.
const sidebarRows = sql`with sidebar_rows as (
	select p.process_id as processId, p.id, p.id as targetId, 'process' as kind,
		p.lifecycle_status as status, p.selected_turn_id as selectedTurnId,
		p.updated_at as at, p.title as processTitle, p.external_id as externalId,
		null as payload, null as launcherId, null as actionId,
		case p.lifecycle_status when 'error' then 'error' when 'waiting' then 'waiting'
			else 'running' end as bucket
	from ${s.processInstances} p
	where p.lifecycle_status not in ('completed', 'aborted')
		and not exists (select 1 from ${s.futureExecutions} f where f.kind = 'action' and f.instance_id = p.id)
	union all
	select coalesce(p.process_id, f.process_id), f.id, coalesce(p.id, f.id),
		case when f.kind = 'action' then 'action' when f.schedule_kind = 'cron' then 'cron' else 'start' end,
		case when f.blocked_reason_json is null then 'scheduled' else 'blocked' end,
		p.selected_turn_id, f.next_run_at, p.title, p.external_id, f.payload_json, f.launcher_id, f.action_id,
		case when f.blocked_reason_json is null then 'future' else 'error' end
	from ${s.futureExecutions} f
	left join ${s.processInstances} p on f.kind = 'action' and f.instance_id = p.id
	where f.kind = 'launch' or (f.kind = 'action' and p.lifecycle_status not in ('completed', 'aborted'))
)`;

/** A null patch consumes the occurrence. @internal */
export interface OccurrenceChange {
	expected: Pick<FutureExecution, "id" | "kind" | "nextRunAt">;
	patch:
		| { nextRunAt: string; blockedReason?: never; modelSelection?: never }
		| {
				nextRunAt?: string;
				blockedReason: FutureExecutionBlockReason;
				modelSelection: DurableModelSelection | null;
		  }
		| null;
}

/** @internal */
export function createFutureExecutionRepo(db: LeitwerkDb) {
	function scheduledActionFor(instanceId: string) {
		return and(
			eq(s.futureExecutions.instanceId, instanceId),
			eq(s.futureExecutions.kind, "action"),
		);
	}

	function applyOccurrence({ expected, patch }: OccurrenceChange): FutureExecution | null {
		const where = and(
			eq(s.futureExecutions.id, expected.id),
			eq(s.futureExecutions.kind, expected.kind),
			eq(s.futureExecutions.nextRunAt, expected.nextRunAt),
		);
		const change = patch
			? db.update(s.futureExecutions).set({
					updatedAt: now(),
					nextRunAt: patch.nextRunAt,
					...(patch.blockedReason
						? {
								blockedReasonJson: patch.blockedReason,
								...modelSelectionColumns(patch.modelSelection),
							}
						: {}),
				})
			: db.delete(s.futureExecutions);
		const row = change.where(where).returning().get();
		return row ? rowToFutureExecution(row) : null;
	}

	return {
		/** @internal */
		countSidebarByType() {
			return db.all<{
				/** @internal */
				processId: string;
				/** @internal */
				bucket: ProcessSidebarBucket;
				/** @internal */
				value: number;
			}>(sql`
				${sidebarRows}
				select processId, bucket, count(*) as value from sidebar_rows group by processId, bucket
			`);
		},

		/** @internal */
		listSidebarInstances(input: {
			/** @internal */
			processId: string;
			/** @internal */
			bucket?: ProcessSidebarBucket;
			/** @internal */
			query?: string;
			/** @internal */
			limit: number;
			/** @internal */
			offset: number;
			/** @internal */
			launcherTitles: Readonly<Record<string, string>>;
		}): ProcessSidebarInstancesResponseBody {
			const predicates = sqliteLikePatterns(input.query).map(
				(pattern) => sql`and (
					lower(title) like ${pattern} escape '\\'
					or lower(id) like ${pattern} escape '\\'
					or lower(targetId) like ${pattern} escape '\\'
					or lower(replace(replace(selectedTurnId, '_', ' '), '-', ' ')) like ${pattern} escape '\\'
					or lower(selectedTurnId) like ${pattern} escape '\\'
				)`,
			);
			const launchTitle = scheduledLaunchTitle(
				sql`payload`,
				sql`launcherId`,
				input.launcherTitles,
				sql`coalesce(case when json_valid(payload) then
					case when json_type(payload, '$.launchPlan.processId') = 'text' then processId end
				end, launcherId, processId)`,
			);
			const items = db.all<ProcessSidebarInstance>(sql`
				${sidebarRows}, titled as (
					select id, kind, targetId, selectedTurnId, status, bucket, at, case kind
						when 'process' then coalesce(processTitle, externalId, id)
						when 'action' then coalesce(processTitle, externalId,
							case when json_valid(payload) then nullif(trim(json_extract(payload, '$.actionLabel')), '') end,
							actionId, targetId)
						else ${launchTitle}
					end as title
					from sidebar_rows where processId = ${input.processId}
					${input.bucket ? sql`and bucket = ${input.bucket}` : sql.empty()}
				)
				select id, kind, targetId, title, selectedTurnId, status, bucket, at from titled
				where 1 = 1 ${sql.join(predicates, sql` `)}
				order by case bucket when 'error' then 0 when 'waiting' then 1 when 'running' then 2 else 3 end,
					case when kind = 'process' then at end desc,
					case when kind <> 'process' then at end asc, kind, id
				limit ${input.limit + 1} offset ${input.offset}
			`);
			const hasMore = items.length > input.limit;
			if (hasMore) items.pop();
			return { items, nextOffset: hasMore ? input.offset + input.limit : null };
		},
		/** @internal */
		create(input: CreateFutureExecutionInput): FutureExecution {
			const id = input.id ?? generateId("fut");
			const ts = now();
			const values = {
				id,
				kind: input.kind,
				scheduleKind: input.scheduleKind,
				processId: input.processId,
				instanceId: input.instanceId ?? null,
				launcherId: input.launcherId ?? null,
				actionId: input.actionId ?? null,
				payloadJson: input.payloadJson,
				cronExpression: input.cronExpression ?? null,
				nextRunAt: input.nextRunAt,
				createdAt: ts,
				updatedAt: ts,
				...modelSelectionColumns(input.modelSelection),
				blockedReasonJson: input.blockedReason ?? null,
			};
			db.insert(s.futureExecutions).values(values).run();
			return rowToFutureExecution(values);
		},

		/** @internal */
		getById(id: string): FutureExecution | null {
			const row = db.select().from(s.futureExecutions).where(eq(s.futureExecutions.id, id)).get();
			return row ? rowToFutureExecution(row) : null;
		},

		/** @internal */
		listAll(): FutureExecution[] {
			return db
				.select()
				.from(s.futureExecutions)
				.orderBy(asc(s.futureExecutions.nextRunAt), asc(s.futureExecutions.createdAt))
				.all()
				.map(rowToFutureExecution);
		},

		/** @internal */
		countOverview(input: FutureExecutionOverviewQuery): number {
			return (
				db.select({ value: count() }).from(s.futureExecutions).where(overviewWhere(input)).get()
					?.value ?? 0
			);
		},

		/** @internal */
		listOverviewProcessTypes(
			input: Pick<FutureExecutionOverviewQuery, "query" | "status" | "matchingLauncherIdsByTerm">,
		) {
			return db
				.select({
					/** @internal */
					processId: s.futureExecutions.processId,
					/** @internal */
					value: count(),
				})
				.from(s.futureExecutions)
				.where(overviewWhere(input))
				.groupBy(s.futureExecutions.processId)
				.orderBy(asc(s.futureExecutions.processId))
				.all();
		},

		/** @internal */
		listOverviewWindow(input: FutureExecutionOverviewWindowQuery): FutureExecution[] {
			const { payloadJson, launcherId, processId } = s.futureExecutions;
			const title = scheduledLaunchTitle(
				payloadJson,
				launcherId,
				input.launcherFallbackTitles,
				sql`case when json_valid(${payloadJson}) then ${processId}
					else coalesce(${launcherId}, ${processId}) end`,
			);
			const primary = input.sortKey === "timeline" ? s.futureExecutions.nextRunAt : title;
			return db
				.select()
				.from(s.futureExecutions)
				.where(overviewWhere(input))
				.orderBy(
					input.sortKey !== "status" && input.sortDirection === "desc"
						? desc(primary)
						: asc(primary),
					asc(title),
					asc(s.futureExecutions.id),
				)
				.limit(input.limit)
				.all()
				.map(rowToFutureExecution);
		},

		/** @internal */
		listOverviewPage(input: FutureExecutionOverviewPageQuery): {
			/** @internal */
			items: FutureExecution[];
			/** @internal */
			total: number;
		} {
			const items = db
				.select()
				.from(s.futureExecutions)
				.where(overviewWhere(input))
				.orderBy(asc(s.futureExecutions.nextRunAt), asc(s.futureExecutions.createdAt))
				.limit(input.limit)
				.offset(input.offset)
				.all()
				.map(rowToFutureExecution);
			const total = this.countOverview(input);
			return { items, total };
		},

		/** @internal */
		listRunnableDue(asOf: string): FutureExecution[] {
			return db
				.select()
				.from(s.futureExecutions)
				.where(
					and(
						lte(s.futureExecutions.nextRunAt, asOf),
						sql`${s.futureExecutions.blockedReasonJson} is null`,
					),
				)
				.orderBy(asc(s.futureExecutions.nextRunAt), asc(s.futureExecutions.createdAt))
				.all()
				.map(rowToFutureExecution);
		},

		/** @internal */
		listBlockedCronDue(asOf: string): FutureExecution[] {
			return db
				.select()
				.from(s.futureExecutions)
				.where(
					and(
						lte(s.futureExecutions.nextRunAt, asOf),
						eq(s.futureExecutions.scheduleKind, "cron"),
						sql`${s.futureExecutions.blockedReasonJson} is not null`,
					),
				)
				.orderBy(asc(s.futureExecutions.nextRunAt), asc(s.futureExecutions.createdAt))
				.all()
				.map(rowToFutureExecution);
		},

		/** @internal */
		getScheduledActionByInstance(instanceId: string): FutureExecution | null {
			const row = db.select().from(s.futureExecutions).where(scheduledActionFor(instanceId)).get();
			return row ? rowToFutureExecution(row) : null;
		},

		/** @internal */
		updatePayloadJsonIfUnchanged(
			id: string,
			expectedPayloadJson: string,
			payloadJson: string,
		): FutureExecution | null {
			const updated = db
				.update(s.futureExecutions)
				.set({ payloadJson, updatedAt: now() })
				.where(
					and(
						eq(s.futureExecutions.id, id),
						eq(s.futureExecutions.payloadJson, expectedPayloadJson),
					),
				)
				.returning()
				.get();
			return updated ? rowToFutureExecution(updated) : null;
		},

		/** @internal */
		update(id: string, input: UpdateFutureExecutionInput): FutureExecution | null {
			const setValues: SQLiteUpdateSetSource<typeof s.futureExecutions> = {
				updatedAt: now(),
				scheduleKind: input.scheduleKind,
				processId: input.processId,
				instanceId: input.instanceId,
				launcherId: input.launcherId,
				actionId: input.actionId,
				payloadJson: input.payloadJson,
				cronExpression: input.cronExpression,
				nextRunAt: input.nextRunAt,
			};
			if (input.modelSelection !== undefined)
				Object.assign(setValues, modelSelectionColumns(input.modelSelection));
			if (input.blockedReason !== undefined)
				setValues.blockedReasonJson = input.blockedReason ?? null;

			const updated = db
				.update(s.futureExecutions)
				.set(setValues)
				.where(eq(s.futureExecutions.id, id))
				.returning()
				.get();
			return updated ? rowToFutureExecution(updated) : null;
		},

		/** @internal */
		applyOccurrence,

		/** @internal */
		commitOccurrence(change: OccurrenceChange) {
			const execution = applyOccurrence(change);
			if (!execution) throw new Error("Future execution changed before atomic commit");
			return execution;
		},

		/** @internal */
		cancelScheduledAction(instanceId: string) {
			const row = db
				.delete(s.futureExecutions)
				.where(scheduledActionFor(instanceId))
				.returning()
				.get();
			return row ? rowToFutureExecution(row) : null;
		},

		/** @internal */
		delete(id: string): boolean {
			const result = db.delete(s.futureExecutions).where(eq(s.futureExecutions.id, id)).run();
			return result.changes > 0;
		},
	};
}
