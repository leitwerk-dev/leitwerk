import { describe, expect, it } from "vitest";
import { createOwnedInMemoryDatabase as createInMemoryDatabase } from "../test-helpers/owned-test-deps.js";
import { createAllRepos } from "./repositories.js";

describe("launch run repository", () => {
	it("reserves each supplied key and permits unkeyed launches", () => {
		const { launchRuns } = createAllRepos(createInMemoryDatabase());
		const input = { launcherId: "demo", origin: "ui", steps: [] } as const;
		const keyed = { ...input, idempotencyKey: "launch" };
		const first = launchRuns.create(keyed);
		expect(() => launchRuns.create(keyed)).toThrow();
		expect(launchRuns.getByIdempotencyKey("launch")?.id).toBe(first.id);
		launchRuns.create(input);
		launchRuns.create(input);
		launchRuns.create({ ...input, idempotencyKey: "LAUNCH" });
	});

	it("rolls back watcher archival if the replacement cannot be inserted", () => {
		const db = createInMemoryDatabase();
		const { launchRuns } = createAllRepos(db);
		const input = {
			launcherId: "demo",
			origin: "watcher",
			idempotencyKey: "event",
			steps: [],
		} as const;
		const first = launchRuns.create(input);
		const failed = launchRuns.update(first.id, (run) => ({ ...run, status: "failed" }));
		if (!failed) throw new Error("Missing failed attempt");
		const archive = `event:attempt:${failed.id}`;
		const other = launchRuns.create({ ...input, origin: "ui", idempotencyKey: archive });
		db.$client.exec(`CREATE TEMP TRIGGER fail_launch BEFORE INSERT ON launch_runs
			BEGIN SELECT RAISE(ABORT, 'insert failed'); END`);
		expect(() => launchRuns.replaceFailedAttempt(failed, input)).toThrow();
		expect(launchRuns.getByIdempotencyKey("event")).toEqual(failed);
		db.$client.exec("DROP TRIGGER fail_launch");
		const replacement = launchRuns.replaceFailedAttempt(failed, input);
		expect(launchRuns.getByIdempotencyKey("event")).toEqual(replacement);
		expect(launchRuns.getByIdempotencyKey(archive)).toEqual(other);
		expect(launchRuns.getById(first.id)).toEqual(failed);
		expect(() => launchRuns.replaceFailedAttempt(failed, input)).toThrow();
		expect(launchRuns.getByIdempotencyKey("event")).toEqual(replacement);
	});

	it("persists checklist progress with compare-and-set revisions", () => {
		const repos = createAllRepos(createInMemoryDatabase());
		const created = repos.launchRuns.create({
			launcherId: "demo.launcher",
			origin: "ui",
			steps: [{ id: "validate", label: "Validate", status: "pending" }],
		});
		expect(created.id).toMatch(/^lnr_/);
		const firstStep = created.steps[0];
		if (!firstStep) throw new Error("Expected launch step");
		const updated = repos.launchRuns.compareAndSet(
			{
				...created,
				steps: [{ ...firstStep, status: "completed" }],
			},
			created.revision,
		);
		expect(updated).toMatchObject({ revision: 1, steps: [{ status: "completed" }] });
		expect(repos.launchRuns.compareAndSet(created, created.revision)).toBeNull();
	});

	it("keeps replay payloads outside the launch read model", () => {
		const repos = createAllRepos(createInMemoryDatabase());
		const run = repos.launchRuns.create({ launcherId: "demo", origin: "ui", steps: [] });
		repos.launchRuns.saveReplay(run.id, { launcherInput: { repository: "team/service" } });

		expect(repos.launchRuns.getById(run.id)).not.toHaveProperty("launcherInput");
		expect(repos.launchRuns.getReplay(run.id)).toEqual({
			launcherInput: { repository: "team/service" },
		});
		repos.launchRuns.deleteReplay(run.id);
		expect(repos.launchRuns.getReplay(run.id)).toBeNull();
	});

	it("lists historical attempts for a process", () => {
		const repos = createAllRepos(createInMemoryDatabase());
		const process = repos.processes.create({
			processId: "demo",
			selectedTurnId: null,
			lifecycleStatus: "discovered",
		});
		const run = repos.launchRuns.create({ launcherId: null, origin: "startup_retry", steps: [] });
		repos.launchRuns.update(run.id, (current) => ({ ...current, instanceId: process.id }));
		expect(repos.launchRuns.listByInstance(process.id)).toHaveLength(1);
	});
});
