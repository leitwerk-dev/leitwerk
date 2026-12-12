import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RegisteredProcessWatcherLike } from "@leitwerk-dev/process-sdk";
import { expect, it, onTestFinished, vi } from "vitest";
import { closeDatabase, createDatabase, createInMemoryDatabase } from "./db/database.js";
import { createAllRepos } from "./db/repositories.js";
import { createWatcherCheckRepo } from "./db/watcher-check-repo.js";
import { createWatcherCheckService } from "./watcher-check-service.js";

const watcher: RegisteredProcessWatcherLike = {
	processId: "process",
	processDisplayName: "Process",
	watcherId: "issues",
	watcherLabel: "Issue discovery",
	watcherDescription: "",
	sourceId: "test",
	sourceLabel: "Source",
	enabled: true,
	configPath: "",
	config: {},
	presentation: { targetSummary: "Open issues", pollInterval: "7s", schedulerTickMs: 5_000 },
	launchModelConfig: {},
	async resolveLaunch() {
		return null;
	},
	async resolveLaunchAttempt() {
		return null;
	},
};
const zeroMatches = { matched: 0, started: 0, error: null };
const failed = { matched: null, started: null, error: "Check source access." };

it("derives all watcher statuses from real attempts and the effective scheduler cadence", () => {
	const db = createInMemoryDatabase();
	onTestFinished(() => closeDatabase(db));
	let now = 0;
	const service = createWatcherCheckService(
		createWatcherCheckRepo(db),
		() => now,
		() => now,
	);
	const view = () => service.view(watcher);
	now = 50_000;
	service.pollingStarted();
	expect(view()).toMatchObject({ status: "pending", lastCheckAt: null, recentChecks: [] });
	now = 70_000;
	expect(view().status).toBe("pending");
	now++;
	expect(view().status).toBe("overdue");
	expect(service.view({ ...watcher, presentation: { targetSummary: "No telemetry" } }).status).toBe(
		"pending",
	);

	const first = service.reporter.begin(watcher);
	if (!first) throw new Error("Expected first check");
	expect(view()).toMatchObject({
		status: "checking",
		lastCheckAt: new Date(70_001).toISOString(),
		recentChecks: [],
	});
	expect(service.reporter.begin(watcher)).toBeNull();
	expect(service.view({ ...watcher, enabled: false }).status).toBe("disabled");
	now += 320;
	first.finish(zeroMatches);
	expect(view()).toMatchObject({
		status: "healthy",
		recentChecks: [{ matched: 0, started: 0, durationMs: 320 }],
	});
	now = 90_001;
	expect(view().status).toBe("healthy");
	now++;
	expect(view().status).toBe("overdue");
	service.reporter.begin(watcher)?.finish(failed);
	now += 100_000;
	expect(view().status).toBe("failing");
	expect(service.view({ ...watcher, enabled: false }).status).toBe("disabled");
	const retry = service.reporter.begin(watcher);
	expect(view().status).toBe("checking");
	retry?.finish(zeroMatches);
	expect(view().status).toBe("healthy");
});

it("retries saving a completed check before starting the next one after storage recovers", () => {
	const db = createInMemoryDatabase();
	onTestFinished(() => closeDatabase(db));
	const repo = createWatcherCheckRepo(db);
	const unavailable = () => {
		throw new Error("Temporary storage failure");
	};
	vi.spyOn(repo, "finish").mockImplementationOnce(unavailable).mockImplementationOnce(unavailable);
	let now = 1000;
	const open = () =>
		createWatcherCheckService(
			repo,
			() => now,
			() => now,
		);
	const service = open();
	const first = service.reporter.begin(watcher);
	if (!first) throw new Error("Expected first check");
	now = 1320;
	expect(() => first.finish(zeroMatches)).toThrow("Temporary storage failure");
	const completed = {
		...zeroMatches,
		startedAt: new Date(1000).toISOString(),
		finishedAt: new Date(1320).toISOString(),
		durationMs: 320,
	};
	expect(service.view(watcher)).toMatchObject({ status: "healthy", recentChecks: [completed] });

	now = 2000;
	expect(() => service.reporter.begin(watcher)).toThrow("Temporary storage failure");
	now = 3000;
	const second = service.reporter.begin(watcher);
	if (!second) throw new Error("Expected discovery to resume after storage recovered");
	expect(service.view(watcher)).toMatchObject({ status: "checking", recentChecks: [completed] });
	expect(service.reporter.begin(watcher)).toBeNull();
	first.finish(failed);
	second.finish(failed);

	expect(open().view(watcher)).toMatchObject({
		status: "failing",
		lastSuccessfulCheckAt: completed.finishedAt,
		recentChecks: [failed, completed],
	});
});

it("backs up an existing SQLite database and retains bounded check history across restart", () => {
	const root = mkdtempSync(join(tmpdir(), "leitwerk-watcher-migration-"));
	const sqlitePath = join(root, "state.sqlite");
	let db = createDatabase({ sqlitePath });
	onTestFinished(() => {
		closeDatabase(db);
		rmSync(root, { force: true, recursive: true });
	});
	const process = createAllRepos(db).processes.create({ processId: "retained" });
	db.$client.exec("DROP TABLE watcher_checks");
	closeDatabase(db);
	db = createDatabase({ sqlitePath });
	expect(createAllRepos(db).processes.getById(process.id)?.processId).toBe("retained");
	expect(readdirSync(join(root, "backups")).some((name) => name.endsWith(".bak"))).toBe(true);

	let now = Date.parse(process.createdAt) + 1000;
	const open = () =>
		createWatcherCheckService(
			createWatcherCheckRepo(db),
			() => now,
			() => now,
		);
	const service = open();
	const first = service.reporter.begin(watcher);
	first?.started(process.createdAt);
	now += 150;
	first?.finish({ matched: 2, started: 1, error: null });
	const lastSuccess = new Date(now).toISOString();
	for (let index = 0; index < 3; index++) {
		now += 1000;
		service.reporter.begin(watcher)?.finish(failed);
	}
	expect(service.view(watcher).recentChecks.map((check) => check.error)).toEqual([
		failed.error,
		failed.error,
		failed.error,
	]);
	now += 1000;
	service.reporter.begin(watcher);
	const interruptedStart = new Date(now).toISOString();
	closeDatabase(db);

	now += 2000;
	db = createDatabase({ sqlitePath });
	const recovered = open().view(watcher);
	expect(recovered).toMatchObject({
		status: "failing",
		lastCheckAt: interruptedStart,
		lastSuccessfulCheckAt: lastSuccess,
		lastProcessStartedAt: process.createdAt,
	});
	expect(recovered.recentChecks).toHaveLength(3);
	expect(recovered.recentChecks[0]).toEqual({
		startedAt: interruptedStart,
		finishedAt: new Date(now).toISOString(),
		durationMs: null,
		matched: null,
		started: null,
		error: expect.stringContaining("interrupted"),
	});
	expect(open().view(watcher).recentChecks).toEqual(recovered.recentChecks);
});
