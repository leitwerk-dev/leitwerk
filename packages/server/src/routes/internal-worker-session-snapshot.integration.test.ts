import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
	createCanonicalPiResourceBundle,
	WORKER_SESSION_SNAPSHOT_CONTENT_TYPE,
	WORKER_SESSION_SNAPSHOT_REASON_HEADER,
	WORKER_SESSION_SNAPSHOT_TURN_RECORD_ID_HEADER,
	WORKER_SESSION_SNAPSHOT_WORKER_ID_HEADER,
} from "@leitwerk-dev/worker-protocol";
import Fastify from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { closeDatabase, createInMemoryDatabase } from "../db/database.js";
import { createAllRepos } from "../db/repositories.js";
import { createFileBackedProcessSessionSnapshotStore } from "../process-session-store.js";
import {
	createWorkerConnectToken,
	hashWorkerConnectToken,
} from "../supervisor/worker-websocket-ipc.js";
import { registerInternalWorkerSessionSnapshotRoutes } from "./internal-worker-session-snapshot.js";

const tempRoots: string[] = [];
const apps: ReturnType<typeof Fastify>[] = [];
const databases: ReturnType<typeof createInMemoryDatabase>[] = [];

async function createTempRoot(): Promise<string> {
	const root = await mkdtemp(path.join(tmpdir(), "leitwerk-snapshot-route-"));
	tempRoots.push(root);
	return root;
}

async function createHarness(maxSnapshotBytes = 64) {
	const app = Fastify({ logger: false });
	apps.push(app);
	const db = createInMemoryDatabase();
	databases.push(db);
	const repos = createAllRepos(db);
	const process = repos.processes.create({ processId: "test_process", lifecycleStatus: "active" });
	const token = createWorkerConnectToken();
	const connectToken = createWorkerConnectToken();
	repos.leases.create({
		instanceId: process.id,
		workerId: "wkr_1",
		state: "idle",
		serverEpoch: "epoch-1",
		snapshotTokenHash: hashWorkerConnectToken(token),
		connectTokenHash: hashWorkerConnectToken(connectToken),
	});
	const sessionSnapshots = createFileBackedProcessSessionSnapshotStore(await createTempRoot());
	registerInternalWorkerSessionSnapshotRoutes({
		app,
		leases: repos.leases,
		processes: repos.processes,
		turnStarts: repos.turnStarts,
		turnRecords: repos.turnRecords,
		skills: repos.skills,
		events: repos.events,
		sessionSnapshots,
		maxSnapshotBytes,
	});
	return { app, repos, process, sessionSnapshots, token, connectToken };
}

function seedAcceptedAutomaticTurn(
	repos: ReturnType<typeof createAllRepos>,
	processId: string,
	turnRecordId: string,
	status: "running" | "failed" = "running",
): void {
	const lease = repos.leases.getByInstance(processId);
	if (!lease) throw new Error("expected lease");
	const start = repos.turnStarts.create({
		id: `tsr_${turnRecordId}`,
		instanceId: processId,
		turnId: "test_turn",
		turnType: "automatic",
		proposedTurnRecordId: turnRecordId,
		startKind: "selected_turn",
		recoveryTurnRecordId: null,
		continuation: null,
		state: {
			kind: "accepted",
			start: { kind: "automatic" },
			turnRecordId,
			acceptedWorkerLeaseId: lease.id,
			acceptedAt: new Date().toISOString(),
		},
	});
	repos.turnRecords.create({
		id: turnRecordId,
		instanceId: processId,
		turnId: "test_turn",
		turnType: "automatic",
		turnStartRecordId: start.id,
		acceptedWorkerLeaseId: lease.id,
		status,
		pathType: "primary",
	});
	repos.processes.update(processId, {
		currentExecution: { kind: "worker_start", id: start.id },
	});
}

function snapshotHeaders(input: {
	token: string;
	workerId?: string;
	turnRecordId?: string;
	reason?: string;
}) {
	return {
		authorization: `Bearer ${input.token}`,
		[WORKER_SESSION_SNAPSHOT_WORKER_ID_HEADER]: input.workerId ?? "wkr_1",
		...(input.turnRecordId
			? { [WORKER_SESSION_SNAPSHOT_TURN_RECORD_ID_HEADER]: input.turnRecordId }
			: {}),
		...(input.reason ? { [WORKER_SESSION_SNAPSHOT_REASON_HEADER]: input.reason } : {}),
		"content-type": WORKER_SESSION_SNAPSHOT_CONTENT_TYPE,
	};
}

afterEach(async () => {
	await Promise.all(apps.splice(0).map((app) => app.close()));
	for (const db of databases.splice(0)) closeDatabase(db);
	for (const root of tempRoots.splice(0)) {
		await rm(root, { recursive: true, force: true });
	}
});

describe("internal worker session snapshot routes", () => {
	it("correlates replacement failures without disclosing storage errors", async () => {
		const { app, process, sessionSnapshots, token } = await createHarness();
		sessionSnapshots.writeSnapshotFile = async () => {
			throw new Error("private storage path");
		};
		const result = await app.inject({
			method: "PUT",
			url: `/internal/workers/${process.id}/session-snapshot`,
			headers: snapshotHeaders({ token }),
			payload: '{"type":"message"}\n',
		});
		expect(result.statusCode).toBe(500);
		expect(result.json()).toEqual({ code: "snapshot_replacement", requestId: expect.any(String) });
	});

	it.each([
		"\n",
		"\r\n",
	])("atomically overwrites snapshots with %j line endings", async (newline) => {
		const { app, process, sessionSnapshots, token } = await createHarness();
		const first = `${JSON.stringify({ type: "message", id: "entry-1" })}${newline}`;
		const second = `${JSON.stringify({ type: "message", id: "entry-🛠" })}${newline}`;

		const firstPut = await app.inject({
			method: "PUT",
			url: `/internal/workers/${process.id}/session-snapshot`,
			headers: snapshotHeaders({ token }),
			payload: first,
		});
		const secondPut = await app.inject({
			method: "PUT",
			url: `/internal/workers/${process.id}/session-snapshot`,
			headers: snapshotHeaders({ token }),
			payload: second,
		});

		expect(firstPut.statusCode).toBe(204);
		expect(secondPut.statusCode).toBe(204);
		expect(await sessionSnapshots.readRawSnapshot(process.id)).toBe(second);
	});

	it("accepts only snapshots produced by the JSONL parser", async () => {
		const { app, process, token, sessionSnapshots } = await createHarness(2048);
		const response = await app.inject({
			method: "PUT",
			url: `/internal/workers/${process.id}/session-snapshot`,
			headers: { ...snapshotHeaders({ token }), "content-type": "application/json" },
			payload: { path: path.join(await createTempRoot(), "ignored"), bytes: 0 },
		});
		expect(response.statusCode).toBe(400);
		expect(await sessionSnapshots.readRawSnapshot(process.id)).toBeNull();
	});

	it("rejects the WebSocket connect token for snapshot authentication", async () => {
		const { app, process, connectToken } = await createHarness();
		const content = `${JSON.stringify({ ok: true })}\n`;

		const response = await app.inject({
			method: "PUT",
			url: `/internal/workers/${process.id}/session-snapshot`,
			headers: snapshotHeaders({ token: connectToken }),
			payload: content,
		});

		expect(response.statusCode).toBe(403);
	});

	it("rejects stale workers, replaced-worker tokens, malformed JSONL, and oversized uploads", async () => {
		const { app, process, repos, sessionSnapshots, token } = await createHarness();
		const content = `${JSON.stringify({ n: 1 })}\n`;

		const staleWorker = await app.inject({
			method: "PUT",
			url: `/internal/workers/${process.id}/session-snapshot`,
			headers: snapshotHeaders({ token, workerId: "wkr_old" }),
			payload: content,
		});
		const malformed = await app.inject({
			method: "PUT",
			url: `/internal/workers/${process.id}/session-snapshot`,
			headers: snapshotHeaders({ token }),
			payload: "not-json\n",
		});
		const oversized = await app.inject({
			method: "PUT",
			url: `/internal/workers/${process.id}/session-snapshot`,
			headers: snapshotHeaders({ token }),
			payload: `${JSON.stringify({ value: "x".repeat(100) })}\n`,
		});
		const lease = repos.leases.getByInstance(process.id);
		if (!lease) throw new Error("expected lease");
		const replacementToken = createWorkerConnectToken();
		repos.leases.update(lease.id, { exitedAt: new Date().toISOString() });
		repos.leases.create({
			instanceId: process.id,
			workerId: "wkr_2",
			state: "idle",
			serverEpoch: "epoch-1",
			snapshotTokenHash: hashWorkerConnectToken(replacementToken),
		});
		const replacedToken = await app.inject({
			method: "PUT",
			url: `/internal/workers/${process.id}/session-snapshot`,
			headers: snapshotHeaders({ token, workerId: "wkr_2" }),
			payload: content,
		});

		expect(staleWorker.statusCode).toBe(409);
		expect(malformed.statusCode).toBe(400);
		expect(oversized.statusCode).toBe(413);
		expect(oversized.json().code).toBe("snapshot_too_large");
		expect(replacedToken.statusCode).toBe(403);
		expect(await sessionSnapshots.readRawSnapshot(process.id)).toBeNull();
	});

	it("fences a lease replaced after upload but before the file commit", async () => {
		const { app, process, repos, sessionSnapshots, token } = await createHarness();
		const lease = repos.leases.getByInstance(process.id);
		if (!lease) throw new Error("expected lease");
		const write = sessionSnapshots.writeSnapshotFile.bind(sessionSnapshots);
		sessionSnapshots.writeSnapshotFile = (instanceId, file, beforeCommit) =>
			write(instanceId, file, () => {
				repos.leases.update(lease.id, { exitedAt: new Date().toISOString() });
				repos.leases.create({
					instanceId,
					workerId: "wkr_new",
					state: "idle",
					serverEpoch: "epoch-1",
					snapshotTokenHash: hashWorkerConnectToken(createWorkerConnectToken()),
				});
				beforeCommit?.();
			});
		const response = await app.inject({
			method: "PUT",
			url: `/internal/workers/${process.id}/session-snapshot`,
			headers: snapshotHeaders({ token }),
			payload: '{"n":1}\n',
		});
		expect(response.statusCode).toBe(409);
		expect(await sessionSnapshots.readRawSnapshot(process.id)).toBeNull();
	});

	it("rejects a mismatched session and commits only one receipt on repeated upload", async () => {
		const { app, repos, process, sessionSnapshots, token } = await createHarness();
		const turnRecordId = "pending";
		seedAcceptedAutomaticTurn(repos, process.id, turnRecordId);
		const content = '{"n":1}\n';
		const digest = createHash("sha256").update(content).digest("hex");
		repos.events.create({
			instanceId: process.id,
			eventType: "turn.completion_recorded",
			data: { turnRecordId, digest },
		});
		const upload = (payload: string) =>
			app.inject({
				method: "PUT",
				url: `/internal/workers/${process.id}/session-snapshot`,
				headers: snapshotHeaders({ token, turnRecordId }),
				payload,
			});
		expect((await upload('{"n":2}\n')).statusCode).toBe(409);
		expect(await sessionSnapshots.readRawSnapshot(process.id)).toBeNull();
		expect((await upload(content)).statusCode).toBe(204);
		expect((await upload(content)).statusCode).toBe(204);
		expect(
			repos.events
				.listByTurnRecord(process.id, turnRecordId)
				.filter((e) => e.eventType === "turn.snapshot_committed"),
		).toHaveLength(1);
	});
	it("requires the supplied turn record id to match the process current turn", async () => {
		const { app, process, repos, sessionSnapshots, token } = await createHarness();
		const content = `${JSON.stringify({ n: 1 })}\n`;
		seedAcceptedAutomaticTurn(repos, process.id, "trn_current");

		const missingTurn = await app.inject({
			method: "PUT",
			url: `/internal/workers/${process.id}/session-snapshot`,
			headers: snapshotHeaders({ token }),
			payload: content,
		});
		const wrongTurn = await app.inject({
			method: "PUT",
			url: `/internal/workers/${process.id}/session-snapshot`,
			headers: snapshotHeaders({ token, turnRecordId: "trn_old" }),
			payload: content,
		});
		const matchingTurn = await app.inject({
			method: "PUT",
			url: `/internal/workers/${process.id}/session-snapshot`,
			headers: snapshotHeaders({ token, turnRecordId: "trn_current" }),
			payload: content,
		});

		expect(missingTurn.statusCode).toBe(409);
		expect(wrongTurn.statusCode).toBe(409);
		expect(matchingTurn.statusCode).toBe(204);
		expect(await sessionSnapshots.readRawSnapshot(process.id)).toBe(content);
	});

	it("records managed skill reads with their session timestamp", async () => {
		const { app, process, repos, token } = await createHarness(2_048);
		const bundle = createCanonicalPiResourceBundle([
			{ path: "skills/review/SKILL.md", content: Buffer.from("# Review") },
		]);
		repos.skills.reconcile([
			{
				skillId: "review",
				label: "Review",
				description: null,
				bundle,
				sourceRevision: null,
			},
		]);
		repos.processSkills.attach(process.id, repos.skills.resolveActive(["review"]));
		seedAcceptedAutomaticTurn(repos, process.id, "trn_current");
		const lease = repos.leases.getByInstance(process.id);
		if (!lease) throw new Error("expected lease");
		const invokedAt = new Date(Date.now() + 1_000).toISOString();
		const content = `${JSON.stringify({
			type: "message",
			timestamp: invokedAt,
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						name: "read",
						arguments: {
							path: `/managed/${process.id}/${lease.id}/skills/review/SKILL.md`,
						},
					},
				],
			},
		})}\n`;

		const response = await app.inject({
			method: "PUT",
			url: `/internal/workers/${process.id}/session-snapshot`,
			headers: snapshotHeaders({ token, turnRecordId: "trn_current" }),
			payload: content,
		});

		expect(response.statusCode).toBe(204);
		const detail = repos.skills.getInstalledDetail("review");
		expect(detail?.usage.invokedAllTime).toBe(1);
		expect(detail?.processes[0]?.lastInvokedAt).toBe(invokedAt);
	});

	it("keeps a committed snapshot when optional invocation recording fails", async () => {
		const { app, process, repos, sessionSnapshots, token } = await createHarness();
		seedAcceptedAutomaticTurn(repos, process.id, "trn_current");
		repos.skills.recordInvocations = () => {
			throw new Error("analytics unavailable");
		};
		const payload = '{"type":"message"}\n';
		const response = await app.inject({
			method: "PUT",
			url: `/internal/workers/${process.id}/session-snapshot`,
			headers: snapshotHeaders({ token, turnRecordId: "trn_current" }),
			payload,
		});
		expect(response.statusCode).toBe(204);
		expect(await sessionSnapshots.readRawSnapshot(process.id)).toBe(payload);
	});

	it("accepts an uncorrelated final snapshot while the active worker is draining", async () => {
		const { app, process, repos, sessionSnapshots, token } = await createHarness();
		const content = `${JSON.stringify({ n: 1 })}\n`;
		seedAcceptedAutomaticTurn(repos, process.id, "trn_failed", "failed");
		const lease = repos.leases.getByInstance(process.id);
		if (!lease) throw new Error("expected lease");
		repos.leases.update(lease.id, { state: "draining" });

		const response = await app.inject({
			method: "PUT",
			url: `/internal/workers/${process.id}/session-snapshot`,
			headers: snapshotHeaders({ token, reason: "before_cleanup_completed" }),
			payload: content,
		});

		expect(response.statusCode).toBe(204);
		expect(await sessionSnapshots.readRawSnapshot(process.id)).toBe(content);
	});
});
