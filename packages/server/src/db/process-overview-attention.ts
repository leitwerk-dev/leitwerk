import type { ProcessAttentionKind } from "@leitwerk-dev/protocol/http-contracts";
import { sql } from "drizzle-orm";
import type { DecisionTurn } from "../process-action-registry.js";
import * as s from "./schema.js";

const process = s.processInstances;

function scheduledAction(field: "kind" | "at") {
	const value =
		field === "at"
			? sql`json_extract(f.blocked_reason_json, '$.detectedAt')`
			: sql`case when f.blocked_reason_json is null then 'scheduled_action' else 'blocked_action' end`;
	return sql`(select ${value} from ${s.futureExecutions} f
		where f.instance_id = ${process}.id and f.kind = 'action')`;
}

// Use the same accepted attempt and live lease for the reason and the queue order.
function currentRequest(field: "kind" | "at") {
	const question = field === "at" ? sql`max(q.asked_at)` : sql`'question'`;
	const approval = field === "at" ? sql`max(a.requested_at)` : sql`'tool_approval'`;
	return sql`(
		select coalesce(
			(select ${question} from ${s.processQuestionRequests} q
				join ${s.workerLeases} l on l.id = t.accepted_worker_lease_id
					and l.instance_id = t.instance_id and l.exited_at is null
				where q.instance_id = t.instance_id and q.turn_record_id = t.id and q.status = 'open'),
			(select ${approval} from ${s.processToolApprovalRequests} a
				where a.instance_id = t.instance_id and a.turn_record_id = t.id and a.status = 'open')
		)
		from ${s.turnStartRecords} r
		join ${s.turnRecords} t on t.turn_start_record_id = r.id and t.instance_id = r.instance_id
		where r.id = ${process}.current_worker_start_id and r.instance_id = ${process}.id
			and r.turn_id = ${process}.selected_turn_id and t.turn_id = r.turn_id
			and json_extract(r.state_json, '$.kind') = 'accepted'
			and json_extract(r.state_json, '$.turnRecordId') = t.id and t.status = 'running'
	)`;
}

/** An open request or blocked action need not update its owning process. @internal */
export function attentionTime() {
	return sql<string>`coalesce(case ${process}.lifecycle_status
		when 'active' then ${currentRequest("at")}
		when 'waiting' then ${scheduledAction("at")}
	end, ${process}.updated_at)`;
}

/** Classify the process before pagination, for counts and for the returned row. @internal */
export function overviewAttention(decisions: readonly DecisionTurn[] = []) {
	// Bind definition pairs once without loading instance state into the presenter.
	const humanDecision = sql`(${process}.process_id, ${process}.selected_turn_id) in (
		select json_extract(value, '$[0]'), json_extract(value, '$[1]')
		from json_each(${JSON.stringify(decisions)})
	)`;
	return sql<ProcessAttentionKind | null>`case ${process}.lifecycle_status
		when 'error' then 'error'
		when 'active' then ${currentRequest("kind")}
		when 'waiting' then coalesce(${scheduledAction("kind")},
			case when ${humanDecision} then 'decision' else 'external_wait' end)
	end`;
}
