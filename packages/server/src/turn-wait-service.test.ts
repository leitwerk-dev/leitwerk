import {
	automaticTurn,
	type ExtensionProcessDefinition,
	emptyParamsCodec,
	mappedLlmTurn,
	RetryableWaitError,
	requiredOutcomeMarkdown,
	type TurnWaitContext,
	type TurnWaitPredicate,
} from "@leitwerk-dev/process-sdk";
import { describe, expect, it, vi } from "vitest";
import { getDefaultConfig } from "./config/config-loader.js";
import { buildProcessActionRegistry } from "./process-action-registry.js";
import { createProcessEngine } from "./process-engine/engine.js";
import { pendingTurnWait } from "./process-engine/turn-wait-state.js";
import { createServerProcessModelPolicy } from "./process-model-policy/index.js";
import { createProcessOperationCoordinator } from "./process-operation-coordinator.js";
import { createFakeWorkerSupervisor } from "./test-helpers/fake-worker-supervisor.js";
import { createOwnedTestDeps } from "./test-helpers/owned-test-deps.js";
import {
	createFixtureAutomaticTurn,
	createFixtureLlmTurn,
	createFixtureProcess,
	createProcessGraphRegistry,
} from "./test-helpers/process-fixtures.js";
import { createTestTurnStart } from "./test-helpers/process-model-fixtures.js";
import { prepareSuccessfulLlmTurnStarts } from "./test-helpers/turn-start-preflight-fixtures.js";
import { createTurnWaitService } from "./turn-wait-service.js";

function setup(
	predicate: TurnWaitPredicate,
	kind: "automatic" | "llm" = "automatic",
	overrides: Partial<ExtensionProcessDefinition> = {},
) {
	const definition = {
		...createFixtureProcess({
			id: "wait_fixture",
			entry: "work",
			turns: {
				work: {
					...(kind === "automatic" ? createFixtureAutomaticTurn() : createFixtureLlmTurn("Work")),
					waitFor: predicate,
				},
			},
		}),
		...overrides,
	};
	const processGraphs = createProcessGraphRegistry([definition]);
	const registry = buildProcessActionRegistry({ processes: processGraphs });
	const config = getDefaultConfig();
	config.pi.default_model_profile = "fixture-profile";
	config.pi.model_profiles = [
		{ id: "fixture-profile", provider: "fixture-provider", model_id: "fixture-model" },
		{ id: "first", provider: "test", model_id: "one" },
	];
	const deps = createOwnedTestDeps({ config });
	const supervisor = createFakeWorkerSupervisor();
	const prepareTurnStarts = vi.fn(prepareSuccessfulLlmTurnStarts());
	const engine = createProcessEngine({
		...deps,
		processModelPolicy: createServerProcessModelPolicy({
			config,
			processGraphs,
			processActionRegistry: registry,
		}),
		processGraphs,
		processOperations: createProcessOperationCoordinator(),
		getSupervisor: () => supervisor,
		getProcessActionRegistry: () => registry,
		prepareTurnStarts,
		checkRetryReadiness: (process, projects): Promise<boolean> =>
			service().readyForRetry(process, projects),
	});
	const process = deps.processes.create({
		processId: definition.id,
		defaultModelProfileId: "fixture-profile",
		paramsJson: "{}",
		stateJson: "{}",
	});
	let time = 1_000;
	const service = () =>
		createTurnWaitService({
			...deps,
			processGraphs,
			registry,
			commands: engine,
			require() {
				throw new Error("No test adapters");
			},
			now: () => time,
			pollIntervalMs: 100,
			timeoutMs: 50,
		});
	const read = () => {
		const current = deps.processes.getById(process.id);
		if (!current) throw new Error("Process disappeared");
		return current;
	};
	const counts = () => [
		deps.turnStarts.listByInstance(process.id).length,
		deps.turnRecords.listByInstance(process.id).length,
		deps.leases.listByInstance(process.id).length,
		supervisor.spawnCalls.length,
	];
	return {
		deps,
		process,
		engine,
		supervisor,
		service,
		read,
		counts,
		prepareTurnStarts,
		advance(ms = 100) {
			time += ms;
		},
		start: () => engine.startProcess(process.id, "work"),
	};
}

describe("server-owned turn readiness", () => {
	it("keeps configuration diagnostics on the normal interval without inflating activity or attempts", async () => {
		let ready = false;
		const s = setup(
			(ctx) => ready || ctx.waiting("Map Service in Settings; startup resumes automatically."),
		);
		await s.start();
		const service = s.service();
		await service.poll();
		expect(pendingTurnWait(s.read())).toMatchObject({
			message: "Map Service in Settings; startup resumes automatically.",
			failures: 0,
			nextCheckAt: 1100,
		});
		const old = "2000-01-01T00:00:00.000Z";
		s.deps.db.$client
			.prepare("UPDATE process_instances SET updated_at = ? WHERE id = ?")
			.run(old, s.process.id);
		s.advance();
		await service.poll();
		expect(s.read().updatedAt).toBe(old);
		expect(s.counts()).toEqual([0, 0, 0, 0]);
		ready = true;
		s.advance();
		await service.poll();
		expect(s.counts()).toEqual([1, 0, 0, 1]);
	});

	it("commits all initial bindings before admitting a worker, including across a service restart", async () => {
		const s = setup(
			(ctx) =>
				ctx.projects.length > 0 ||
				ctx.bindInitialProjects({
					params: {},
					metadata: { source: { issueId: "1" } },
					projects: ["one", "two"].map((key) => ({
						key,
						repoLocator: `https://example.test/${key}.git`,
						baseBranch: "main",
						workBranch: "change",
						settingsRepository: { origin: "https://example.test", repositoryId: key },
					})),
				}),
		);
		await s.start();
		const service = s.service();
		await service.poll();
		expect(s.read()).toMatchObject({
			lifecycleStatus: "waiting",
			metadata: { source: { issueId: "1" } },
		});
		expect(
			s.deps.projects
				.listByInstance(s.process.id)
				.map((p) => [p.key, p.metadata?.settingsRepository]),
		).toEqual([
			["one", { origin: "https://example.test", repositoryId: "one" }],
			["two", { origin: "https://example.test", repositoryId: "two" }],
		]);
		expect(s.counts()).toEqual([0, 0, 0, 0]);
		await service.stop();
		await s.service().poll();
		expect(s.counts()).toEqual([1, 0, 0, 1]);
		expect(s.deps.projects.listByInstance(s.process.id)).toHaveLength(2);
	});

	it("discards late initial bindings after Stop", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const s = setup(async (ctx) => {
			entered.resolve();
			await release.promise;
			return ctx.bindInitialProjects({
				params: {},
				projects: [
					{ key: "repo", repoLocator: "https://example.test/repo.git", baseBranch: "main" },
				],
			});
		});
		await s.start();
		const check = s.service().poll();
		await entered.promise;
		await s.engine.abortProcess(s.process.id);
		release.resolve();
		await check;
		expect(s.read().lifecycleStatus).toBe("aborted");
		expect(s.deps.projects.listByInstance(s.process.id)).toHaveLength(0);
		expect(s.counts()).toEqual([0, 0, 0, 0]);
	});

	it("rolls back parameters, metadata and all projects if binding cannot commit", async () => {
		const s = setup((ctx) =>
			ctx.bindInitialProjects({
				params: {},
				metadata: { source: "new" },
				projects: ["one", "two"].map((key) => ({
					key,
					repoLocator: `https://example.test/${key}.git`,
					baseBranch: "main",
				})),
			}),
		);
		await s.start();
		const before = s.read();
		s.deps.db.$client.exec(
			"CREATE TRIGGER reject_second_binding BEFORE INSERT ON process_projects WHEN NEW.key = 'two' BEGIN SELECT RAISE(ABORT, 'test binding failure'); END",
		);
		await s.service().poll();
		expect(s.read()).toEqual(before);
		expect(s.deps.projects.listByInstance(s.process.id)).toEqual([]);
		expect(s.counts()).toEqual([0, 0, 0, 0]);
	});

	it("refuses to replace existing project bindings", async () => {
		const s = setup((ctx) =>
			ctx.bindInitialProjects({
				params: {},
				projects: [{ key: "new", repoLocator: "https://example.test/new.git", baseBranch: "main" }],
			}),
		);
		s.deps.projects.create({
			instanceId: s.process.id,
			key: "original",
			repoLocator: "https://example.test/original.git",
			baseBranch: "main",
		});
		await s.start();
		await s.service().poll();
		expect(s.read().lifecycleStatus).toBe("error");
		expect(s.deps.projects.listByInstance(s.process.id).map((p) => p.key)).toEqual(["original"]);
		expect(s.counts()).toEqual([0, 0, 0, 0]);
	});

	it("aborts a cancelled source without allocating a worker", async () => {
		const s = setup((ctx) => ctx.abort("Source trigger removed"));
		await s.start();
		await s.service().poll();
		expect(s.read()).toMatchObject({ lifecycleStatus: "aborted", selectedTurnId: null });
		expect(s.counts()).toEqual([0, 0, 0, 0]);
	});
	it("waits before freezing mapped items and preserves the next gate after an empty collection", async () => {
		let ready = false;
		const predicate = () => ready;
		const items = vi.fn(() => [] as number[]);
		const numberCodec = {
			parse: (value: unknown) => Number(value),
			serialize: (value: number) => value,
		};
		const s = setup(predicate, "llm", {
			turns: {
				work: mappedLlmTurn<unknown, unknown, number, number>({
					description: "Map",
					waitFor: predicate,
					prompt: "Review the item",
					turnResultMarkdown: requiredOutcomeMarkdown,
					outcomes: { done: { description: "Done", parameters: {} } },
					forEach: {
						items,
						itemCodec: numberCodec,
						resultCodec: numberCodec,
						key: ({ item }) => String(item),
						yields: { done: ({ ctx }) => ctx.item },
						collect: ({ state }) => state,
						routing: { kind: "static", to: "follow" },
					},
				}),
				follow: automaticTurn({
					description: "Follow",
					waitFor: () => false,
					run: () => ({ outcome: "done" }),
					outcomes: { done: { description: "Done", parameters: {}, complete: true } },
				}),
			},
		});
		await s.start();
		const service = s.service();
		await service.poll();
		expect(items).not.toHaveBeenCalled();
		ready = true;
		s.advance();
		await service.poll();
		expect(items).toHaveBeenCalledTimes(1);
		expect(s.read()).toMatchObject({
			selectedTurnId: "follow",
			lifecycleStatus: "waiting",
			currentExecution: null,
		});
		expect(pendingTurnWait(s.read())?.turnId).toBe("follow");
		await service.poll();
		expect(s.counts()).toEqual([0, 0, 0, 0]);
	});
	it.each([
		["automatic", false],
		["automatic", true],
		["llm", false],
		["llm", true],
	] as const)("reschedules %s readiness without attempts (state update: %s)", async (kind, updateState) => {
		const predicate = vi.fn((ctx: TurnWaitContext) => {
			if (updateState) ctx.setState({});
			return false;
		});
		const serialize = vi.fn(() => ({ observed: true }));
		const s = setup(predicate, kind, { stateCodec: { ...emptyParamsCodec, serialize } });
		expect(await s.start()).toMatchObject({
			ok: true,
			process: { lifecycleStatus: "waiting", currentExecution: null },
		});
		const service = s.service();
		const timestamp = "2000-01-01T00:00:00.000Z";
		s.deps.db.$client
			.prepare("UPDATE process_instances SET updated_at = ? WHERE id = ?")
			.run(timestamp, s.process.id);
		const revision = pendingTurnWait(s.read())?.revision ?? 0;
		for (let i = 0; i < 10; i++) {
			await service.poll();
			s.advance();
		}
		expect(predicate).toHaveBeenCalledTimes(10);
		expect(serialize).toHaveBeenCalledTimes(updateState ? 10 : 0);
		expect(JSON.parse(s.read().stateJson ?? "null")).toEqual(updateState ? { observed: true } : {});
		expect(s.read().updatedAt === timestamp).toBe(!updateState);
		expect(pendingTurnWait(s.read())?.revision).toBe(revision + 10);
		expect(s.counts()).toEqual([0, 0, 0, 0]);
	});

	it("completes a closed external subject without a worker", async () => {
		const s = setup((process) => process.complete());
		await s.start();
		await s.service().poll();
		expect(s.read()).toMatchObject({
			lifecycleStatus: "completed",
			selectedTurnId: null,
			currentExecution: null,
		});
		expect(pendingTurnWait(s.read())).toBeNull();
		expect(s.counts()).toEqual([0, 0, 0, 0]);
	});

	it.each([
		"automatic",
		"llm",
	] as const)("admits one %s start after a single flight and stops checking once admitted", async (kind) => {
		const gate = Promise.withResolvers<boolean>();
		const predicate = vi.fn(() => gate.promise);
		const s = setup(predicate, kind);
		await s.start();
		const service = s.service();
		const a = service.check(s.process.id);
		const b = service.check(s.process.id);
		expect(a).toBe(b);
		gate.resolve(true);
		await Promise.all([a, b]);
		expect(s.read()).toMatchObject({
			lifecycleStatus: "active",
			currentExecution: { kind: "worker_start" },
		});
		expect(s.counts()).toEqual([1, 0, 0, 1]);
		await service.poll();
		expect(predicate).toHaveBeenCalledTimes(1);
	});

	it("preserves transient backoff when the readiness service restarts", async () => {
		const predicate = vi.fn(() => {
			throw new RetryableWaitError("Provider unavailable");
		});
		const s = setup(predicate);
		await s.start();
		const first = s.service();
		await first.poll();
		first.stop();
		expect(pendingTurnWait(s.read())).toMatchObject({
			failures: 1,
			message: "Provider unavailable",
		});
		expect(s.read().lifecycleStatus).toBe("waiting");
		const timestamp = "2000-01-01T00:00:00.000Z";
		s.deps.db.$client
			.prepare("UPDATE process_instances SET updated_at = ? WHERE id = ?")
			.run(timestamp, s.process.id);
		const recovered = s.service();
		await recovered.poll();
		s.advance(200);
		await recovered.poll();
		expect(predicate).toHaveBeenCalledTimes(2);
		expect(s.read().updatedAt).toBe(timestamp);
		expect(s.counts()).toEqual([0, 0, 0, 0]);
		expect(
			s.deps.events.listByInstance(s.process.id).filter((e) => e.eventType === "turn_wait_failed"),
		).toHaveLength(1);
	});

	it("advances activity for new and recovered diagnostics, but preserves repeated backoff", async () => {
		let unavailable = true;
		const s = setup(() => {
			if (unavailable) throw new RetryableWaitError("Provider unavailable");
			return false;
		});
		await s.start();
		const service = s.service();
		const old = "2000-01-01T00:00:00.000Z";
		const age = () =>
			s.deps.db.$client
				.prepare("UPDATE process_instances SET updated_at = ? WHERE id = ?")
				.run(old, s.process.id);
		age();
		await service.poll();
		expect(s.read().updatedAt).not.toBe(old);
		age();
		s.advance(200);
		await service.poll();
		expect(s.read().updatedAt).toBe(old);
		unavailable = false;
		s.advance(400);
		await service.poll();
		expect(s.read().updatedAt).not.toBe(old);
		expect(s.counts()).toEqual([0, 0, 0, 0]);
	});

	it("parks a broken predicate with diagnostics until an explicit retry checks it again", async () => {
		let broken = true;
		const predicate = vi.fn(() => {
			if (broken) throw new Error("Invalid profile");
			return false;
		});
		const s = setup(predicate);
		await s.start();
		const service = s.service();
		await service.poll();
		expect(s.read().lifecycleStatus).toBe("error");
		await service.poll();
		expect(predicate).toHaveBeenCalledTimes(1);
		broken = false;
		expect(await s.engine.retryProcess(s.process.id)).toMatchObject({ ok: true });
		await service.poll();
		expect(s.read().lifecycleStatus).toBe("waiting");
		expect(predicate).toHaveBeenCalledTimes(2);
		expect(s.counts()).toEqual([0, 0, 0, 0]);
	});

	it("does not queue an observed retry across readiness or model restoration", async () => {
		let ready = true;
		const s = setup(() => ready, "llm");
		const service = s.service();
		const { id } = s.process;
		await s.start();
		await service.poll();
		await s.engine.recordWorkerFailure(id, { errorCode: "startup_timeout", message: "Timed out" });
		const failed = s.read();
		const startId = failed.currentExecution?.id;
		if (!startId) throw new Error("Missing failed start");
		const retry = () =>
			s.engine.retryStartupAutomatically(id, startId, {
				observation: { expected: s.read(), expiresAt: Date.now() + 1_000 },
			});
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			vi.advanceTimersByTime(31_000);
			ready = false;
			expect(await retry()).toMatchObject({ ok: false, code: "turn_not_ready" });
			ready = true;
			s.prepareTurnStarts.mockImplementationOnce(async (mutation) => {
				if (!mutation.start) throw new Error("Expected an immediate retry");
				mutation.start.state = {
					kind: "preparation_failed",
					code: "model_unavailable",
					safeSummary: "Unavailable",
					requestedModelProfileId: "fixture-profile",
					providerOptions: {},
				};
				return { ok: true };
			});
			expect(await retry()).toMatchObject({ ok: false, code: "model_unavailable" });
			s.prepareTurnStarts.mockImplementationOnce(async (...args) => {
				vi.advanceTimersByTime(1_000);
				return prepareSuccessfulLlmTurnStarts()(...args);
			});
			expect(await retry()).toMatchObject({ ok: false, code: "observation_superseded" });
			await service.poll();
			expect(s.read()).toEqual(failed);
			expect(s.supervisor.spawnCalls).toEqual([id]);
			expect(await retry()).toMatchObject({ ok: true, data: { status: "retried", starts: 2 } });
			expect(s.supervisor.spawnCalls).toEqual([id, id]);
		} finally {
			vi.useRealTimers();
		}
	});

	it.each([
		["action_override", "fixture-profile"],
		["instance_default", null],
	] as const)("uses %s when an operator retries a failed wait during bootstrap recovery", async (source, nextTurnModelProfileId) => {
		let broken = true;
		const s = setup(() => {
			if (broken) throw new Error("Invalid configuration");
			return true;
		}, "llm");
		const { id } = s.process;
		const start = s.deps.turnStarts.create(createTestTurnStart({ instanceId: id, turnId: "work" }));
		s.deps.processes.update(id, {
			selectedTurnId: "work",
			lifecycleStatus: "active",
			currentExecution: { kind: "worker_start", id: start.id },
		});
		await s.engine.recordWorkerFailure(id, { errorCode: "startup_timeout", message: "Timed out" });
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			vi.advanceTimersByTime(31_000);
			await s.engine.retryStartupAutomatically(id, start.id);
		} finally {
			vi.useRealTimers();
		}
		const service = s.service();
		await service.poll();
		expect(pendingTurnWait(s.read())?.status).toBe("error");
		broken = false;
		expect((await s.engine.retryProcess(id, { nextTurnModelProfileId })).ok).toBe(true);
		await service.poll();
		const admitted = s.read();
		expect(admitted).toMatchObject({
			lifecycleStatus: "active",
			selectedTurnModelProfileId: "fixture-profile",
			selectedTurnModelSource: source,
		});
		const current = admitted.currentExecution?.id ?? "";
		expect(s.deps.turnStarts.getById(current)?.state.automaticRetry).toMatchObject({
			episodeStartRecordId: current,
			starts: 1,
		});
	});

	it.each([
		"stop",
		"state",
		"params",
		"project",
	] as const)("rejects late readiness after a %s change", async (change) => {
		const gate = Promise.withResolvers<boolean>();
		const entered = Promise.withResolvers<void>();
		const s = setup(() => {
			entered.resolve();
			return gate.promise;
		});
		await s.start();
		const check = s.service().check(s.process.id);
		await entered.promise;
		if (change === "stop") await s.engine.abortProcess(s.process.id);
		if (change === "state") s.deps.processes.update(s.process.id, { stateJson: '{"new":true}' });
		if (change === "params") s.deps.processes.update(s.process.id, { paramsJson: '{"new":true}' });
		if (change === "project")
			s.deps.projects.create({
				instanceId: s.process.id,
				key: "repo",
				repoLocator: "https://example.test/repo.git",
				baseBranch: "main",
			});
		gate.resolve(true);
		await check;
		expect(s.counts()).toEqual([0, 0, 0, 0]);
	});

	it("checks readiness again for an accepted failed-turn retry without losing lineage", async () => {
		let ready = false;
		const s = setup(() => ready);
		s.deps.processes.update(s.process.id, { selectedTurnId: "work", lifecycleStatus: "error" });
		const failed = s.deps.seedAcceptedTurn({
			instanceId: s.process.id,
			turnId: "work",
			turnType: "automatic",
			status: "failed",
			current: true,
		});
		expect(await s.engine.retryProcess(s.process.id)).toMatchObject({
			ok: true,
			process: { lifecycleStatus: "waiting" },
		});
		const service = s.service();
		await service.poll();
		expect(s.counts()).toEqual([1, 1, 1, 0]);
		ready = true;
		s.advance();
		await service.poll();
		expect(s.counts()).toEqual([2, 1, 1, 1]);
		const current = s.read().currentExecution;
		expect(current?.kind).toBe("worker_start");
		expect(s.deps.turnStarts.getById(current?.id ?? "")).toMatchObject({
			startKind: "retry",
			recoveryTurnRecordId: failed.id,
		});
	});

	it("times out hung reads and cancels them promptly on shutdown", async () => {
		const s = setup(() => new Promise(() => {}));
		await s.start();
		const service = s.service();
		await service.poll();
		expect(pendingTurnWait(s.read())?.message).toContain("timed out");
		s.advance(200);
		const check = service.check(s.process.id);
		await Promise.resolve();
		service.stop();
		await check;
		expect(s.counts()).toEqual([0, 0, 0, 0]);
	});
});
