import { createDurableWsFrame, type DurableWsFrameInput } from "@leitwerk-dev/protocol";
import type { Broadcaster } from "./ws/broadcast.js";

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
