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
	schedule?: Parameters<typeof createProcessTitleGenerator>[0]["runtime"]["schedule"];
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
		...(options.schedule ? { schedule: options.schedule } : {}),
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
			expect(harness.generator.getProcessTitleStatus?.(process.id)).toBe("completed");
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
		let pendingRetry: (() => void) | null = null;
		const harness = createGeneratorHarness({
			outcomes: [
				{ kind: "throw", error: new Error("temporary timeout") },
				{ kind: "return", title: "Generated retry title" },
			],
			retryBaseDelayMs: 40,
			schedule(work) {
				pendingRetry = work;
				return {
					cancel() {
						if (pendingRetry === work) pendingRetry = null;
					},
				};
			},
		});
		const process = harness.deps.processes.create(createLaunchPlan().processInput);

		try {
			harness.generator.queueProcessTitleGeneration?.({
				processId: process.id,
				launchPlan: createLaunchPlan(),
			});

			await waitFor(
				() => pendingRetry !== null,
				(ready) => ready,
			);
			expect(harness.generator.getProcessTitleStatus?.(process.id)).toBe("pending");
			harness.deps.processes.update(process.id, { title: "Manual title" });
			pendingRetry?.();

			await waitFor(
				() => harness.generator.getProcessTitleStatus?.(process.id),
				(status) => status === null,
			);

			expect(harness.deps.processes.getById(process.id)?.title).toBe("Manual title");
			expect(harness.getCallCount()).toBe(1);
		} finally {
			await harness.generator.close?.();
		}
	});

	it("cancels pending retry timers cleanly when closed", async () => {
		let cancelled = false;
		const scheduled = Promise.withResolvers<void>();
		let retryFired = false;
		const harness = createGeneratorHarness({
			outcomes: [{ kind: "throw", error: new Error("temporary timeout") }],
			retryBaseDelayMs: 50,
			schedule(work) {
				scheduled.resolve();
				const handle = setTimeout(() => {
					retryFired = true;
					work();
				}, 100);
				return {
					cancel() {
						cancelled = true;
						clearTimeout(handle);
					},
				};
			},
		});
		const process = harness.deps.processes.create(createLaunchPlan().processInput);

		harness.generator.queueProcessTitleGeneration?.({
			processId: process.id,
			launchPlan: createLaunchPlan(),
		});
		await scheduled.promise;
		await harness.generator.close?.();
		await new Promise((resolve) => setTimeout(resolve, 120));

		expect(cancelled).toBe(true);
		expect(retryFired).toBe(false);
		expect(harness.getCallCount()).toBe(1);
	});

	it("supersedes an older pending retry when re-queued for the same process target", async () => {
		const scheduled = Promise.withResolvers<void>();
		let timerCount = 0;
		const seenPrompts: string[] = [];
		const deps = createTrackedDeps();
		const config = getDefaultConfig();
		config.pi.model_profiles = [
			{ id: "claude_fast", provider: "anthropic", model_id: "claude-test" },
		];
		config.pi.process_title_generation.model_profile = "claude_fast";
		config.pi.process_title_generation.retry = {
			max_attempts: 3,
			base_delay: "20ms",
			max_delay: "20ms",
		};
		const generator = createProcessTitleGenerator({
			config,
			repos: deps,
			broadcaster: deps.broadcaster,
			runtime: {
				async generateTitle(input) {
					seenPrompts.push(input.prompt);
					if (seenPrompts.length === 1) throw new Error("transient error");
					return "Latest queued title";
				},
				schedule(work, delayMs) {
					timerCount += 1;
					scheduled.resolve();
					const handle = setTimeout(work, delayMs);
					return { cancel: () => clearTimeout(handle) };
				},
			},
		});
		generators.push(generator);

		const process = deps.processes.create(createLaunchPlan().processInput);
		generator.queueProcessTitleGeneration?.({
			processId: process.id,
			launchPlan: createLaunchPlan({
				processInput: { ...createLaunchPlan().processInput, externalId: "OLD-1" },
			}),
		});
		await scheduled.promise;

		generator.queueProcessTitleGeneration?.({
			processId: process.id,
			launchPlan: createLaunchPlan({
				processInput: { ...createLaunchPlan().processInput, externalId: "NEW-2" },
			}),
		});

		await waitFor(
			() => deps.processes.getById(process.id)?.title,
			(title) => title === "Latest queued title",
		);
		expect(timerCount).toBe(1);
		expect(seenPrompts).toHaveLength(2);
		expect(seenPrompts[1]).toContain("NEW-2");
	});

	it("evicts oldest queued jobs when exceeding the bounded queue limit", async () => {
		const gate = Promise.withResolvers<void>();
		const deps = createTrackedDeps();
		const config = getDefaultConfig();
		config.pi.model_profiles = [
			{ id: "claude_fast", provider: "anthropic", model_id: "claude-test" },
		];
		config.pi.process_title_generation.model_profile = "claude_fast";
		const generatedForPrompt: string[] = [];
		const refreshed: string[] = [];
		const generator = createProcessTitleGenerator({
			config,
			repos: deps,
			broadcaster: deps.broadcaster,
			refreshLaunchStep: (id) => refreshed.push(id),
			runtime: {
				async generateTitle(input) {
					await gate.promise;
					generatedForPrompt.push(input.prompt);
					return "Bounded title";
				},
			},
		});
		generators.push(generator);

		const processes = Array.from({ length: 130 }, (_, index) =>
			deps.processes.create({ ...createLaunchPlan().processInput, externalId: `EX-${index}` }),
		);
		for (const [index, process] of processes.entries()) {
			generator.queueProcessTitleGeneration?.({
				processId: process.id,
				launchPlan: createLaunchPlan({
					processInput: { ...createLaunchPlan().processInput, externalId: `EX-${index}` },
				}),
			});
		}

		expect(refreshed).toEqual([processes[0].id, processes[1].id]);
		expect(generator.getProcessTitleStatus?.(processes[0].id)).toBeNull();
		expect(generator.getProcessTitleStatus?.(processes[1].id)).toBeNull();
		expect(generator.getProcessTitleStatus?.(processes[2].id)).toBe("pending");
		expect(generator.getProcessTitleStatus?.(processes[129].id)).toBe("pending");

		gate.resolve();
		await waitFor(
			() => deps.processes.getById(processes[129].id)?.title,
			(title) => title === "Bounded title",
			15_000,
		);
		expect(deps.processes.getById(processes[0].id)?.title).toBeNull();
		expect(generatedForPrompt).toHaveLength(128);
	});
});
