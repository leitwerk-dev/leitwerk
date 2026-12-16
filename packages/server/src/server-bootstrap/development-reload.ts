import { isPromise } from "node:util/types";
import type { FastifyInstance } from "fastify";
import { PendingWork } from "../pending-work.js";
import type { PollingCoordinator } from "../polling-coordinator.js";

function isMutation(method: string) {
	return method !== "GET" && method !== "HEAD" && method !== "OPTIONS";
}

/** Installed before route registration, only in a development session. @internal */
export function createDevelopmentReload(app: FastifyInstance) {
	const pending = new PendingWork();
	let paused = false;

	app.addHook("onRequest", async (request, reply) => {
		if (!isMutation(request.method)) return;
		if (paused) return reply.code(503).send({ error: "Reloading" });
		if (reply.raw.destroyed) return;
		// A disconnected client may never reach Fastify's onResponse hook.
		reply.raw.once("close", pending.begin()[Symbol.dispose]);
	});
	app.addHook("onRoute", (route) => {
		const handler = route.handler;
		route.handler = function (request, reply) {
			if (!isMutation(request.method)) return handler.call(this, request, reply);
			if (paused) return reply.code(503).send({ error: "Reloading" });
			const result = handler.call(this, request, reply);
			// A write can outlive its HTTP connection. Preserve synchronous handlers'
			// return semantics and keep async handlers counted until they settle.
			return isPromise(result) ? result.finally(pending.begin()[Symbol.dispose]) : result;
		};
	});

	return {
		pending,
		get paused() {
			return paused;
		},
		async pause(polling: PollingCoordinator, busy: () => boolean) {
			const working = () => pending.busy || polling.hasRunning() || busy();
			if (paused || working()) return false;
			paused = true;
			let stopped = false;
			try {
				await polling.stop();
				stopped = !working();
				return stopped;
			} finally {
				if (!stopped) {
					paused = false;
					polling.start();
				}
			}
		},
	};
}
