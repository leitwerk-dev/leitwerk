import { existsSync, writeFileSync } from "node:fs";
import {
	decodeServerToWorkerMessage,
	deserializeMessage,
	type ServerToWorkerMessage,
	serializeMessage,
	WORKER_IPC_CONNECT_TOKEN_ENV,
	WORKER_IPC_RECONNECT_ENV,
	WORKER_IPC_SERVER_URL_ENV,
	type WorkerToServerMessage,
} from "@leitwerk-dev/worker-protocol";
import { transportErrorCode } from "./transport-error.js";

// Keep the first failure and latest observation within Kubernetes' 4 KiB limit.
// Inputs are fixed transport summaries, never raw errors, URLs, or credentials.
/** @internal */
export function createConnectionDiagnosticRecorder(
	deps = {
		log: (message: string) => console.error(message),
		persist: (message: string) => {
			if (existsSync("/dev/termination-log")) writeFileSync("/dev/termination-log", message);
		},
	},
): (message: string) => void {
	let first = "";
	return (message) => {
		if (!message) {
			first = "";
		} else {
			first ||= message;
			deps.log(message);
		}
		try {
			deps.persist(message && first !== message ? `${first}\n${message}` : message);
		} catch {
			// Read-only filesystems must not prevent connection recovery; stderr remains available.
		}
	};
}

/** @internal */
export function resolveWorkerHttpUrl(serverUrl: string, pathname: string): string {
	const base = new URL(serverUrl);
	if (base.protocol === "ws:") base.protocol = "http:";
	if (base.protocol === "wss:") base.protocol = "https:";
	return new URL(pathname, base).toString();
}

/** @internal */
export interface WorkerIpc {
	send(message: WorkerToServerMessage): void;
	onMessage(handler: (message: ServerToWorkerMessage) => void): void;
	onError(handler: (error: Error) => void): void;
	onConnect?(handler: () => void): void;
	start(): void;
	stop(options?: { waitForPeer?: boolean }): void | Promise<void>;
}

function toError(error: unknown): Error {
	return error instanceof Error ? error : new Error(String(error));
}

interface WebSocketMessageEventLike {
	data: string | ArrayBuffer | Buffer;
}

interface WebSocketLike {
	readonly readyState: number;
	send(data: string): void;
	close(code?: number, reason?: string): void;
	addEventListener(event: "open", handler: () => void): void;
	addEventListener(event: "message", handler: (event: WebSocketMessageEventLike) => void): void;
	addEventListener(event: "error", handler: (event: unknown) => void): void;
	addEventListener(
		event: "close",
		handler: (event?: { code?: number; reason?: string }) => void,
	): void;
}

type WebSocketCtor = new (url: string) => WebSocketLike;

function toWebSocketUrl(input: {
	serverUrl: string;
	instanceId: string;
	workerId: string;
}): string {
	const url = new URL("/internal/workers/connect", input.serverUrl);
	if (url.protocol === "https:") {
		url.protocol = "wss:";
	} else if (url.protocol === "http:") {
		url.protocol = "ws:";
	} else if (url.protocol !== "wss:" && url.protocol !== "ws:") {
		throw new Error("Worker WebSocket IPC requires an http(s) or ws(s) server URL");
	}
	url.searchParams.set("instanceId", input.instanceId);
	url.searchParams.set("workerId", input.workerId);
	return url.toString();
}

function webSocketDataToText(data: WebSocketMessageEventLike["data"]): string {
	if (typeof data === "string") {
		return data;
	}
	if (data instanceof ArrayBuffer) {
		return Buffer.from(data).toString("utf8");
	}
	return data.toString("utf8");
}

export function createWebSocketWorkerIpc(input: {
	serverUrl: string;
	instanceId: string;
	workerId: string;
	token: string;
	reconnect?: boolean;
	onDiagnostic?: (message: string) => void;
}): WorkerIpc {
	let messageHandler: ((message: ServerToWorkerMessage) => void) | undefined;
	let errorHandler: ((error: Error) => void) | undefined;
	let connectHandler: (() => void) | undefined;
	let socket: WebSocketLike | null = null;
	let started = false;
	let stopping = false;
	let reconnectAttempt = 0;
	let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
	let openedOnce = false;
	const outbound: string[] = [];

	const reconnectEnabled = input.reconnect === true;
	const emitError = (error: unknown) => errorHandler?.(toError(error));
	const diagnostic = (detail: string) =>
		`Worker connection ${openedOnce ? "reconnecting" : "initial_connect"}: attempt=${reconnectAttempt + 1}; ${detail}`;
	const clearReconnectTimer = () => {
		if (reconnectTimer) {
			clearTimeout(reconnectTimer);
			reconnectTimer = null;
		}
	};
	const sendText = (text: string): boolean => {
		if (!socket || socket.readyState !== 1) {
			return false;
		}
		try {
			socket.send(text);
			return true;
		} catch (error) {
			if (!reconnectEnabled) {
				emitError(error);
			}
			return false;
		}
	};
	const flushOutbound = () => {
		if (!sendText(input.token)) {
			return;
		}
		if (openedOnce) {
			connectHandler?.();
		}
		openedOnce = true;
		for (let next = outbound.shift(); next; next = outbound.shift()) {
			if (!sendText(next)) {
				outbound.unshift(next);
				break;
			}
		}
	};
	const deliverText = (text: string) => {
		const parsed = deserializeMessage(text);
		if (!parsed.ok) {
			emitError(new Error(parsed.error));
			return;
		}
		const decoded = decodeServerToWorkerMessage(parsed.message);
		if (!decoded.ok) {
			emitError(new Error(decoded.error));
			return;
		}
		messageHandler?.(decoded.message);
	};
	const scheduleReconnect = (connect: () => void) => {
		if (!started || stopping || !reconnectEnabled || reconnectTimer) {
			return;
		}
		const delayMs = Math.min(5_000, 100 * 2 ** Math.min(reconnectAttempt, 6));
		reconnectAttempt += 1;
		reconnectTimer = setTimeout(() => {
			reconnectTimer = null;
			connect();
		}, delayMs);
		// A pending connection must keep the worker alive, including before bootstrap.
		// stop() clears this timer; the server owns the startup deadline.
	};

	return {
		send(message) {
			const line = serializeMessage(message);
			if (!socket || socket.readyState !== 1) {
				outbound.push(line);
				return;
			}
			if (!sendText(line)) {
				outbound.unshift(line);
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
			if (started) {
				return;
			}
			const WebSocketImpl = (globalThis as unknown as { WebSocket?: WebSocketCtor }).WebSocket;
			if (!WebSocketImpl) {
				throw new Error("WebSocket IPC requested, but no WebSocket implementation is available");
			}
			started = true;
			stopping = false;
			const connect = () => {
				if (!started || stopping) {
					return;
				}
				socket = new WebSocketImpl(toWebSocketUrl(input));
				socket.addEventListener("open", () => {
					input.onDiagnostic?.("");
					reconnectAttempt = 0;
					flushOutbound();
				});
				socket.addEventListener("message", (event) => deliverText(webSocketDataToText(event.data)));
				socket.addEventListener("error", (event) => {
					if (stopping) return;
					input.onDiagnostic?.(
						diagnostic(`error=${transportErrorCode(event) ?? "websocket_error"}`),
					);
					if (!reconnectEnabled) {
						emitError(event instanceof Error ? event : new Error("Worker WebSocket error"));
					}
				});
				socket.addEventListener("close", (event) => {
					if (stopping) {
						return;
					}
					input.onDiagnostic?.(
						diagnostic(`close=${Number.isInteger(event?.code) ? event?.code : "unknown"}`),
					);
					socket = null;
					if (reconnectEnabled && event?.code !== 1008) {
						scheduleReconnect(connect);
						return;
					}
					emitError(
						new Error(
							event?.reason
								? `Worker WebSocket connection closed: ${event.reason}`
								: "Worker WebSocket connection closed",
						),
					);
				});
			};
			connect();
		},
		stop(options) {
			if (!started) {
				return;
			}
			started = false;
			stopping = true;
			clearReconnectTimer();
			const closing = socket;
			socket = null;
			outbound.length = 0;
			if (options?.waitForPeer && closing?.readyState === 1) {
				// WebSocket close frames follow prior data frames. Give the peer time
				// to read worker.failed before process exit can mask its classification.
				return new Promise<void>((resolve) => {
					const timeout = setTimeout(resolve, 1_000);
					closing.addEventListener("close", () => {
						clearTimeout(timeout);
						resolve();
					});
					closing.close(1000, "worker ipc stopped");
				});
			}
			closing?.close(1000, "worker ipc stopped");
		},
	};
}

export function createWorkerIpcFromEnvironment(input: {
	/** Observe sanitized connection summaries without replacing standard diagnostics. */
	onDiagnostic?: (message: string) => void;
	env?: NodeJS.ProcessEnv;
	instanceId: string;
	workerId: string;
}): WorkerIpc {
	const env = input.env ?? process.env;
	const serverUrl = env[WORKER_IPC_SERVER_URL_ENV];
	const token = env[WORKER_IPC_CONNECT_TOKEN_ENV];
	if (!serverUrl || !token) {
		throw new Error("WebSocket worker IPC requires LEITWERK_SERVER_URL and worker token env");
	}
	const recordDiagnostic = createConnectionDiagnosticRecorder();
	return createWebSocketWorkerIpc({
		serverUrl,
		instanceId: input.instanceId,
		workerId: input.workerId,
		token,
		reconnect: env[WORKER_IPC_RECONNECT_ENV] === "1",
		onDiagnostic(message) {
			recordDiagnostic(message);
			input.onDiagnostic?.(message);
		},
	});
}
