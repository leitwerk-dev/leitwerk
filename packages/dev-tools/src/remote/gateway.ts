import type { IncomingMessage, ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";

/** Coordinate the UI proxy with the serving process's idle check and shutdown. @internal */
export function createGatewayGuard(pauseApp: (signal: AbortSignal) => Promise<boolean>) {
	let attempt: { deadline: number; controller: AbortController } | undefined;
	let closing = false;
	const pending = new Set<Promise<void>>();

	async function pause(deadline: number) {
		if (closing || attempt || pending.size || Date.now() >= deadline) return false;
		const controller = new AbortController();
		attempt = { deadline, controller };
		try {
			if ((await pauseApp(controller.signal)) && !controller.signal.aborted) return true;
		} catch {
			// A failed pause leaves the previous generation available.
			controller.abort();
		}
		if (attempt?.controller === controller) attempt = undefined;
		return false;
	}

	return {
		forward(req: IncomingMessage, res: ServerResponse, next: () => void) {
			if (res.destroyed) return;
			if (closing || attempt || req.url?.startsWith("/internal/")) {
				res.statusCode = closing || attempt ? 503 : 404;
				res.end();
				return;
			}
			// A login or write is still in flight until the proxy finishes the
			// response, even if the backend has already sent it.
			if (req.url?.startsWith("/auth/") || !["GET", "HEAD", "OPTIONS"].includes(req.method ?? "")) {
				const done = new Promise<void>((resolve) => {
					res.once("close", () => {
						pending.delete(done);
						resolve();
					});
				});
				pending.add(done);
			}
			next();
		},
		async drain() {
			closing = true;
			// A Pod shutdown has a bounded grace period. Leave time to close
			// the application within the launcher's 25 second deadline.
			if (pending.size)
				await Promise.race([Promise.all(pending), delay(20_000, undefined, { ref: false })]);
		},
		async handle(message: unknown) {
			if (!message || typeof message !== "object") return;
			if ("cancelPause" in message) {
				if (attempt && message.cancelPause === attempt.deadline) {
					attempt.controller.abort();
					attempt = undefined;
				}
			} else if ("pauseBefore" in message && typeof message.pauseBefore === "number") {
				const pauseBefore = message.pauseBefore;
				return { pauseBefore, paused: await pause(pauseBefore) };
			}
		},
	};
}
