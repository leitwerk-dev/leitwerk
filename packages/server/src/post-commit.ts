import { createDurableWsFrame, type DurableWsFrameInput } from "@leitwerk-dev/protocol";
import type { Broadcaster } from "./ws/broadcast.js";

const recordedChanges = {
	action: "Action recorded.",
	launch: "Process created.",
	schedule: "Schedule saved.",
	cancel: "Schedule canceled.",
};

/** Present the durable result without exposing exception text or inviting duplicate writes. @internal */
export function committedWarning(change: keyof typeof recordedChanges, code?: string): string {
	const recorded = recordedChanges[change];
	switch (code) {
		case "broadcast_failed":
			return `${recorded} Live updates may be incomplete. Refresh to see the latest state.`;
		case "queue_process_title_failed":
		case "queue_future_execution_title_failed":
			return `${recorded} Automatic title generation could not start. You can edit the title later.`;
		case "worker_reconcile_failed":
			return `${recorded} The worker could not apply the change. Check the process status for recovery options.`;
		case "input_dispatch_failed":
			return `${recorded} Delivery to the worker could not be confirmed. Check the queued inputs.`;
		case "extension_event_failed":
			return `${recorded} An extension could not finish processing the update. Check the process before continuing.`;
		default:
			return `${recorded} A follow-up step could not finish. Refresh to check the current status.`;
	}
}

/** Attempt every notification and retain the first failure for callers that report it. @internal */
export function createNotifications(
	broadcaster: Broadcaster,
	onError?: (code: string, error: unknown) => void,
) {
	let failure: { ok: false; code: string; message: string } | undefined;
	async function attempt(code: string, work: () => void | Promise<void>) {
		try {
			await work();
		} catch (error) {
			onError?.(code, error);
			failure ??= {
				ok: false,
				code,
				message: error instanceof Error ? error.message : String(error),
			};
		}
	}
	return {
		attempt,
		broadcast: (frame: DurableWsFrameInput) =>
			attempt("broadcast_failed", () => broadcaster.broadcast(createDurableWsFrame(frame))),
		get result() {
			return failure ?? { ok: true as const };
		},
	};
}
