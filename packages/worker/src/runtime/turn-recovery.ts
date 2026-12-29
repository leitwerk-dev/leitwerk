import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import type { ServerToWorkerMessage, WorkerToServerMessage } from "@leitwerk-dev/worker-protocol";
import type { WorkerIpcReporter } from "../worker-ipc-reporter.js";
import type { WorkerRuntimeScheduler } from "./adapters.js";

type Request = Extract<WorkerToServerMessage, { type: "worker.recovery_request" }>["payload"];
type Decision = Extract<ServerToWorkerMessage, { type: "worker.recovery_decision" }>["payload"];
export type RequestRecovery = (
	request: Omit<Request, "requestId">,
) => Promise<"allow" | "committed">;

export async function snapshotDigest(file: string) {
	const hash = createHash("sha256");
	for await (const part of createReadStream(file)) hash.update(part);
	return hash.digest("hex");
}

// The server owns deadlines. Timers here only wake the worker to recheck permission.
export function createRecoveryBridge(
	reporter: WorkerIpcReporter,
	scheduler: WorkerRuntimeScheduler,
) {
	const pending = new Map<string, (reply: Decision) => void>();
	let stopped = false;
	const cancel = new Set<() => void>();
	const request: RequestRecovery = async (input) => {
		const requestId = randomUUID();
		let lost = 0;
		while (!stopped) {
			const response = await new Promise<Decision | null>((resolve, reject) => {
				const timer = scheduler.setTimeout(() => {
					cancel.delete(abort);
					resolve(null);
				}, 5000);
				const abort = () => {
					scheduler.clearTimeout(timer);
					reject(new Error("Recovery cancelled"));
				};
				cancel.add(abort);
				pending.set(requestId, (reply) => {
					if (reply.turnRecordId !== input.turnRecordId) return;
					scheduler.clearTimeout(timer);
					cancel.delete(abort);
					resolve(reply);
				});
				try {
					reporter.project({
						kind: "protocol",
						type: "worker.recovery_request",
						payload: { ...input, requestId },
					});
				} catch (error) {
					scheduler.clearTimeout(timer);
					cancel.delete(abort);
					reject(error);
				}
			}).finally(() => pending.delete(requestId));
			if (!response) {
				if (++lost >= 3) throw new Error("Recovery authority unavailable");
				continue;
			}
			if (response.decision === "park") throw new Error(`Recovery blocked: ${response.reason}`);
			if (response.decision !== "wait") return response.decision;
			await new Promise<void>((resolve, reject) => {
				const abort = () => {
					scheduler.clearTimeout(timer);
					reject(new Error("Recovery cancelled"));
				};
				const timer = scheduler.setTimeout(
					() => {
						cancel.delete(abort);
						resolve();
					},
					Math.min(response.delayMs ?? 1000, 60000),
				);
				cancel.add(abort);
			});
		}
		throw new Error("Recovery cancelled");
	};
	return {
		request,
		handle(reply: Decision) {
			pending.get(reply.requestId)?.(reply);
		},
		stop() {
			stopped = true;
			for (const abort of cancel) abort();
			cancel.clear();
		},
	};
}
