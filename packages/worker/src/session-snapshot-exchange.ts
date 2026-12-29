import { readFile } from "node:fs/promises";
import { isEnoent } from "@leitwerk-dev/process-sdk";
import {
	buildWorkerSessionSnapshotPath,
	WORKER_IPC_SERVER_URL_ENV,
	WORKER_SESSION_SNAPSHOT_CONTENT_TYPE,
	WORKER_SESSION_SNAPSHOT_REASON_HEADER,
	WORKER_SESSION_SNAPSHOT_TURN_RECORD_ID_HEADER,
	WORKER_SESSION_SNAPSHOT_WORKER_ID_HEADER,
	WORKER_SNAPSHOT_TOKEN_ENV,
} from "@leitwerk-dev/worker-protocol";
import { resolveWorkerHttpUrl } from "./ipc.js";

/** @internal */
export type SessionSnapshotUploadResult =
	| {
			/** @internal */
			kind: "disabled";
	  }
	| {
			/** @internal */
			kind: "missing";
	  }
	| {
			/** @internal */
			kind: "empty";
	  }
	| {
			/** @internal */
			kind: "uploaded";
			/** @internal */
			bytes: number;
	  };

/** @internal */
export interface WorkerSessionSnapshotUploadMetadata {
	turnRecordId?: string | null;
}

/** @internal */
export interface WorkerSessionSnapshotExchange {
	uploadSnapshot(
		treeFile: string,
		reason: string,
		metadata?: WorkerSessionSnapshotUploadMetadata,
	): Promise<SessionSnapshotUploadResult>;
}

type FetchLike = typeof fetch;

export function createWorkerSessionSnapshotExchange(input: {
	serverUrl: string;
	token: string;
	instanceId: string;
	workerId: string;
	fetchImpl?: FetchLike;
	timeoutMs?: number;
}): WorkerSessionSnapshotExchange {
	const fetchImpl = input.fetchImpl ?? globalThis.fetch;
	if (!fetchImpl) {
		return disabledWorkerSessionSnapshotExchange;
	}
	const timeoutMs = input.timeoutMs ?? 30_000;
	const snapshotUrl = resolveWorkerHttpUrl(
		input.serverUrl,
		buildWorkerSessionSnapshotPath(input.instanceId),
	);
	const authHeaders = {
		authorization: `Bearer ${input.token}`,
		[WORKER_SESSION_SNAPSHOT_WORKER_ID_HEADER]: input.workerId,
	};

	return {
		async uploadSnapshot(treeFile, reason, metadata = {}) {
			let content: string;
			try {
				content = await readFile(treeFile, "utf8");
			} catch (error) {
				if (isEnoent(error)) return { kind: "missing" };
				throw error;
			}
			if (content.length === 0) return { kind: "empty" };
			const response = await fetchImpl(snapshotUrl, {
				method: "PUT",
				headers: {
					...authHeaders,
					"content-type": WORKER_SESSION_SNAPSHOT_CONTENT_TYPE,
					[WORKER_SESSION_SNAPSHOT_REASON_HEADER]: reason,
					...(metadata.turnRecordId
						? { [WORKER_SESSION_SNAPSHOT_TURN_RECORD_ID_HEADER]: metadata.turnRecordId }
						: {}),
				},
				body: content,
				signal: AbortSignal.timeout(timeoutMs),
			}).catch((cause: unknown) => {
				throw new Error("Session snapshot transport failed", { cause });
			});
			if (!response.ok) {
				const diagnostic = await response.json().catch(() => null);
				const code =
					typeof diagnostic?.code === "string" &&
					/^snapshot_(ingestion|too_large|validation|replacement)$/.test(diagnostic.code)
						? diagnostic.code
						: undefined;
				const requestId =
					typeof diagnostic?.requestId === "string" && /^[\w.-]{1,128}$/.test(diagnostic.requestId)
						? diagnostic.requestId
						: undefined;
				const value = response.headers.get("retry-after");
				const delay = value
					? /^\d+$/.test(value)
						? Number(value) * 1000
						: Date.parse(value) - Date.now()
					: 0;
				throw new SnapshotUploadError(
					response.status,
					code,
					requestId,
					Number.isFinite(delay) && delay > 0 ? delay : undefined,
				);
			}
			return { kind: "uploaded", bytes: Buffer.byteLength(content, "utf8") };
		},
	};
}

/** @internal */
export class SnapshotUploadError extends Error {
	constructor(
		readonly status: number,
		readonly code?: string,
		readonly requestId?: string,
		readonly retryAfterMs?: number,
	) {
		super(
			`Session snapshot upload failed with HTTP ${status}${code ? ` ${code}` : ""}${requestId ? ` request=${requestId}` : ""}`,
		);
	}
}

export const disabledWorkerSessionSnapshotExchange: WorkerSessionSnapshotExchange = {
	async uploadSnapshot() {
		return { kind: "disabled" };
	},
};

export function createWorkerSessionSnapshotExchangeFromEnv(input: {
	env?: NodeJS.ProcessEnv;
	instanceId: string;
	workerId: string;
	fetchImpl?: FetchLike;
	timeoutMs?: number;
}): WorkerSessionSnapshotExchange {
	const env = input.env ?? process.env;
	const serverUrl = env[WORKER_IPC_SERVER_URL_ENV];
	const token = env[WORKER_SNAPSHOT_TOKEN_ENV];
	if (!serverUrl || !token) {
		return disabledWorkerSessionSnapshotExchange;
	}
	return createWorkerSessionSnapshotExchange({
		serverUrl,
		token,
		instanceId: input.instanceId,
		workerId: input.workerId,
		fetchImpl: input.fetchImpl,
		timeoutMs: input.timeoutMs,
	});
}
