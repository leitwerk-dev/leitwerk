import { waitForValue as waitFor } from "@leitwerk-dev/test-support/integration";
import { afterEach, describe, expect, it } from "vitest";
import { getDefaultConfig } from "./config/config-loader.js";
import { closeDatabase, type LeitwerkDb } from "./db/database.js";
import { createProcessTitleGenerator } from "./process-title-generator.js";
import { createProcessTitleLaunchPlan as createLaunchPlan } from "./test-helpers/process-title-fixtures.js";
import { createTestDeps, type TestDeps } from "./test-helpers/unit-deps.js";

type RuntimeOutcome = { kind: "throw"; error: Error } | { kind: "return"; title: string };

const databases = new Set<LeitwerkDb>();
const generators: ReturnType<typeof createProcessTitleGenerator>[] = [];

function createTrackedDeps() {
	const deps = createTestDeps();
	databases.add(deps.db);
	return deps;
}

function attachFrameRecorder(deps: TestDeps) {
	const frames: Array<{ type: string; instanceId?: string; payload: unknown }> = [];
	deps.broadcaster.addClient({
		readyState: 1,
		send(data: string) {
			frames.push(JSON.parse(data) as { type: string; instanceId?: string; payload: unknown });
		},
		on() {},
	});
	return frames;
}

function createGeneratorHarness(options: {
	deps?: TestDeps;
	outcomes: RuntimeOutcome[];
	retryBaseDelayMs?: number;
	pollIntervalMs?: number;
	now?: () => Date;
}) {
	const deps = options.deps ?? createTrackedDeps();
	const config = getDefaultConfig();
	config.pi.model_profiles = [
		{ id: "claude_fast", provider: "anthropic", model_id: "claude-test" },
	];
	config.pi.process_title_generation.model_profile = "claude_fast";
	config.pi.process_title_generation.retry = {
		max_attempts: 6,
		base_delay: `${options.retryBaseDelayMs ?? 10}ms`,
		max_delay: `${options.retryBaseDelayMs ?? 10}ms`,
	};
	let callCount = 0;

	const runtime = {
		async generateTitle() {
			const outcome = options.outcomes[Math.min(callCount, options.outcomes.length - 1)];
			callCount += 1;
			if (!outcome || outcome.kind === "throw") {
				throw outcome?.error ?? new Error("unexpected title-generation test call");
			}
			return outcome.title;
		},
		pollIntervalMs: options.pollIntervalMs ?? 5,
		...(options.now ? { now: options.now } : {}),
	} satisfies Parameters<typeof createProcessTitleGenerator>[0]["runtime"];

	const generator = createProcessTitleGenerator({
		config,
		repos: deps,
		broadcaster: deps.broadcaster,
		runtime,
	});

	generators.push(generator);

	return {
		deps,
		generator,
		getCallCount() {
			return callCount;
		},
	};
}

afterEach(async () => {
	const results = await Promise.allSettled(
		generators.splice(0).map((generator) => generator.close?.()),
	);
	try {
		for (const db of databases) closeDatabase(db);
	} finally {
		databases.clear();
	}
	for (const result of results) {
		if (result.status === "rejected") throw result.reason;
	}
});

describe("process title generator retries", () => {
	it("retries a failed process title request and broadcasts the eventual title update", async () => {
		const harness = createGeneratorHarness({
			outcomes: [
				{ kind: "throw", error: new Error("temporary timeout") },
				{ kind: "return", title: "Recovered title" },
			],
		});
		const frames = attachFrameRecorder(harness.deps);
		const process = harness.deps.processes.create(createLaunchPlan().processInput);

		try {
			harness.generator.queueProcessTitleGeneration?.({
				processId: process.id,
				launchPlan: createLaunchPlan(),
			});

			await waitFor(
				() => harness.deps.processes.getById(process.id)?.title,
				(value) => value === "Recovered title",
			);

			expect(harness.getCallCount()).toBe(2);
			expect(
				harness.deps.titleJobs.listAll().filter((job) => job.processInstanceId === process.id),
			).toEqual([expect.objectContaining({ status: "completed", attemptCount: 2 })]);
			expect(
				frames.some((frame) => {
					if (frame.type !== "process.updated" || frame.instanceId !== process.id) {
						return false;
					}
					const payload = frame.payload as { process?: { title?: string | null } };
					return payload.process?.title === "Recovered title";
				}),
			).toBe(true);
		} finally {
			await harness.generator.close?.();
		}
	});

	it("does not overwrite a manual title added before the retry runs", async () => {
		let nowMs = Date.parse("2026-08-23T00:00:00.000Z");
		const harness = createGeneratorHarness({
			now: () => new Date(nowMs),
			outcomes: [
				{ kind: "throw", error: new Error("temporary timeout") },
				{ kind: "return", title: "Generated retry title" },
			],
			retryBaseDelayMs: 40,
		});
		const process = harness.deps.processes.create(createLaunchPlan().processInput);

		try {
			harness.generator.queueProcessTitleGeneration?.({
				processId: process.id,
				launchPlan: createLaunchPlan(),
			});

			await waitFor(
				() =>
					harness.deps.titleJobs.listAll().filter((job) => job.processInstanceId === process.id)[0],
				(job) => job?.status === "pending" && job.attemptCount === 1,
			);
			harness.deps.processes.update(process.id, { title: "Manual title" });
			nowMs += 100;

			await waitFor(
				() =>
					harness.deps.titleJobs.listAll().filter((job) => job.processInstanceId === process.id)[0],
				(job) => job?.status === "superseded",
			);

			expect(harness.deps.processes.getById(process.id)?.title).toBe("Manual title");
			expect(harness.getCallCount()).toBe(1);
		} finally {
			await harness.generator.close?.();
		}
	});

	it("retries persisted pending title jobs after the service restarts", async () => {
		const deps = createTrackedDeps();
		const process = deps.processes.create(createLaunchPlan().processInput);
		let nowMs = Date.parse("2026-08-23T00:00:00.000Z");
		const now = () => new Date(nowMs);
		const firstHarness = createGeneratorHarness({
			deps,
			outcomes: [{ kind: "throw", error: new Error("temporary timeout") }],
			retryBaseDelayMs: 25,
			now,
		});

		firstHarness.generator.queueProcessTitleGeneration?.({
			processId: process.id,
			launchPlan: createLaunchPlan(),
		});
		await waitFor(
			() => deps.titleJobs.listAll().filter((job) => job.processInstanceId === process.id)[0],
			(job) => job?.status === "pending" && job.attemptCount === 1,
		);
		await firstHarness.generator.close?.();
		expect(firstHarness.getCallCount()).toBe(1);
		nowMs += 25;

		const secondHarness = createGeneratorHarness({
			deps,
			outcomes: [{ kind: "return", title: "Recovered after restart" }],
			retryBaseDelayMs: 25,
			now,
		});

		try {
			await secondHarness.generator.start?.();
			await waitFor(
				() => deps.processes.getById(process.id)?.title,
				(value) => value === "Recovered after restart",
				15_000,
			);

			expect(secondHarness.getCallCount()).toBe(1);
			expect(
				deps.titleJobs.listAll().filter((job) => job.processInstanceId === process.id),
			).toEqual([expect.objectContaining({ status: "completed", attemptCount: 2 })]);
		} finally {
			await secondHarness.generator.close?.();
		}
	});
});
