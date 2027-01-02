import { createCanonicalPiResourceBundle } from "@leitwerk-dev/worker-protocol";
import { describe, expect, it } from "vitest";
import { getDefaultConfig } from "../config/config-loader.js";
import { createOwnedTestDeps as createTestDeps } from "../test-helpers/owned-test-deps.js";
import { createDefaultTestProcessGraphRegistry } from "../test-helpers/process-fixtures.js";
import { createSelectedTurnStart } from "../test-helpers/unit-deps.js";
import { createWorkerStartPayloadBuilder } from "./worker-start-payload-builder.js";

describe("worker.start runtime settings", () => {
	it("sends the configured settings to automatic workers", () => {
		const deps = createTestDeps();
		const config = getDefaultConfig();
		config.workers.heartbeat_interval = "5s";
		config.workers.turn_max_duration = "6h";
		config.workers.turn_inactivity_timeout = "10m";
		config.workers.turn_abort_grace_period = "10s";
		const process = deps.processes.create({
			processId: "ticket_issue_process",
			selectedTurnId: "generate_plan",
			lifecycleStatus: "active",
		});
		createSelectedTurnStart(deps, {
			id: "tsr_automatic_settings",
			instanceId: process.id,
			turnId: "generate_plan",
			turnType: "automatic",
			proposedTurnRecordId: "trn_automatic_settings",
			state: { kind: "starting", start: { kind: "automatic" } },
		});
		deps.leases.create({
			instanceId: process.id,
			workerId: "wkr_automatic_settings",
			state: "bootstrapping",
		});
		const processGraphs = new Map(createDefaultTestProcessGraphRegistry());
		const graph = processGraphs.get(process.processId);
		if (!graph) throw new Error("Missing fixture graph");
		processGraphs.set(process.processId, { ...graph, runtime: { docker: true } });
		config.docker_registries = {
			profiles: {
				bound: { registry: "registry.example", username: "devuser", password: "initial" },
				unbound: { registry: "admin.example", username: "admin", password: "forbidden" },
			},
			process_bindings: { [process.processId]: ["bound"] },
		};
		deps.processes.update(process.id, {
			paramsJson: JSON.stringify({ dockerRegistryProfile: "unbound" }),
		});
		const builder = createWorkerStartPayloadBuilder({
			...deps,
			config,
			processGraphs,
			processActionRegistry: {
				getTurnDefinition: () => undefined,
				resolveContextData: () => ({ params: {}, state: {} }),
			},
			storageLayout: () => ({
				primaryTreeFile: "/tree/primary.jsonl",
				workspaceRoot: "/workspace",
				piResourceBundlesDir: "/pi-resource-bundles",
				resume: false,
			}),
		});

		const message = builder.buildStartMessage(process.id, "wkr_automatic_settings");

		expect(message?.payload.dockerRegistryCredentials).toEqual([
			config.docker_registries.profiles.bound,
		]);
		expect(builder.buildStartMessage(process.id, "unauthenticated-worker")).toBeNull();
		const bound = config.docker_registries.profiles.bound;
		if (!bound) throw new Error("Missing fixture credential");
		bound.password = "rotated";
		expect(
			builder.buildStartMessage(process.id, "wkr_automatic_settings")?.payload
				.dockerRegistryCredentials?.[0]?.password,
		).toBe("rotated");
		expect(message?.payload.dockerRegistryCredentials?.[0]?.password).toBe("initial");
		expect(JSON.stringify(message)).not.toContain("forbidden");
		expect(message?.payload.bootstrap).toEqual({ kind: "automatic" });
		expect(message?.payload.workerRuntimeSettings).toEqual({
			heartbeat_interval: "5s",
			turn_max_duration: "6h",
			turn_inactivity_timeout: "10m",
			turn_abort_grace_period: "10s",
		});
	});
});

describe("worker.start Pi resource-bundle delivery", () => {
	function setup() {
		const deps = createTestDeps();
		const config = getDefaultConfig();
		config.pi.default_model_profile = "openai";
		config.pi.model_profiles = [
			{ id: "openai", provider: "openai", model_id: "gpt-test", thinking_level: "off" },
		];
		const process = deps.processes.create({
			processId: "ticket_issue_process",
			selectedTurnId: "generate_plan",
			selectedTurnModelProfileId: "openai",
			lifecycleStatus: "active",
		});
		const bundle = createCanonicalPiResourceBundle([
			{ path: "generated.json", content: Buffer.from("{}") },
			{ path: "settings.json", content: Buffer.from("{}") },
		]);
		createSelectedTurnStart(deps, {
			id: "tsr_bundle",
			instanceId: process.id,
			turnId: "generate_plan",
			turnType: "llm",
			proposedTurnRecordId: "trn_bundle",
			state: {
				kind: "starting",
				start: {
					kind: "llm",
					model: {
						profileId: "openai",
						providerId: "openai",
						modelId: "gpt-test",
						thinkingLevel: "off",
					},
					providerOptions: {},
					providerWorkerConfig: null,
					piResourceSnapshotDigest: bundle.digest,
					outcomeContract: {
						version: 1,
						outcomes: { done: { description: "Done", parameters: {}, strictSchema: true } },
						turnResultMarkdown: null,
						publishedProduct: null,
					},
					workerRuntimeProfileId: "local",
					piSettings: {},
				},
			},
		});
		deps.leases.create({ instanceId: process.id, workerId: "wkr_bundle", state: "bootstrapping" });
		function makeBuilder(
			resume = false,
			resolveResourceBundle: Parameters<
				typeof createWorkerStartPayloadBuilder
			>[0]["resolveResourceBundle"] = (digest) => (digest === bundle.digest ? bundle : null),
		) {
			return createWorkerStartPayloadBuilder({
				...deps,
				config,
				processGraphs: createDefaultTestProcessGraphRegistry(),
				processActionRegistry: {
					getTurnDefinition: () => undefined,
					resolveContextData: () => ({ params: {}, state: {} }),
				},
				storageLayout: () => ({
					primaryTreeFile: "/tree/primary.jsonl",
					workspaceRoot: "/workspace",
					piResourceBundlesDir: "/pi-resource-bundles",
					resume,
				}),
				resolveResourceBundle,
			});
		}
		return { bundle, config, deps, process, makeBuilder };
	}

	it("keeps the prepared model and settings while projecting only current worker inputs", () => {
		const { config, process, makeBuilder } = setup();
		const builder = makeBuilder();
		config.workers.runner = "local";
		config.pi.agent_dir = "/managed/agent";
		config.pi.system_prompt_template = "Global";
		config.workers.turn_max_duration = "8h";
		config.pi.retry.max_retries = 7;
		Object.assign(config.pi.model_profiles[0], {
			thinking_level: "high",
			extra: "private-profile",
		});
		Object.assign(config.pi, { extra: "private-pi" });
		config.process_configs = {
			[process.processId]: {
				turn_configs: {},
				pi: Object.assign(
					{ system_prompt_template: "Selected", append_system_prompt_template: "Append" },
					{ extra: "private-process" },
				),
			},
			other: { turn_configs: {}, pi: { system_prompt_template: "private-other" } },
		};
		const payload = builder.buildStartMessage(process.id, "wkr_bundle")?.payload;
		expect(payload).toMatchObject({
			workerPiConfig: {
				agentDir: "/managed/agent",
				defaultSystemPromptTemplate: "Global",
				systemPromptTemplate: "Selected",
				appendSystemPromptTemplate: "Append",
			},
			turnStart: { state: { start: { model: { thinkingLevel: "off" }, piSettings: {} } } },
			workerRuntimeSettings: { turn_max_duration: "8h" },
		});
		expect(JSON.stringify(payload)).not.toMatch(
			/private-|model_profiles|max_retries|configSnapshot/,
		);
	});

	it("rejects a profile that was repointed before dispatch", () => {
		const { config, process, makeBuilder } = setup();
		config.pi.model_profiles[0].model_id = "different";
		expect(() => makeBuilder().buildStartMessage(process.id, "wkr_bundle")).toThrow(
			"configured provider and model",
		);
	});

	it("delivers the canonical archive only through the authenticated worker.start payload", () => {
		const { bundle, deps, process, makeBuilder } = setup();
		deps.processes.update(process.id, {
			selectedTurnModelProfileId: "mutable-process-selection",
			selectedTurnModelKind: "explicit",
			selectedTurnModelSource: "action_override",
		});
		const builder = makeBuilder();

		const message = builder.buildStartMessage(process.id, "wkr_bundle");

		expect(message?.type).toBe("worker.start");
		expect(message?.payload.processSnapshot.selectedTurnModelProfileId).toBe("openai");
		expect(message?.payload.bootstrap).toMatchObject({
			kind: "llm",
			resourceBundle: {
				digest: bundle.digest,
				archiveBase64: Buffer.from(bundle.bytes).toString("base64"),
			},
		});
	});

	it("rebuilds an accepted running LLM turn with its original prepared start", () => {
		const { deps, process, makeBuilder, bundle } = setup();
		const originalLease = deps.leases.getByInstance(process.id);
		if (!originalLease) throw new Error("Expected original worker lease");
		const originalStart = deps.turnStarts.getById("tsr_bundle");
		if (!originalStart || originalStart.state.kind !== "starting") {
			throw new Error("Expected starting turn record");
		}
		deps.leases.compareAndSetBootstrapReceipt(originalLease.id, {
			kind: "llm",
			startRecordId: "tsr_bundle",
			workerLeaseId: originalLease.id,
			receiptEpoch: originalLease.id,
			verifiedResourceSnapshotDigest: bundle.digest,
			credentialRevision: 1,
			loadedResourceIds: [],
			resolvedModel: { providerId: "openai", modelId: "gpt-test" },
			preparedStart: {
				pathType: "primary",
				contextMode: "full",
				startTarget: { kind: "current_leaf" },
				forkPiEntryId: null,
			},
			readyAt: "2026-01-01T00:00:00.000Z",
		});
		deps.turnRecords.create({
			id: "trn_bundle",
			instanceId: process.id,
			turnId: "generate_plan",
			turnType: "llm",
			status: "running",
			attemptNumber: 1,
			parentTurnRecordId: null,
			pathType: "primary",
			forkPiEntryId: null,
			turnStartRecordId: "tsr_bundle",
			acceptedWorkerLeaseId: originalLease.id,
		});
		deps.turnStarts.compareAndSetState({
			id: "tsr_bundle",
			expectedKind: "starting",
			state: {
				kind: "accepted",
				start: originalStart.state.start,
				turnRecordId: "trn_bundle",
				acceptedWorkerLeaseId: originalLease.id,
			},
		});
		deps.events.create({
			instanceId: process.id,
			eventType: "turn.prepared",
			data: { turnRecordId: "trn_bundle", data: { snapshotDir: "/tmp/snapshot" } },
		});
		deps.leases.update(originalLease.id, { state: "exited", exitedAt: "2026-01-01T00:00:01.000Z" });
		deps.leases.create({
			instanceId: process.id,
			workerId: "wkr_replacement",
			state: "bootstrapping",
		});

		const builder = makeBuilder(true);

		const message = builder.buildStartMessage(process.id, "wkr_replacement");
		expect(message?.type).toBe("worker.start");
		expect(message?.payload.turnStart.state.kind).toBe("accepted");
		expect(message?.payload.turnStart.state).toMatchObject({
			start: {
				outcomeContract:
					originalStart.state.start.kind === "llm"
						? originalStart.state.start.outcomeContract
						: undefined,
			},
		});
		expect(message?.payload.acceptedPreparedStart).toEqual({
			pathType: "primary",
			contextMode: "full",
			startTarget: { kind: "current_leaf" },
			forkPiEntryId: null,
		});
		expect(message?.payload.llmPreparation).toEqual({
			sourceTurnRecordId: "trn_bundle",
			data: { snapshotDir: "/tmp/snapshot" },
		});
	});

	it("references the process-volume bundle when the server cache is empty", () => {
		const { bundle, process, makeBuilder } = setup();
		const builder = makeBuilder(true, () => null);

		const message = builder.buildStartMessage(process.id, "wkr_bundle");
		expect(message?.payload.bootstrap).toEqual({
			kind: "llm",
			resourceBundle: { digest: bundle.digest },
			credential: null,
		});
	});

	it("rejects a resolver response that is not the requested canonical bundle", () => {
		const { bundle, process, makeBuilder } = setup();
		const builder = makeBuilder(false, () => ({ ...bundle, digest: "0".repeat(64) }));

		expect(() => builder.buildStartMessage(process.id, "wkr_bundle")).toThrow(
			/returned '0{64}' for requested digest/,
		);
	});

	it("rejects modified bytes even when an alternate resolver repeats the requested digest", () => {
		const { bundle, process, makeBuilder } = setup();
		const modified = Uint8Array.from(bundle.bytes);
		modified[0] ^= 0x01;
		const builder = makeBuilder(false, () => ({ digest: bundle.digest, bytes: modified }));

		expect(() => builder.buildStartMessage(process.id, "wkr_bundle")).toThrow(
			/content digest mismatch/,
		);
	});
});
