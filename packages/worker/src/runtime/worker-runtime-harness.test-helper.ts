import { createEventBus } from "@leitwerk-dev/process-sdk";
import {
	createIpcMessage,
	type ServerToWorkerMessage,
	type WorkerStartPayload,
	type WorkerToServerMessage,
} from "@leitwerk-dev/worker-protocol";
import {
	createManualWorkerRuntimeScheduler,
	type ManualWorkerRuntimeScheduler,
} from "../test-helpers/manual-scheduler.test-helper.js";
import type { WorkerRuntimeAdapters, WorkerRuntimeConfig } from "./adapters.js";
import { createWorkerRuntime } from "./index.js";

export type { ManualWorkerRuntimeScheduler };
export { createManualWorkerRuntimeScheduler };

type ServerMessageType = ServerToWorkerMessage["type"];
type ServerMessagePayloadByType = {
	[T in ServerMessageType]: Extract<ServerToWorkerMessage, { type: T }>["payload"];
};
/** @internal */
type WorkerMessageType = WorkerToServerMessage["type"];
/** @internal */
type WorkerMessageByType<T extends WorkerMessageType> = Extract<
	WorkerToServerMessage,
	{
		/** @internal */
		type: T;
	}
>;
type MessageWaiter = {
	type: WorkerMessageType;
	count: number;
	resolve(message: WorkerToServerMessage): void;
};

/** @internal */
export interface WorkerRuntimeHarnessOptions {
	/** @internal */
	config?: Partial<WorkerRuntimeConfig>;
	/** Optional default used by start() and startLlmTo(). @internal */
	startPayload?: WorkerStartPayload;
	/** Model the server's durable terminal acknowledgement. Defaults to true. @internal */
	autoAcknowledgeTerminals?: boolean;
	/** Set false to drive recovery decisions explicitly. @internal */
	autoAllowRecovery?: boolean;
	/** Optional transport close handshake. @internal */
	transportClosed?: Promise<void>;
	/** @internal */
	adapters: Pick<WorkerRuntimeAdapters, "piFactory" | "gitOps"> &
		Partial<
			Pick<
				WorkerRuntimeAdapters,
				| "sessionSnapshots"
				| "resultImageTools"
				| "sampleCredentials"
				| "resolveWorkerProcess"
				| "stderr"
				| "extensionEvents"
			>
		>;
}

/** @internal */
export type WorkerRuntimeObservation =
	| {
			/** @internal */
			kind: "ipc";
			/** @internal */
			type: WorkerToServerMessage["type"];
	  }
	| {
			/** @internal */
			kind: "extension";
			/** @internal */
			event: string;
	  };

/** @internal */
export function createWorkerRuntimeHarness(options: WorkerRuntimeHarnessOptions) {
	let messageHandler: ((message: ServerToWorkerMessage) => void) | undefined;
	let errorHandler: ((error: Error) => void) | undefined;
	let connectHandler: (() => void) | undefined;
	const outgoing: WorkerToServerMessage[] = [];
	const waiters = new Set<MessageWaiter>();
	const messagesOfType = <T extends WorkerMessageType>(type: T): WorkerMessageByType<T>[] =>
		outgoing.filter((message) => message.type === type) as WorkerMessageByType<T>[];
	const notifyWaiters = (): void => {
		for (const waiter of waiters) {
			const matches = messagesOfType(waiter.type);
			const message = matches[waiter.count - 1];
			if (!message) continue;
			waiters.delete(waiter);
			waiter.resolve(message);
		}
	};
	const observations: WorkerRuntimeObservation[] = [];
	const exitCodes: number[] = [];
	let transportStartCount = 0;
	let transportStopCount = 0;
	let nextMessageId = 1;
	let latestStart: WorkerStartPayload | undefined;
	const instanceId = options.config?.instanceId ?? "proc_test";
	const workerId = options.config?.workerId ?? "worker_test";
	const deliver = <T extends ServerMessageType>(
		type: T,
		payload: ServerMessagePayloadByType[T],
	): void => {
		if (type === "worker.start") latestStart = payload as WorkerStartPayload;
		messageHandler?.(
			createIpcMessage({
				type,
				payload,
				messageId: `harness_${nextMessageId++}`,
				instanceId,
				workerId,
			} as never) as ServerToWorkerMessage,
		);
	};
	const decideRecovery = (
		request: WorkerMessageByType<"worker.recovery_request">,
		decision: ServerMessagePayloadByType["worker.recovery_decision"]["decision"],
		delayMs?: number,
	) => {
		const { requestId, turnRecordId } = request.payload;
		deliver("worker.recovery_decision", { requestId, turnRecordId, decision, delayMs });
	};
	const scheduler = createManualWorkerRuntimeScheduler();
	const transport: WorkerRuntimeAdapters["transport"] = {
		send(message) {
			outgoing.push(message);
			observations.push({ kind: "ipc", type: message.type });
			notifyWaiters();
			if (options.autoAllowRecovery !== false && message.type === "worker.recovery_request") {
				queueMicrotask(() => decideRecovery(message, "allow"));
			}
			if (
				options.autoAcknowledgeTerminals !== false &&
				(message.type === "worker.turn_outcome" || message.type === "worker.turn_failed")
			) {
				queueMicrotask(() =>
					deliver("worker.turn_terminal_recorded", {
						turnRecordId: message.payload.turnRecordId,
					}),
				);
			}
		},
		onMessage(handler) {
			messageHandler = handler;
		},
		onError(handler) {
			errorHandler = handler;
		},
		onConnect(handler) {
			connectHandler = handler;
		},
		start() {
			transportStartCount++;
		},
		stop() {
			transportStopCount++;
			return options.transportClosed;
		},
	};
	const delegatedExtensionEvents = options.adapters.extensionEvents ?? createEventBus();
	const extensionEvents: NonNullable<WorkerRuntimeAdapters["extensionEvents"]> = {
		emit(event, payload) {
			observations.push({ kind: "extension", event });
			delegatedExtensionEvents.emit(event, payload);
		},
		on(event, handler) {
			delegatedExtensionEvents.on(event, handler);
		},
		off(event, handler) {
			delegatedExtensionEvents.off(event, handler);
		},
	};
	const runtime = createWorkerRuntime({
		config: {
			instanceId,
			workerId,
			heartbeatIntervalMs: options.config?.heartbeatIntervalMs,
			turnMaxDurationMs: options.config?.turnMaxDurationMs,
			turnInactivityTimeoutMs: options.config?.turnInactivityTimeoutMs,
			turnAbortGracePeriodMs: options.config?.turnAbortGracePeriodMs,
		},
		adapters: {
			transport,
			scheduler,
			resultImageTools: options.adapters.resultImageTools ?? { create: () => null },
			piFactory: options.adapters.piFactory,
			gitOps: options.adapters.gitOps,
			sampleCredentials: options.adapters.sampleCredentials,
			resolveWorkerProcess: options.adapters.resolveWorkerProcess,
			stderr: options.adapters.stderr,
			extensionEvents,
			sessionSnapshots:
				options.adapters.sessionSnapshots ??
				({
					async uploadSnapshot() {
						return { kind: "uploaded", bytes: 0 } as const;
					},
				} satisfies WorkerRuntimeAdapters["sessionSnapshots"]),
			exit(code) {
				exitCodes.push(code);
			},
		},
	});

	return {
		/** @internal */
		scheduler,
		/** @internal */
		outgoing,
		/** @internal */
		observations,
		/** @internal */
		exitCodes,
		/** @internal */
		get transportStartCount() {
			return transportStartCount;
		},
		/** @internal */
		get transportStopCount() {
			return transportStopCount;
		},
		/** @internal */
		deliver,
		decideRecovery,
		/** @internal */
		async connect() {
			await runtime.start();
		},
		/** @internal */
		async start(payload = options.startPayload) {
			if (!payload) throw new Error("WorkerRuntimeHarness.start requires a start payload");
			await this.connect();
			deliver("worker.start", payload);
			await this.flush();
		},
		/** @internal */
		async stop(reason: string) {
			const terminal = [...outgoing]
				.reverse()
				.find(
					(message) =>
						message.type === "worker.turn_outcome" || message.type === "worker.turn_failed",
				);
			if (terminal) {
				deliver("worker.turn_terminal_recorded", {
					turnRecordId: terminal.payload.turnRecordId,
				});
				await this.flush();
			}
			await runtime.stop(reason);
		},
		/** @internal */
		async acceptStart(
			acceptance: {
				/** @internal */
				startRecordId?: string;
				/** @internal */
				turnRecordId?: string;
			} = {},
		) {
			if (!latestStart) throw new Error("Cannot accept a turn before worker.start");
			deliver("worker.turn_start_accepted", {
				startRecordId: acceptance.startRecordId ?? latestStart.turnStart.id,
				turnRecordId: acceptance.turnRecordId ?? latestStart.turnStart.proposedTurnRecordId,
			});
			await this.flush();
		},
		/** @internal */
		async startLlmTo<T extends WorkerMessageType>(
			type: T,
			payload = options.startPayload,
		): Promise<WorkerMessageByType<T>> {
			if (!payload) throw new Error("WorkerRuntimeHarness.startLlmTo requires a start payload");
			if (payload.bootstrap.kind !== "llm") {
				throw new Error("WorkerRuntimeHarness.startLlmTo requires an LLM start payload");
			}
			await this.start(payload);
			await this.waitForMessage("worker.ready");
			await this.acceptStart();
			return this.waitForMessage(type);
		},
		/** @internal */
		reconnect() {
			connectHandler?.();
		},
		/** @internal */
		failTransport(error: Error) {
			errorHandler?.(error);
		},
		/** @internal */
		async waitForMessage<T extends WorkerMessageType>(
			type: T,
			count = 1,
		): Promise<WorkerMessageByType<T>> {
			const matches = messagesOfType(type);
			if (matches.length >= count) return matches[count - 1] as (typeof matches)[number];
			return new Promise<(typeof matches)[number]>((resolve) =>
				waiters.add({
					type,
					count,
					resolve: (message) => resolve(message as (typeof matches)[number]),
				}),
			);
		},
		/** @internal */
		async flush() {
			for (let index = 0; index < 100; index++)
				await new Promise<void>((resolve) => setImmediate(resolve));
		},
	};
}

/** @internal */
export type WorkerRuntimeHarness = ReturnType<typeof createWorkerRuntimeHarness>;
