import type { ProcessAttentionKind } from "@leitwerk-dev/protocol/http-contracts";
import { sql } from "drizzle-orm";
import * as s from "./schema.js";

/** Only turns with a current, non-passive operator choice. @internal */
export type DecisionTurn = readonly [processId: string, turnId: string];

/** Use the same reason before pagination, in facet counts and on the returned row.
 * Keep the outer identifier qualified inside the correlated subqueries. @internal */
export function overviewAttention(decisions: readonly DecisionTurn[]) {
	const process = s.processInstances;
	// Bind the definition pairs once. Neither instance state nor a list of matching
	// run IDs needs to leave SQLite to select the requested window.
	const humanDecision = sql`(${process}.process_id, ${process}.selected_turn_id) in (
		select json_extract(value, '$[0]'), json_extract(value, '$[1]')
		from json_each(${JSON.stringify(decisions)})
	)`;
	const scheduledAction = sql`(
		select case when f.blocked_reason_json is null then 'scheduled_action' else 'blocked_action' end
		from ${s.futureExecutions} f
		where f.instance_id = ${process}.id and f.kind = 'action'
	)`;
	// An open request alone does not establish that it is still answerable.
	// Match the selected turn, accepted start and live attempt before its request.
	const currentRequest = sql`(
		select case
			when exists (
				select 1 from ${s.processQuestionRequests} q
				join ${s.workerLeases} l on l.id = t.accepted_worker_lease_id
					and l.instance_id = t.instance_id and l.exited_at is null
				where q.instance_id = t.instance_id and q.turn_record_id = t.id and q.status = 'open'
			) then 'question'
			when exists (
				select 1 from ${s.processToolApprovalRequests} a
				where a.instance_id = t.instance_id and a.turn_record_id = t.id and a.status = 'open'
			) then 'tool_approval'
		end
		from ${s.turnStartRecords} r
		join ${s.turnRecords} t on t.turn_start_record_id = r.id and t.instance_id = r.instance_id
		where r.id = ${process}.current_worker_start_id and r.instance_id = ${process}.id
			and r.turn_id = ${process}.selected_turn_id and t.turn_id = r.turn_id
			and json_extract(r.state_json, '$.kind') = 'accepted'
			and json_extract(r.state_json, '$.turnRecordId') = t.id and t.status = 'running'
	)`;
	return sql<ProcessAttentionKind | null>`case ${process}.lifecycle_status
		when 'error' then 'error'
		when 'active' then ${currentRequest}
		when 'waiting' then coalesce(${scheduledAction},
			case when ${humanDecision} then 'decision' else 'external_wait' end)
	end`;
}
