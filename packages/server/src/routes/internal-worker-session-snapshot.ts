import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import {
	WORKER_SESSION_SNAPSHOT_CONTENT_TYPE,
	WORKER_SESSION_SNAPSHOT_REASON_HEADER,
	WORKER_SESSION_SNAPSHOT_TURN_RECORD_ID_HEADER,
	WORKER_SESSION_SNAPSHOT_WORKER_ID_HEADER,
} from "@leitwerk-dev/worker-protocol";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { RepositoryBundle } from "../db/repositories.js";
import { resolveCurrentExecutionTurnRecordId } from "../process-execution.js";
import type { ProcessSessionSnapshotStore } from "../process-session-store.js";
import { detectSkillInvocations } from "../skills/invocation-detector.js";
import { authenticateActiveWorker, headerValue } from "./internal-worker-auth.js";

const DEFAULT_SESSION_SNAPSHOT_BODY_LIMIT_BYTES = 128 * 1024 * 1024;

interface ParsedSnapshotBody {
	digest: string;
	bytes: number;
	path: string;
}

function validateJsonLine(line: string, lineNumber: number): void {
	if (line.trim() === "") return;
	try {
		JSON.parse(line);
	} catch {
		throw Object.assign(new Error(`Session snapshot line ${lineNumber} is not valid JSON`), {
			statusCode: 400,
		});
	}
}

async function streamSnapshotToTempFile(
	payload: Readable,
	bodyLimit: number,
): Promise<ParsedSnapshotBody> {
	const dir = await mkdtemp(path.join(tmpdir(), "leitwerk-session-snapshot-"));
	const file = path.join(dir, "snapshot.jsonl");
	const digest = createHash("sha256");
	let bytes = 0;
	const decoder = new StringDecoder("utf8");
	let pendingLine = "";
	let lineNumber = 1;
	try {
		for await (const chunk of payload) {
			const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
			bytes += buffer.length;
			digest.update(buffer);
			if (bytes > bodyLimit) {
				throw Object.assign(new Error("Session snapshot exceeds the configured maximum size"), {
					statusCode: 413,
				});
			}
			await writeFile(file, buffer, { flag: "a" });
			pendingLine += decoder.write(buffer);
			let newlineIndex = pendingLine.indexOf("\n");
			while (newlineIndex >= 0) {
				validateJsonLine(pendingLine.slice(0, newlineIndex), lineNumber);
				pendingLine = pendingLine.slice(newlineIndex + 1);
				lineNumber += 1;
				newlineIndex = pendingLine.indexOf("\n");
			}
		}
		pendingLine += decoder.end();
		validateJsonLine(pendingLine, lineNumber);
		return { path: file, bytes, digest: digest.digest("hex") };
	} catch (error) {
		await rm(dir, { recursive: true, force: true });
		throw error;
	}
}

function registerSnapshotContentTypeParser(app: FastifyInstance, bodyLimit: number): void {
	if (!app.hasContentTypeParser(WORKER_SESSION_SNAPSHOT_CONTENT_TYPE)) {
		app.addContentTypeParser(WORKER_SESSION_SNAPSHOT_CONTENT_TYPE, (_request, payload, done) => {
			streamSnapshotToTempFile(payload, bodyLimit).then(
				(body) => done(null, body),
				(error) => done(error as Error),
			);
		});
	}
}

function validateTurnRecord(input: {
	request: FastifyRequest;
	reply: FastifyReply;
	instanceId: string;
	processes: Pick<RepositoryBundle, "processes">["processes"];
	turnStarts: Pick<RepositoryBundle, "turnStarts">["turnStarts"];
	leases: Pick<RepositoryBundle, "leases">["leases"];
}): boolean {
	const currentProcess = input.processes.getById(input.instanceId);
	if (!currentProcess) {
		input.reply.code(404).send({ error: "Process instance not found" });
		return false;
	}
	const suppliedTurnRecordId = headerValue(
		input.request.headers[WORKER_SESSION_SNAPSHOT_TURN_RECORD_ID_HEADER],
	);
	const expectedTurnRecordId = resolveCurrentExecutionTurnRecordId(
		currentProcess,
		input.turnStarts,
	);
	if ((suppliedTurnRecordId ?? null) !== expectedTurnRecordId) {
		const reason = headerValue(input.request.headers[WORKER_SESSION_SNAPSHOT_REASON_HEADER]);
		const lease = input.leases.getByInstance(input.instanceId);
		const isDrainingCleanupSnapshot =
			suppliedTurnRecordId === null &&
			reason === "before_cleanup_completed" &&
			lease?.state === "draining";
		if (isDrainingCleanupSnapshot) return true;
		input.reply
			.code(409)
			.send({ error: "Session snapshot turn record does not match current process turn" });
		return false;
	}
	return true;
}

export function registerInternalWorkerSessionSnapshotRoutes(input: {
	app: FastifyInstance;
	sessionSnapshots: ProcessSessionSnapshotStore;
	leases: Pick<RepositoryBundle, "leases">["leases"];
	processes: Pick<RepositoryBundle, "processes">["processes"];
	turnStarts: Pick<RepositoryBundle, "turnStarts">["turnStarts"];
	turnRecords: Pick<RepositoryBundle, "turnRecords">["turnRecords"];
	skills: Pick<RepositoryBundle, "skills">["skills"];
	events?: RepositoryBundle["events"];
	maxSnapshotBytes?: number;
}): void {
	const bodyLimit = input.maxSnapshotBytes ?? DEFAULT_SESSION_SNAPSHOT_BODY_LIMIT_BYTES;
	registerSnapshotContentTypeParser(input.app, bodyLimit);

	input.app.put<{ Params: { instanceId: string }; Body: ParsedSnapshotBody }>(
		"/internal/workers/:instanceId/session-snapshot",
		{
			bodyLimit,
			errorHandler(error, request, reply) {
				const status = error instanceof Error && "statusCode" in error ? error.statusCode : 500;
				const statusCode = status === 413 || status === 400 ? status : 500;
				const code = statusCode === 413 ? "snapshot_too_large" : "snapshot_ingestion";
				request.log.warn(
					{ code, statusCode, requestId: request.id, limit: bodyLimit },
					"Snapshot ingestion failed",
				);
				return reply.code(statusCode).send({ code, requestId: request.id });
			},
		},
		async (request, reply) => {
			const { instanceId } = request.params;
			const body = request.body;
			const turnRecordId = headerValue(
				request.headers[WORKER_SESSION_SNAPSHOT_TURN_RECORD_ID_HEADER],
			);
			let stage = "validation";
			function report(failureStage: string, error: unknown) {
				const code = `snapshot_${failureStage}`;
				request.log.error(
					{
						code,
						instanceId,
						turnRecordId,
						requestId: request.id,
						bytes: body?.bytes,
						exception: error instanceof Error ? error.constructor.name : "Unknown",
					},
					"Session snapshot operation failed",
				);
				return code;
			}
			try {
				const auth = authenticateActiveWorker({
					request,
					reply,
					instanceId,
					leases: input.leases,
					workerIdHeader: WORKER_SESSION_SNAPSHOT_WORKER_ID_HEADER,
					operation: "snapshot",
				});
				if (!auth) return reply;
				if (!body || typeof body.path !== "string") {
					reply.code(400).send({ error: "Session snapshot body must be text" });
					return reply;
				}
				if (
					!validateTurnRecord({
						request,
						reply,
						instanceId,
						processes: input.processes,
						turnStarts: input.turnStarts,
						leases: input.leases,
					})
				) {
					return reply;
				}
				const milestone = turnRecordId
					? input.events?.latestByTurnRecordEventType(
							instanceId,
							turnRecordId,
							"turn.completion_recorded",
						)
					: null;
				if (milestone && milestone.data.digest !== body.digest)
					return reply.code(409).send({ code: "snapshot_mismatch", requestId: request.id });
				let invocations: Awaited<ReturnType<typeof detectSkillInvocations>> | undefined;
				if (turnRecordId) {
					const turnRecord = input.turnRecords.getById(turnRecordId);
					if (!turnRecord || turnRecord.instanceId !== instanceId) {
						return reply.code(409).send({ error: "Snapshot turn record was not found" });
					}
					const lease = input.leases.getByInstance(instanceId);
					if (!lease) {
						return reply.code(409).send({ error: "Snapshot has no active worker lease" });
					}
					try {
						invocations = await detectSkillInvocations(body.path, {
							since: turnRecord.startedAt,
							managedAgentDir: { instanceId, leaseId: lease.id },
						});
					} catch (error) {
						report("skill_detection", error);
					}
				}
				// Both projection queues and file copies can outlive the lease.
				stage = "replacement";
				await input.sessionSnapshots.writeSnapshotFile(instanceId, body.path, () => {
					stage = "validation";
					if (
						!authenticateActiveWorker({
							request,
							reply,
							instanceId,
							leases: input.leases,
							workerIdHeader: WORKER_SESSION_SNAPSHOT_WORKER_ID_HEADER,
							operation: "snapshot",
						}) ||
						!validateTurnRecord({
							request,
							reply,
							instanceId,
							processes: input.processes,
							turnStarts: input.turnStarts,
							leases: input.leases,
						})
					)
						throw new Error("Snapshot ownership changed");
					stage = "replacement";
				});
				if (
					milestone &&
					turnRecordId &&
					input.events &&
					input.events.latestByTurnRecordEventType(
						instanceId,
						turnRecordId,
						"turn.snapshot_committed",
					)?.data.digest !== body.digest
				) {
					input.events.create({
						instanceId,
						eventType: "turn.snapshot_committed",
						data: { turnRecordId, digest: body.digest, bytes: body.bytes },
					});
				}
				if (turnRecordId && invocations) {
					try {
						input.skills.recordInvocations({ instanceId, turnRecordId, invocations });
					} catch (error) {
						report("invocation_recording", error);
					}
				}
				reply.code(204).send();
			} catch (error) {
				if (reply.sent) return reply;
				const code = report(stage, error);
				return reply.code(500).send({ code, requestId: request.id });
			} finally {
				if (body?.path) {
					try {
						await rm(path.dirname(body.path), { recursive: true, force: true });
					} catch (error) {
						report("cleanup", error);
					}
				}
			}
			return reply;
		},
	);
}
