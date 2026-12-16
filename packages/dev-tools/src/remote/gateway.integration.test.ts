import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import { expect, it, vi } from "vitest";
import { createGatewayGuard } from "./gateway.js";
import { listen } from "./http.js";
import { pauseChild } from "./launcher.js";

it("reports a failed pause even when the child exits before cancellation can be sent", async () => {
	const child = Object.assign(new EventEmitter(), {
		connected: true,
		send(_message: unknown, callback?: (error: Error) => void) {
			const error = new Error("broken pipe");
			if (callback) callback(error);
			else child.emit("error", error);
		},
	}) as unknown as ChildProcess;
	await expect(pauseChild(child)).rejects.toMatchObject({ status: 422 });
});

it("cancels a timed-out pause and ignores its late success when the next pause is busy", async () => {
	const attempts: AbortSignal[] = [];
	const guard = createGatewayGuard(async (signal) => {
		attempts.push(signal);
		return attempts.length !== 2;
	});
	const replies: unknown[] = [];
	// Hold only the first IPC reply. The gateway itself has already paused.
	const child = Object.assign(new EventEmitter(), {
		connected: true,
		send(message: unknown) {
			void guard.handle(message).then((reply) => {
				if (!reply) return;
				replies.push(reply);
				if (replies.length === 2) child.emit("message", replies[0]);
				if (replies.length > 1) child.emit("message", reply);
			});
		},
	}) as unknown as ChildProcess;
	vi.useFakeTimers();
	try {
		const first = expect(pauseChild(child)).rejects.toThrow("Pause failed (timeout)");
		await vi.advanceTimersByTimeAsync(30_001);
		await first;
		expect(attempts[0].aborted).toBe(true);
		await expect(pauseChild(child)).rejects.toMatchObject({ status: 423 });
		await pauseChild(child);
		expect(attempts).toHaveLength(3);
		expect(attempts[2].aborted).toBe(false);
	} finally {
		vi.useRealTimers();
	}
});

it("finishes a proxied login response before closing and refuses new traffic while draining", async () => {
	const guard = createGatewayGuard(async () => true);
	const exchange = Promise.withResolvers<void>();
	const started = Promise.withResolvers<void>();
	await using gateway = createServer((req, res) => {
		guard.forward(req, res, () => {
			started.resolve();
			void exchange.promise.then(() => {
				res.writeHead(302, { "set-cookie": "session=test", location: "/" }).end();
			});
		});
	});
	await listen(gateway, { host: "127.0.0.1", port: 0 });
	const address = gateway.address();
	if (!address || typeof address === "string") throw new Error("Missing port");
	const url = `http://127.0.0.1:${address.port}`;
	const callback = fetch(`${url}/auth/callback?code=test`, { redirect: "manual" });
	try {
		await started.promise;
		expect(await guard.handle({ pauseBefore: Date.now() + 1000 })).toMatchObject({ paused: false });
		const closing = guard.drain().then(() => gateway.closeAllConnections());
		expect((await fetch(url)).status).toBe(503);
		exchange.resolve();
		expect((await callback).headers.get("set-cookie")).toBe("session=test");
		await closing;
	} finally {
		exchange.resolve();
		await callback;
	}
});
