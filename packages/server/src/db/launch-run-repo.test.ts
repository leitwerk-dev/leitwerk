import { describe, expect, it } from "vitest";
import { createOwnedInMemoryDatabase as createInMemoryDatabase } from "../test-helpers/owned-test-deps.js";
import { createAllRepos } from "./repositories.js";

describe("launch run repository", () => {
	it("reserves each supplied key until the previous attempt archives it", () => {
		const { launchRuns } = createAllRepos(createInMemoryDatabase());
		const input = { launcherId: "demo", origin: "ui", steps: [] } as const;
		const keyed = { ...input, idempotencyKey: "launch" };
		const first = launchRuns.create(keyed);
		expect(() => launchRuns.create(keyed)).toThrow();
		expect(launchRuns.getByIdempotencyKey("launch")?.id).toBe(first.id);
		launchRuns.create(input);
		launchRuns.create(input);
		launchRuns.create({ ...input, idempotencyKey: "LAUNCH" });
		launchRuns.archiveIdempotencyKey(first.id, "launch");
		const second = launchRuns.create(keyed);
		expect(launchRuns.getByIdempotencyKey("launch")?.id).toBe(second.id);
		expect(launchRuns.getById(first.id)).toEqual(first);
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
