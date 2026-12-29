import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import type { ServerToWorkerMessage, WorkerToServerMessage } from "@leitwerk-dev/worker-protocol";
import type { WorkerIpcReporter } from "../worker-ipc-reporter.js";
import type { WorkerRuntimeScheduler } from "./adapters.js";

type Request = Extract<WorkerToServerMessage, { type: "worker.recovery_request" }>["payload"];
type Decision = Extract<ServerToWorkerMessage, { type: "worker.recovery_decision" }>["payload"];
/** @internal */
export type RequestRecovery = (
	request: Omit<Request, "requestId">,
) => Promise<"allow" | "committed">;

/** @internal */
export async function snapshotDigest(file: string) {
	const hash = createHash("sha256");
	for await (const part of createReadStream(file)) hash.update(part);
	return hash.digest("hex");
}

// The server owns deadlines. Timers here only wake the worker to recheck permission.
/** @internal */
export function createRecoveryBridge(
	reporter: WorkerIpcReporter,
	scheduler: WorkerRuntimeScheduler,
) {
	const pending = new Map<string, (reply: Decision) => void>();
	let stopped = false;
	let draining = false;
	const cancel = new Map<() => void, Request["operation"]>();
	async function wait(operation: Request["operation"], delayMs: number, message?: Request) {
		if (stopped || (draining && operation !== "terminal")) throw new Error("Recovery cancelled");
		const { promise, resolve, reject } = Promise.withResolvers<Decision | null>();
		const abort = () => reject(new Error("Recovery cancelled"));
		const timer = scheduler.setTimeout(() => resolve(null), delayMs);
		cancel.set(abort, operation);
		try {
			if (message) {
				pending.set(message.requestId, (reply) => {
					if (reply.turnRecordId === message.turnRecordId) resolve(reply);
				});
				reporter.project({ kind: "protocol", type: "worker.recovery_request", payload: message });
			}
			return await promise;
		} finally {
			scheduler.clearTimeout(timer);
			cancel.delete(abort);
			if (message) pending.delete(message.requestId);
		}
	}

	const request: RequestRecovery = async (input) => {
		const message = { ...input, requestId: randomUUID() };
		let lost = 0;
		for (;;) {
			const response = await wait(input.operation, 5000, message);
			if (!response) {
				if (++lost >= 3) throw new Error("Recovery authority unavailable");
				continue;
			}
			if (response.decision === "park") throw new Error(`Recovery blocked: ${response.reason}`);
			if (response.decision !== "wait") return response.decision;
			await wait(input.operation, Math.min(response.delayMs ?? 1000, 60000));
		}
	};
	return {
		request,
		handle(reply: Decision) {
			pending.get(reply.requestId)?.(reply);
		},
		drain() {
			draining = true;
			for (const [abort, operation] of cancel) if (operation !== "terminal") abort();
		},
		stop() {
			stopped = true;
			for (const abort of cancel.keys()) abort();
			cancel.clear();
		},
	};
}
