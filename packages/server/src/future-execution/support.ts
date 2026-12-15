import type { FutureExecution } from "@leitwerk-dev/domain";
import type { DurableWsFrameInput, ParsedScheduleRequest } from "@leitwerk-dev/protocol";
import { createNotifications } from "../post-commit.js";
import type { ProcessOperationCoordinator } from "../process-operation-coordinator.js";
import type { Broadcaster } from "../ws/broadcast.js";

export function resolveStoredScheduleRequest(
	execution: Pick<FutureExecution, "scheduleKind" | "nextRunAt" | "cronExpression">,
):
	| { ok: true; value: ParsedScheduleRequest }
	| { ok: false; issue: { code: string; message: string } } {
	if (execution.scheduleKind === "cron") {
		return execution.cronExpression
			? { ok: true, value: { mode: "cron", cronExpression: execution.cronExpression } }
			: {
					ok: false,
					issue: {
						code: "invalid_schedule",
						message: "Scheduled execution is missing its cron expression",
					},
				};
	}
	return { ok: true, value: { mode: "once", runAt: execution.nextRunAt } };
}

/** @internal */
export type FutureUpdatedFrame = Extract<DurableWsFrameInput, { type: "future.updated" }>;

export function futureUpdatedFrame(
	{ id, kind, instanceId }: Pick<FutureExecution, "id" | "kind" | "instanceId">,
	operation: FutureUpdatedFrame["payload"]["operation"],
): FutureUpdatedFrame {
	return {
		type: "future.updated",
		payload: { futureExecutionId: id, operation, kind },
		...(instanceId ? { instanceId } : {}),
	};
}

export async function publishFutureUpdates(
	broadcaster: Broadcaster,
	frames: readonly FutureUpdatedFrame[],
) {
	const notifications = createNotifications(broadcaster);
	for (const frame of frames) await notifications.broadcast(frame);
	return notifications.result;
}

export function futureExecutionLockKey(futureExecutionId: string): string {
	return `future_execution:${futureExecutionId}`;
}

export function runFutureExecutionExclusive<T>(
	processOperations: ProcessOperationCoordinator,
	futureExecutionId: string,
	operation: () => T | Promise<T>,
): Promise<T> {
	return processOperations.runExclusive(futureExecutionLockKey(futureExecutionId), operation);
}
