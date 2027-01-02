import type {
	StartupObservation,
	WorkerBootstrapReceipt,
	WorkerLease,
	WorkerState,
} from "@leitwerk-dev/domain";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import type { SQLiteUpdateSetSource } from "drizzle-orm/sqlite-core";
import type { LeitwerkDb } from "./database.js";
import { type HistoryWindow, historyWindow } from "./history-window.js";
import { generateId, now } from "./repo-helpers.js";
import * as s from "./schema.js";

/** @internal */
export interface CreateWorkerLeaseInput {
	instanceId: string;
	workerId: string;
	state: WorkerState;
	serverEpoch?: string | null;
	connectTokenHash?: string | null;
	snapshotTokenHash?: string | null;
	modelPolicyFingerprint?: string | null;
	bootstrapReceipt?: WorkerBootstrapReceipt | null;
	turnStartRecordId?: string | null;
}

/** @internal */
export interface UpdateWorkerLeaseInput {
	state?: WorkerState;
	serverEpoch?: string | null;
	connectTokenHash?: string | null;
	snapshotTokenHash?: string | null;
	modelPolicyFingerprint?: string | null;
	lastHeartbeatAt?: string | null;
	connectedAt?: string | null;
	workspacePreparationStartedAt?: string | null;
	readyAt?: string | null;
	exitedAt?: string | null;
}

function rowToWorkerLease(row: typeof s.workerLeases.$inferSelect): WorkerLease {
	return {
		id: row.id,
		instanceId: row.instanceId,
		workerId: row.workerId,
		turnStartRecordId: row.turnStartRecordId ?? null,
		state: row.state as WorkerState,
		serverEpoch: row.serverEpoch ?? null,
		connectTokenHash: row.connectTokenHash ?? null,
		snapshotTokenHash: row.snapshotTokenHash ?? null,
		modelPolicyFingerprint: row.modelPolicyFingerprint ?? null,
		bootstrapReceipt: row.bootstrapReceiptJson ?? null,
		lastHeartbeatAt: row.lastHeartbeatAt,
		startedAt: row.startedAt,
		connectedAt: row.connectedAt ?? null,
		workspacePreparationStartedAt: row.workspacePreparationStartedAt ?? null,
		readyAt: row.readyAt ?? null,
		exitedAt: row.exitedAt,
	};
}

/** @internal */
export function createWorkerLeaseRepo(db: LeitwerkDb) {
	return {
		/** @internal */
		create(input: CreateWorkerLeaseInput): WorkerLease {
			const values = {
				id: generateId("wls"),
				instanceId: input.instanceId,
				workerId: input.workerId,
				state: input.state,
				serverEpoch: input.serverEpoch ?? null,
				connectTokenHash: input.connectTokenHash ?? null,
				snapshotTokenHash: input.snapshotTokenHash ?? null,
				modelPolicyFingerprint: input.modelPolicyFingerprint ?? null,
				bootstrapReceiptJson: null,
				turnStartRecordId: input.turnStartRecordId ?? null,
				lastHeartbeatAt: null as string | null,
				startedAt: now(),
				connectedAt: null as string | null,
				workspacePreparationStartedAt: null as string | null,
				readyAt: null as string | null,
				exitedAt: null as string | null,
			};
			db.insert(s.workerLeases).values(values).run();
			return rowToWorkerLease(values);
		},

		/** @internal */
		getByInstance(instanceId: string): WorkerLease | null {
			const row = db
				.select()
				.from(s.workerLeases)
				.where(and(eq(s.workerLeases.instanceId, instanceId), isNull(s.workerLeases.exitedAt)))
				.get();
			return row ? rowToWorkerLease(row) : null;
		},

		/** @internal */
		getById(id: string): WorkerLease | null {
			const row = db.select().from(s.workerLeases).where(eq(s.workerLeases.id, id)).get();
			return row ? rowToWorkerLease(row) : null;
		},

		/** @internal */
		listByIds(instanceId: string, ids: string[]): WorkerLease[] {
			const leases = s.workerLeases;
			return db
				.select()
				.from(leases)
				.where(and(eq(leases.instanceId, instanceId), inArray(leases.id, ids)))
				.all()
				.map(rowToWorkerLease);
		},

		/** @internal */
		listByInstance(instanceId: string, window?: HistoryWindow): WorkerLease[] {
			return db
				.select()
				.from(s.workerLeases)
				.where(
					and(
						eq(s.workerLeases.instanceId, instanceId),
						historyWindow(s.workerLeases.startedAt, window),
					),
				)
				.orderBy(asc(s.workerLeases.startedAt), asc(s.workerLeases.id))
				.all()
				.map(rowToWorkerLease);
		},

		/** @internal */
		listActive(): WorkerLease[] {
			return db
				.select()
				.from(s.workerLeases)
				.where(isNull(s.workerLeases.exitedAt))
				.all()
				.map(rowToWorkerLease);
		},

		/** @internal */
		update(id: string, input: UpdateWorkerLeaseInput): WorkerLease | null {
			const setValues: SQLiteUpdateSetSource<typeof s.workerLeases> = {
				state: input.state,
				serverEpoch: input.serverEpoch,
				connectTokenHash: input.connectTokenHash,
				snapshotTokenHash: input.snapshotTokenHash,
				modelPolicyFingerprint: input.modelPolicyFingerprint,
				lastHeartbeatAt: input.lastHeartbeatAt,
				connectedAt: input.connectedAt,
				workspacePreparationStartedAt: input.workspacePreparationStartedAt,
				readyAt: input.readyAt,
				exitedAt: input.exitedAt,
			};

			const row = db
				.update(s.workerLeases)
				.set(setValues)
				.where(eq(s.workerLeases.id, id))
				.returning()
				.get();
			return row ? rowToWorkerLease(row) : null;
		},

		/** @internal */
		observeTimestamp(
			id: string,
			field: "connectedAt" | "workspacePreparationStartedAt" | "readyAt",
		): WorkerLease | null {
			const column = s.workerLeases[field];
			const row = db
				.update(s.workerLeases)
				.set({ [field]: now() })
				.where(and(eq(s.workerLeases.id, id), isNull(column)))
				.returning()
				.get();
			return row ? rowToWorkerLease(row) : this.getById(id);
		},

		/** @internal */
		updateHeartbeat(workerId: string): boolean {
			const result = db
				.update(s.workerLeases)
				.set({ lastHeartbeatAt: now() })
				.where(eq(s.workerLeases.workerId, workerId))
				.run();
			return result.changes > 0;
		},

		/** Stores the first receipt only. Exact replay is accepted; changed receipts are rejected. @internal */
		compareAndSetBootstrapReceipt(
			id: string,
			receipt: WorkerBootstrapReceipt,
		): "stored" | "replay" | "changed" | "missing" {
			const existing = db.select().from(s.workerLeases).where(eq(s.workerLeases.id, id)).get();
			if (!existing) return "missing";
			if (existing.bootstrapReceiptJson !== null)
				return JSON.stringify(existing.bootstrapReceiptJson) === JSON.stringify(receipt)
					? "replay"
					: "changed";
			const result = db
				.update(s.workerLeases)
				.set({ bootstrapReceiptJson: receipt })
				.where(and(eq(s.workerLeases.id, id), isNull(s.workerLeases.bootstrapReceiptJson)))
				.run();
			return result.changes === 1 ? "stored" : "changed";
		},
	};
}

/** @internal */
export function createStartupObservationRepo(db: LeitwerkDb) {
	function listByLeases(workerLeaseIds: readonly string[]): StartupObservation[] {
		if (workerLeaseIds.length === 0) return [];
		return db
			.select({ observationJson: s.startupObservations.observationJson })
			.from(s.startupObservations)
			.where(inArray(s.startupObservations.workerLeaseId, workerLeaseIds))
			.all()
			.map((row) => row.observationJson);
	}
	return {
		/** @internal */
		record(observation: StartupObservation): boolean {
			if (
				!Number.isFinite(Date.parse(observation.observedAt)) ||
				(observation.sourceAt !== null && !Number.isFinite(Date.parse(observation.sourceAt)))
			)
				return false;
			const lease = db
				.select()
				.from(s.workerLeases)
				.where(eq(s.workerLeases.id, observation.workerLeaseId))
				.get();
			if (!lease) return false;
			return (
				db
					.insert(s.startupObservations)
					.values({
						workerLeaseId: observation.workerLeaseId,
						milestone: observation.milestone,
						observationJson: observation,
					})
					.onConflictDoNothing()
					.run().changes > 0
			);
		},
		/** @internal */
		listByLease(workerLeaseId: string): StartupObservation[] {
			return listByLeases([workerLeaseId]);
		},
		/** @internal */
		listByLeases,
	};
}
