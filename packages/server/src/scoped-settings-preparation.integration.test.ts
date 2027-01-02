import { VERSION as PI_RUNTIME_VERSION } from "@earendil-works/pi-coding-agent";
import { ADMIN_ACTOR, type TurnStartRecord } from "@leitwerk-dev/domain";
import { defineModelProvider } from "@leitwerk-dev/process-sdk";
import { verifyCanonicalPiResourceBundle } from "@leitwerk-dev/worker-protocol";
import Fastify from "fastify";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createModelStatusCache } from "./model-providers/model-status-cache.js";
import { createModelProviderRegistry } from "./model-providers/registry.js";
import { assemblePiResourceSnapshot, createPiResourceBundleCache } from "./pi-resources/index.js";
import { buildProcessActionRegistry } from "./process-action-registry.js";
import { createProcessEngine } from "./process-engine/engine.js";
import { prepareCreatedTurnStarts } from "./process-engine/turn-start-preflight.js";
import { createProcessOperationCoordinator } from "./process-operation-coordinator.js";
import { registerProcessActionRoutes } from "./routes/process-actions.js";
import type { RouteDeps } from "./routes/process-route-helpers.js";
import { createFakeWorkerSupervisor } from "./test-helpers/fake-worker-supervisor.js";
import { ownedProviderSet } from "./test-helpers/model-provider-fixtures.js";
import { createOwnedTestDeps } from "./test-helpers/owned-test-deps.js";
import {
	createSettingsFixture,
	model,
	repositoryLabel,
} from "./test-helpers/scoped-settings-fixtures.js";

const startupTimeout = { errorCode: "startup_timeout", message: "Timed out" };
afterEach(() => vi.useRealTimers());

function preparedStart({ state }: TurnStartRecord) {
	if (state.kind !== "starting" || state.start.kind !== "llm")
		throw new Error("Expected a prepared LLM start");
	return state.start;
}

async function setup(defaultModelProfileId?: string) {
	const store = createOwnedTestDeps();
	const fixture = await createSettingsFixture(store);
	let firstAvailability: "available" | "unavailable" = "available";
	const provider = defineModelProvider({
		id: "test",
		options: { fields: { account: { label: "Account" } } },
		parseConfig: () => ({ config: {} }),
		worker: { kind: "builtin_pi_provider", providerId: "test" },
		models: async () => [
			{ modelId: "one", availability: firstAvailability },
			{ modelId: "two", availability: "available" as const },
		],
		secrets: () => ({}),
	});
	const registry = createModelProviderRegistry({
		sets: [
			ownedProviderSet(provider, "settings-test", "@test/settings"),
			ownedProviderSet({ ...provider, id: "replacement" }),
		],
		piContributions: [],
		extensionConfig: { "settings-test": {} },
		modelProfiles: fixture.config.pi.model_profiles,
		titleModelProfileId: null,
	});
	const modelStatusCache = createModelStatusCache({
		registry,
		modelProfiles: fixture.config.pi.model_profiles,
		credentialStatus: () => ({ available: true, revision: null }),
	});
	await modelStatusCache.refresh();
	const processActionRegistry = buildProcessActionRegistry(fixture.catalog);
	const deps = {
		processActionRegistry,
		config: fixture.config,
		registry,
		piContributions: [],
		bundleCache: createPiResourceBundleCache(),
		projects: fixture.repos.projects,
		processSkills: fixture.repos.processSkills,
		scopedSettings: fixture.settings,
	};
	function write(key: string, value: unknown, rawSchemaVersion?: number) {
		const change = {
			subjectId: "instance",
			key,
			value,
			reset: false,
			expectedRevision: store.scopedSettings.getOverride("instance", key)?.revision ?? 0,
			actor: ADMIN_ACTOR,
		};
		if (rawSchemaVersion !== undefined)
			return store.scopedSettings.write({
				...change,
				schemaVersion: rawSchemaVersion,
				mode: "replace",
			});
		return fixture.settings.write(change);
	}
	const process = store.processes.create({
		processId: "settings_process",
		selectedTurnId: "review",
		lifecycleStatus: "waiting",
		stateJson: "{}",
		paramsJson: "{}",
		defaultModelProfileId,
	});
	const { id } = process;
	const supervisor = createFakeWorkerSupervisor();
	const preparing = Promise.withResolvers<void>();
	const commands = createProcessEngine({
		...store,
		config: fixture.config,
		processOperations: createProcessOperationCoordinator(),
		getSupervisor: () => supervisor,
		processGraphs: fixture.catalog.processes,
		getProcessActionRegistry: () => processActionRegistry,
		processModelPolicy: fixture.policy,
		getModelAvailabilitySnapshot: () => modelStatusCache.snapshot(),
		prepareTurnStarts: (...args) => {
			preparing.resolve();
			return prepareCreatedTurnStarts(deps, ...args);
		},
	});
	function currentStart() {
		const execution = store.processes.getById(id)?.currentExecution;
		const start = execution?.kind === "worker_start" && store.turnStarts.getById(execution.id);
		if (!start) throw new Error("Missing current worker start");
		return start;
	}
	async function proceed() {
		expect((await commands.executeProcessAction(id, "proceed", {})).ok).toBe(true);
		return currentStart();
	}
	function setFirstAvailability(status: typeof firstAvailability) {
		firstAvailability = status;
		return modelStatusCache.refresh();
	}
	async function failBootstrap(legacy = false) {
		vi.useFakeTimers({ toFake: ["Date"] });
		write(model.key, "first");
		const start = await proceed();
		const prepared = preparedStart(start);
		if (legacy) {
			delete prepared.modelSelectionProvenance;
			store.turnStarts.compareAndSetState({
				id: start.id,
				expectedKind: "starting",
				state: { kind: "starting", start: prepared },
			});
		}
		expect(await commands.recordWorkerFailure(id, startupTimeout)).toMatchObject({ ok: true });
		// Let the bootstrap backoff elapse and refresh expired provider status.
		vi.advanceTimersByTime(31_000);
		await modelStatusCache.refresh();
		return { id: start.id, prepared };
	}
	return {
		...fixture,
		deps,
		modelStatusCache,
		write,
		process,
		commands,
		supervisor,
		currentStart,
		proceed,
		setFirstAvailability,
		failBootstrap,
		preparing: preparing.promise,
	};
}

describe("scoped settings at the turn preparation boundary", () => {
	it.each([
		"docker_vm",
		"generic",
	])("prepares the %s worker profile for a Docker turn", async (expected) => {
		const { config, catalog, proceed } = await setup();
		config.workers.runner = "kubernetes";
		if (!config.kubernetes) throw new Error("Expected Kubernetes config");
		config.kubernetes.docker = { worker_runtime_profile: "docker_vm" };
		config.worker_runtime_profiles = {
			generic: { image: "registry.test/ordinary:1" },
			docker_vm: { image: "registry.test/docker:1", resources: { limits: { memory: "16Gi" } } },
		};
		const definition = catalog.processes.get("settings_process");
		if (!definition) throw new Error("Expected process definition");
		definition.runtime = { docker: true };
		if (expected === "generic") {
			config.process_configs ??= {};
			config.process_configs[definition.id] = {
				...config.process_configs[definition.id],
				turn_configs: config.process_configs[definition.id]?.turn_configs ?? {},
				worker_runtime_profile: "generic",
			};
		}
		expect(preparedStart(await proceed()).workerRuntimeProfileId).toBe(expected);
	});

	it("records the installed Pi runtime version in prepared resource snapshots", async () => {
		const { proceed, deps } = await setup();
		const start = preparedStart(await proceed());
		const bundle = deps.bundleCache.get(start.piResourceSnapshotDigest);
		if (!bundle) throw new Error("Expected resource bundle");
		const generated = verifyCanonicalPiResourceBundle(bundle.bytes).find(
			(file) => file.path === "generated.json",
		);
		if (!generated) throw new Error("Expected generated resource manifest");
		expect(JSON.parse(Buffer.from(generated.content).toString("utf8"))).toMatchObject({
			compatibility: { piVersion: PI_RUNTIME_VERSION },
		});
	});

	it("keeps the original Pi model and native retry settings through automatic startup recovery", async () => {
		const { config, failBootstrap, commands, process, currentStart, deps } = await setup();
		const profile = config.pi.model_profiles[0];
		delete profile.thinking_level;
		config.pi.retry = {
			enabled: false,
			max_retries: 2,
			base_delay: "5s",
			provider: { timeout: "15s", max_retries: 0, max_retry_delay: "30s" },
		};
		const failed = await failBootstrap();
		config.pi.retry.max_retries = 7;
		profile.thinking_level = "high";
		deps.bundleCache.gc();
		expect(await commands.retryStartupAutomatically(process.id, failed.id)).toMatchObject({
			ok: true,
		});
		const start = preparedStart(currentStart());
		expect(start.model.thinkingLevel).toBe("off");
		expect(start.piResourceSnapshotDigest).toBe(failed.prepared.piResourceSnapshotDigest);
		const bundle = deps.bundleCache.get(start.piResourceSnapshotDigest);
		if (!bundle) throw new Error("Missing rebuilt bundle");
		const file = verifyCanonicalPiResourceBundle(bundle.bytes).find(
			(item) => item.path === "settings.json",
		);
		if (!file) throw new Error("Missing settings");
		expect(JSON.parse(Buffer.from(file.content).toString("utf8")).retry).toEqual({
			enabled: false,
			maxRetries: 2,
			baseDelayMs: 5_000,
			provider: { timeoutMs: 15_000, maxRetries: 0, maxRetryDelayMs: 30_000 },
		});
	});

	it("recreates an evicted v1 resource archive only at its recorded digest", async () => {
		const { process, commands, repos, failBootstrap, currentStart, deps, modelStatusCache } =
			await setup();
		const { id, prepared } = await failBootstrap();
		const failed = currentStart().state;
		if (failed.kind !== "bootstrap_failed") throw new Error("Missing failed start");
		const piSettings = {
			retry: {
				enabled: true,
				maxRetries: 2,
				baseDelay: "5s",
				provider: { timeout: null, maxRetries: null, maxRetryDelay: "30s" },
			},
		};
		const { bundle } = await assemblePiResourceSnapshot({
			model: prepared.model,
			providerOptions: prepared.providerOptions,
			providerWorkerConfig: prepared.providerWorkerConfig,
			piSettings,
			piContributions: [],
			declaredCredentialPaths: ["auth.json"],
			compatibility: {
				workerApiVersion: "2026-09-16",
				piVersion: PI_RUNTIME_VERSION,
				protocolVersion: "leitwerk/worker-ipc/v1",
			},
		});
		repos.turnStarts.compareAndSetState({
			id,
			expectedKind: "bootstrap_failed",
			state: {
				...failed,
				start: { ...prepared, piSettings, piResourceSnapshotDigest: bundle.digest },
			},
		});
		// Replacing the failed record also restarts the retry backoff.
		vi.advanceTimersByTime(31_000);
		await modelStatusCache.refresh();
		expect(deps.bundleCache.has(bundle.digest)).toBe(false);
		expect(await commands.retryStartupAutomatically(process.id, id)).toMatchObject({ ok: true });
		expect(preparedStart(currentStart()).piResourceSnapshotDigest).toBe(bundle.digest);
		expect(deps.bundleCache.get(bundle.digest)?.bytes).toEqual(Uint8Array.from(bundle.bytes));
	});

	it.each([
		repositoryLabel,
		model,
	])("recovers corrected $key settings on an operator startup retry", async (definition) => {
		const { repos, write, commands, process, proceed, currentStart } = await setup();
		write(definition.key, definition.defaultValue, 2);
		const first = await proceed();
		expect(first.state).toMatchObject({
			kind: "preparation_failed",
			code: "invalid_model_configuration",
		});
		expect((await commands.retryStartup(process.id, first.id)).ok).toBe(true);
		const blocked = currentStart();
		expect(blocked.state).toMatchObject({
			kind: "preparation_failed",
			code: "invalid_model_configuration",
		});
		const value = definition.key === model.key ? "second" : "Corrected report label";
		write(definition.key, value);
		expect((await commands.retryStartup(process.id, blocked.id)).ok).toBe(true);
		expect(repos.processes.getById(process.id)?.lifecycleStatus).toBe("active");
		expect(preparedStart(currentStart()).scopedSettings?.values).toContainEqual(
			expect.objectContaining({ key: definition.key, value }),
		);
		expect(repos.turnStarts.getById(first.id)?.state).toEqual(first.state);
		expect(repos.turnRecords.listByInstance(process.id)).toEqual([
			expect.objectContaining({ turnId: "review", turnType: "human", status: "succeeded" }),
		]);
	});

	it("admits one checklist when two operators retry the same failed start", async () => {
		const { process, repos, failBootstrap, commands, currentStart } = await setup();
		const failed = await failBootstrap();
		vi.useRealTimers();
		const app = Fastify();
		onTestFinished(() => app.close());
		registerProcessActionRoutes(
			app,
			{
				...repos,
				processEngine: commands,
				launchCoordinator: { refresh: vi.fn() },
			} as RouteDeps,
			{} as Parameters<typeof registerProcessActionRoutes>[2],
		);
		const submit = (id: string) =>
			app.inject({
				method: "POST",
				url: `/api/processes/${id}/turn-starts/${failed.id}/retry`,
				payload: {},
			});
		const results = await Promise.all([submit(process.id), submit(process.id)]);
		expect(results.map((x) => x.statusCode).sort()).toEqual([200, 400]);
		const accepted = results.find((x) => x.statusCode === 200)?.json();
		expect(accepted.startRecordId).toBe(currentStart().id);
		expect(repos.launchRuns.listByInstance(process.id)).toMatchObject([
			{ id: accepted.launchRunId, origin: "startup_retry", status: "starting" },
		]);
		expect((await submit("does-not-exist")).statusCode).toBe(404);
	});

	it("captures settings together and applies later edits to an operator retry", async () => {
		const { repos, write, proceed, preparing, policy, process, commands, currentStart } =
			await setup();
		write(model.key, "second");
		write(repositoryLabel.key, "Before preparation");
		const pending = proceed();
		await Promise.race([preparing, pending]);
		// Resource assembly yields. Edits during it belong to the next start.
		write(model.key, "first");
		write(repositoryLabel.key, "After preparation");
		const retained = await pending;
		const original = preparedStart(retained);
		expect(original.model.profileId).toBe("second");
		expect(original.scopedSettings?.values).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ key: model.key, value: "second" }),
				expect.objectContaining({ key: repositoryLabel.key, value: "Before preparation" }),
			]),
		);
		const fingerprint = () => {
			const current = repos.processes.getById(process.id);
			if (!current) throw new Error("Missing process");
			return policy.fingerprint({ process: current, currentStart: currentStart() });
		};
		const initial = fingerprint();
		expect(await commands.recordWorkerFailure(process.id, startupTimeout)).toMatchObject({
			ok: true,
		});
		expect(fingerprint()).toBe(initial);
		expect((await commands.retryStartup(process.id, retained.id)).ok).toBe(true);
		const retry = preparedStart(currentStart());
		expect(retry.model.profileId).toBe("first");
		expect(retry.scopedSettings?.values).toContainEqual(
			expect.objectContaining({ key: repositoryLabel.key, value: "After preparation" }),
		);
		expect(repos.processes.getById(process.id)?.selectedTurnModelProfileId).toBe("first");
	});

	it("keeps an observed bootstrap failure current until the model is ready for a fresh retry", async () => {
		const s = await setup();
		const { id } = s.process;
		const failed = await s.failBootstrap();
		await s.setFirstAvailability("unavailable");
		const retry = () => {
			const expected = s.repos.processes.getById(id);
			if (!expected) throw new Error("Missing process");
			return s.commands.retryStartupAutomatically(id, failed.id, { observation: { expected } });
		};
		expect(await retry()).toMatchObject({ ok: false, code: "model_unavailable" });
		expect(s.currentStart().id).toBe(failed.id);
		expect(s.repos.turnStarts.listCurrentPreparationFailures()).toEqual([]);
		await s.setFirstAvailability("available");
		expect(await retry()).toMatchObject({ ok: true, data: { status: "retried", starts: 2 } });
		expect(preparedStart(s.currentStart())).toEqual(failed.prepared);
	});

	it("reuses a prepared start even when the edited scoped default is malformed", async () => {
		const { process, commands, deps, write, failBootstrap, currentStart } = await setup();
		const { id, prepared } = await failBootstrap();
		write(model.key, "second", 2);
		deps.processActionRegistry.resolveContextData = () => {
			throw new Error("The replacement must reuse its prepared outcome contract");
		};
		expect(await commands.retryStartupAutomatically(process.id, id)).toMatchObject({
			ok: true,
			data: { status: "retried" },
		});
		expect(preparedStart(currentStart())).toEqual(prepared);
	});

	it.each([
		false,
		true,
	])("restores a prepared model through a readiness failure (legacy: %s)", async (legacy) => {
		const s = await setup();
		const { id } = s.process;
		const { id: failedId, prepared } = await s.failBootstrap(legacy);
		const source = legacy ? "legacy_persisted" : "scoped_purpose_default";
		s.write(model.key, "second");
		s.write(repositoryLabel.key, "Edited after preparation");
		const { revision } = await s.setFirstAvailability("unavailable");
		expect(await s.commands.retryStartupAutomatically(id, failedId)).toMatchObject({
			ok: true,
			data: { status: "waiting_for_model" },
		});
		const parked = s.currentStart();
		expect(parked.state).toMatchObject({
			kind: "preparation_failed",
			code: "model_unavailable",
			requestedModelProfileId: "first",
			modelSelectionProvenance: { kind: "inherited", source },
			availabilityRevision: revision,
		});
		expect(s.supervisor.spawnCalls).toEqual([id]);
		expect(s.supervisor.getWorker(id)).toBeUndefined();
		expect(s.repos.turnRecords.listByInstance(id)).toEqual([
			expect.objectContaining({ turnType: "human", turnId: "review" }),
		]);
		expect(s.repos.processes.getById(id)).toMatchObject({
			lifecycleStatus: "error",
			selectedTurnModelProfileId: "first",
			selectedTurnModelKind: "inherited",
			selectedTurnModelSource: source,
		});
		s.deps.bundleCache.gc();
		await s.setFirstAvailability("available");
		expect(
			await s.commands.retryStartupAutomatically(id, parked.id, {
				availabilityCause: "availability_transition",
			}),
		).toMatchObject({
			ok: true,
			data: { status: "retried" },
		});
		expect(preparedStart(s.currentStart())).toEqual(prepared);
		expect(s.deps.bundleCache.has(prepared.piResourceSnapshotDigest)).toBe(true);
		expect(s.supervisor.spawnCalls).toEqual([id, id]);
	});

	it("offers the same provider options in the retry form as in preflight", async () => {
		const s = await setup();
		const app = Fastify();
		onTestFinished(() => app.close());
		registerProcessActionRoutes(
			app,
			{
				...s.repos,
				config: s.config,
				processModelPolicy: s.policy,
				modelStatusCache: s.modelStatusCache,
				modelProviderRegistry: s.deps.registry,
				modelProviderCredentialStatus: () => ({ available: true, revision: null }),
			} as RouteDeps,
			{} as Parameters<typeof registerProcessActionRoutes>[2],
		);
		const account = async () => {
			const res = await app.inject(
				`/api/processes/${s.process.id}/model-profiles/first/provider-options`,
			);
			expect(res.statusCode).toBe(200);
			return res.json().fields[0].defaultValue;
		};
		const profile = s.config.pi.model_profiles[0];
		profile.provider_options = { account: "saved" };
		await s.failBootstrap();
		profile.provider_options = { account: "default" };
		expect(await account()).toBe("saved");
		profile.provider = "replacement";
		expect(await account()).toBe("default");
	});

	it.each([
		"direct",
		"after wait",
	])("keeps saved options with their provider on manual retry (%s)", async (mode) => {
		const s = await setup();
		const profile = s.config.pi.model_profiles[0];
		profile.provider_options = { account: "old" };
		const failed = await s.failBootstrap();
		if (mode === "after wait") {
			await s.setFirstAvailability("unavailable");
			await s.commands.retryStartupAutomatically(s.process.id, failed.id);
		}
		profile.provider = "replacement";
		profile.provider_options = { account: "new" };
		await s.setFirstAvailability("available");
		expect((await s.commands.retryStartup(s.process.id, s.currentStart().id)).ok).toBe(true);
		expect(preparedStart(s.currentStart())).toMatchObject({
			model: { providerId: "replacement" },
			providerOptions: { account: "new" },
		});
	});

	it("stops automatic recovery even when the changed provider is unavailable", async () => {
		const s = await setup();
		const failed = await s.failBootstrap();
		s.config.pi.model_profiles[0].provider = "replacement";
		await s.setFirstAvailability("unavailable");
		expect(await s.commands.retryStartupAutomatically(s.process.id, failed.id)).toMatchObject({
			ok: true,
			data: { status: "blocked" },
		});
		expect(s.currentStart().state).toMatchObject({ code: "invalid_model_configuration" });
		expect(s.supervisor.spawnCalls).toEqual([s.process.id]);
	});

	it("requires an operator retry if the prepared profile now points to another model", async () => {
		const s = await setup();
		const { id } = s.process;
		const profile = s.config.pi.model_profiles[0];
		profile.provider_options = { account: "review" };
		const failed = await s.failBootstrap();
		await s.setFirstAvailability("unavailable");
		await s.commands.retryStartupAutomatically(id, failed.id);
		const parked = s.currentStart();
		profile.model_id = "two";
		delete profile.provider_options;
		await s.setFirstAvailability("available");
		await s.commands.retryStartupAutomatically(id, parked.id, {
			availabilityCause: "startup_reconciliation",
		});
		const blocked = s.currentStart();
		expect(blocked.state).toMatchObject({
			kind: "preparation_failed",
			code: "invalid_model_configuration",
		});
		expect(s.supervisor.spawnCalls).toEqual([id]);
		expect((await s.commands.retryStartup(id, blocked.id)).ok).toBe(true);
		expect(preparedStart(s.currentStart())).toMatchObject({
			model: { profileId: "first", modelId: "two" },
			providerOptions: { account: "review" },
		});
	});

	it("parks invalid required settings without sending a worker start", async () => {
		const { repos, process, proceed, supervisor, write } = await setup();
		write(repositoryLabel.key, 123, 1);
		const failed = await proceed();
		expect(repos.processes.getById(process.id)?.lifecycleStatus).toBe("error");
		expect(supervisor.spawnCalls).toEqual([]);
		expect(failed.state).toMatchObject({
			kind: "preparation_failed",
			code: "invalid_model_configuration",
			safeSummary: expect.stringContaining("Correct"),
		});
	});

	it("uses the current model and repository label when dispatching a scheduled action", async () => {
		const { repos, policy, modelStatusCache, write, commands, process, currentStart } =
			await setup();
		write(model.key, "first");
		write(repositoryLabel.key, "When scheduled");
		const scheduled = repos.futureExecutions.create({
			kind: "action",
			scheduleKind: "once",
			processId: process.processId,
			instanceId: process.id,
			actionId: "proceed",
			payloadJson: "{}",
			nextRunAt: "2026-09-26T06:00:00Z",
		});
		write(model.key, "second");
		write(repositoryLabel.key, "When dispatched");
		const preview = policy.evaluate({
			kind: "process_turn",
			process,
			turnId: "run",
			availability: modelStatusCache.snapshot(),
		});
		expect(preview).toMatchObject({ ok: true, selection: { modelProfileId: "second" } });
		const dispatch = await commands.executeProcessAction(
			process.id,
			"proceed",
			{},
			{
				source: "scheduled",
				scheduledExecutionId: scheduled.id,
				consumeScheduledExecutionOnSuccess: true,
			},
		);
		expect(dispatch.ok).toBe(true);
		expect(repos.futureExecutions.getById(scheduled.id)).toBeNull();
		const dispatched = preparedStart(currentStart());
		expect(dispatched.model.profileId).toBe("second");
		expect(dispatched.scopedSettings?.values).toContainEqual(
			expect.objectContaining({ key: repositoryLabel.key, value: "When dispatched" }),
		);
	});

	it.each([
		"automatic",
		"operator",
	])("recovers model readiness after an edit on %s retry", async (mode) => {
		const { process, commands, write, proceed, currentStart, setFirstAvailability } = await setup();
		write(model.key, "first");
		await setFirstAvailability("unavailable");
		const failed = await proceed();
		expect(failed.state).toMatchObject({
			kind: "preparation_failed",
			code: "model_unavailable",
			requestedModelProfileId: "first",
		});
		write(model.key, "second");
		write(repositoryLabel.key, "Edited before recovery");
		await setFirstAvailability("available");
		const automatic = mode === "automatic";
		const result = automatic
			? await commands.retryStartupAutomatically(process.id, failed.id, {
					availabilityCause: "availability_transition",
				})
			: await commands.retryStartup(process.id, failed.id);
		const expected = automatic ? "first" : "second";
		expect(result).toMatchObject({ ok: true, process: { selectedTurnModelProfileId: expected } });
		const start = preparedStart(currentStart());
		expect(start.model.profileId).toBe(expected);
		const settings = start.scopedSettings?.values;
		expect(settings).toContainEqual(
			expect.objectContaining({ key: repositoryLabel.key, value: "Edited before recovery" }),
		);
		expect(settings?.find(({ key }) => key === model.key)?.value).toBe(
			automatic ? undefined : "second",
		);
	});

	it("allows explicit models to supersede an incompatible unused scoped model default", async () => {
		const { write, proceed } = await setup("first");
		write(model.key, "removed-profile", 1);
		expect(preparedStart(await proceed()).model.profileId).toBe("first");
	});
});
