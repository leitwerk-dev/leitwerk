import { isPromise } from "node:util/types";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { RepositoryBundle } from "../db/repositories.js";
import { PendingWork } from "../pending-work.js";
import type { PollingCoordinator } from "../polling-coordinator.js";

function isMutation({ method, routeOptions }: FastifyRequest) {
	// The login callback consumes its one-time flow before awaiting the provider.
	if (routeOptions.url === "/auth/callback") return true;
	return method !== "GET" && method !== "HEAD" && method !== "OPTIONS";
}

/** Leave parked processes alone and avoid loading their prompts and state. @internal */
export function hasUnfinishedWork(repos: RepositoryBundle) {
	return (
		repos.launchRuns.listIncomplete().length > 0 ||
		repos.processes
			.countOverviewByLifecycle({})
			.some(
				({ lifecycleStatus }) => lifecycleStatus === "active" || lifecycleStatus === "discovered",
			) ||
		repos.leases.listActive().some((lease) => lease.state !== "idle") ||
		repos.sessionTransfers.listActive().length > 0
	);
}

/** Installed before route registration, only in a development session. @internal */
export function createDevelopmentReload(app: FastifyInstance) {
	const pending = new PendingWork();
	let paused = false;
	let closing = false;

	app.addHook("preClose", async () => {
		closing = true;
	});
	app.addHook("onRequest", async (request, reply) => {
		if (!isMutation(request)) return;
		if (paused) return reply.code(503).send({ error: "Reloading" });
		if (reply.raw.destroyed) return;
		// A disconnected client may never reach Fastify's onResponse hook.
		reply.raw.once("close", pending.begin()[Symbol.dispose]);
	});
	app.addHook("onRoute", (route) => {
		// WebSocket handlers receive (socket, request) and have no HTTP reply.
		if (route.websocket) return;
		const handler = route.handler;
		route.handler = function (request, reply) {
			if (!isMutation(request)) return handler.call(this, request, reply);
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
		async pause(polling: PollingCoordinator, busy: () => boolean, signal?: AbortSignal) {
			const canPause = () =>
				!closing && !signal?.aborted && !pending.busy && !polling.hasRunning() && !busy();
			if (paused || !canPause()) return false;
			const resume = () => {
				if (closing) return;
				paused = false;
				polling.start();
			};
			paused = true;
			let stopped = false;
			try {
				await polling.stop();
				if (!canPause()) return false;
				signal?.addEventListener("abort", resume, { once: true });
				stopped = true;
				return true;
			} finally {
				if (!stopped) resume();
			}
		},
	};
}
