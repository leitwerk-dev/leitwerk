import { IPC_PROTOCOL_VERSION } from "./ipc-codec.js";

/**
 * Compatibility version for the server ↔ worker runtime API.
 *
 * Container image labels use the same value (`leitwerk.dev/worker-api-version`).
 * Workers also report it in `worker.hello` so the server can fail fast when a
 * pod image is from an incompatible leitwerk build line.
 */
/** @public */
export const WORKER_API_VERSION = "2027-01-02";

/** Current and readable snapshot producers. The earlier pair applies only to immutable resources, never live messages. @internal */
export const PI_RESOURCE_API_VERSIONS = [
	{ workerApiVersion: WORKER_API_VERSION, protocolVersion: IPC_PROTOCOL_VERSION },
	{ workerApiVersion: "2026-09-16", protocolVersion: "leitwerk/worker-ipc/v1" },
] as const;
