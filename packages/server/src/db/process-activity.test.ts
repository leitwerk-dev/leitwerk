import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createProcessEngine } from "../process-engine/engine.js";
import { createProcessOperationCoordinator } from "../process-operation-coordinator.js";
import { createDefaultTestProcessGraphRegistry } from "../test-helpers/process-fixtures.js";
import { createTestDeps } from "../test-helpers/unit-deps.js";
import { closeDatabase } from "./database.js";

function open(sqlitePath: string) {
	const deps = createTestDeps({ sqlitePath });
	const broadcast = vi.spyOn(deps.broadcaster, "broadcast");
	const engine = createProcessEngine({
		...deps,
		processOperations: createProcessOperationCoordinator(),
		processGraphs: createDefaultTestProcessGraphRegistry(),
		getSupervisor: () => undefined,
	});
	return { ...deps, engine, broadcast };
}

it("persists scheduling without activity or list movement across file-backed restarts", async () => {
	const root = mkdtempSync(join(tmpdir(), "process-activity-"));
	const sqlitePath = join(root, "state.sqlite");
	let deps = open(sqlitePath);
	try {
		const waiting = deps.processes.create({
			processId: "ticket_issue_process",
			lifecycleStatus: "waiting",
		});
		const other = deps.processes.create({ processId: "other" });
		const timestamp = "2000-01-01T00:00:00.000Z";
		const setTime = deps.db.$client.prepare(
			"UPDATE process_instances SET updated_at = ? WHERE id = ?",
		);
		setTime.run(timestamp, waiting.id);
		setTime.run("2001-01-01T00:00:00.000Z", other.id);

		for (let revision = 1; revision <= 5; revision++) {
			const metadata = { revision, nextCheckAt: revision * 30_000 };
			const expected = deps.processes.getById(waiting.id);
			if (!expected) throw new Error("Missing waiting process");
			const result = await deps.engine.applyProcessObservation(waiting.id, {
				expected,
				metadata,
				preserveUpdatedAt: true,
			});
			expect(result).toMatchObject({ ok: true, process: { updatedAt: timestamp, metadata } });
			expect(deps.broadcast).toHaveBeenLastCalledWith(
				expect.objectContaining({
					type: "process.updated",
					payload: { process: { metadata, updatedAt: timestamp }, changedFields: ["metadata"] },
				}),
			);
			expect(deps.processes.listAll().map((p) => p.id)).toEqual([other.id, waiting.id]);
		}
		closeDatabase(deps.db);
		deps = open(sqlitePath);
		expect(deps.processes.getById(waiting.id)).toMatchObject({
			updatedAt: timestamp,
			metadata: { revision: 5 },
		});
		const result = await deps.engine.updateSemanticEntryRefs(waiting.id, {
			currentPrimaryPathLeaf: { entryId: "new-evidence", turnRecordId: null },
		});
		expect(result.ok).toBe(true);
		expect(deps.processes.getById(waiting.id)?.updatedAt).not.toBe(timestamp);
		expect(deps.processes.listAll().map((p) => p.id)).toEqual([waiting.id, other.id]);
		expect(deps.broadcast).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "process.updated",
				payload: expect.objectContaining({ changedFields: ["stateJson", "updatedAt"] }),
			}),
		);
	} finally {
		closeDatabase(deps.db);
		rmSync(root, { recursive: true, force: true });
	}
});
