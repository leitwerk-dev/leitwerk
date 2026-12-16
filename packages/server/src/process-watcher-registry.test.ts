import { isUnknownRecord } from "@leitwerk-dev/domain";
import {
	type Codec,
	compileProcess,
	defineProcess,
	defineProcessWatcherSource,
	type LauncherModelProfileSummary,
	parseProcessWatcherLaunchModelConfig,
} from "@leitwerk-dev/process-sdk";
import { beforeEach, describe, expect, it } from "vitest";
import { getDefaultConfig } from "./config/config-loader.js";
import { buildProcessActionRegistry } from "./process-action-registry.js";
import { createServerProcessModelPolicy } from "./process-model-policy/index.js";
import { buildProcessWatcherRegistry } from "./process-watcher-registry.js";
import {
	createFixtureLlmTurn,
	createProcessGraphRegistry,
} from "./test-helpers/process-fixtures.js";

const defaultModelProfiles: readonly LauncherModelProfileSummary[] = [
	{ id: "claude_fast", provider: "anthropic", modelId: "claude", thinkingLevel: "medium" },
	{ id: "local_qwen", provider: "ollama", modelId: "qwen", thinkingLevel: "low" },
] as const;

const filteredModelProfiles: readonly LauncherModelProfileSummary[] = [defaultModelProfiles[1]];

const observedWatcherContexts: LauncherModelProfileSummary[][] = [];

interface TestWatcherConfig {
	project: string;
}

interface TestWatcherEvent {
	issueKey: string;
	summary?: string;
	reject?: boolean;
}

const testWatcherSource = defineProcessWatcherSource<TestWatcherConfig, TestWatcherEvent>({
	id: "test_ticket",
	label: "Test ticket source",
	parseConfig(raw) {
		if (!isUnknownRecord(raw) || typeof raw.project !== "string" || !raw.project.trim()) {
			throw new Error("project must be a non-empty string");
		}
		return {
			config: { project: raw.project },
			enabled: raw.enabled !== false,
			launchModelConfig: parseProcessWatcherLaunchModelConfig(raw.launch),
		};
	},
	presentConfig(config) {
		return {
			targetSummary: config.project,
			details: [{ label: "Project", value: config.project }],
		};
	},
});

const issueCodec: Codec<{ issueKey: string }> = {
	parse(value) {
		return {
			issueKey: isUnknownRecord(value) && typeof value.issueKey === "string" ? value.issueKey : "",
		};
	},
	serialize: (value) => value,
};

const declaration = defineProcess({
	id: "test_process",
	displayName: "Test Process",
	entry: "triage",
	paramsCodec: issueCodec,
	stateCodec: issueCodec,
	initialState: (params) => params,
	turns: { triage: createFixtureLlmTurn("Triage") },
	watchers: [
		{
			id: "ticket_default",
			label: "Ticket Default",
			description: "Watch Ticket",
			source: testWatcherSource,
			matches(event: TestWatcherEvent, ctx) {
				observedWatcherContexts.push([...(ctx.modelProfiles ?? [])]);
				return event.reject !== true;
			},
			resolveLaunchConfig(event: TestWatcherEvent, ctx) {
				observedWatcherContexts.push([...(ctx.modelProfiles ?? [])]);
				return {
					processId: "test_process",
					params: { issueKey: event.issueKey },
					title: event.summary ?? null,
					externalId: event.issueKey,
					startTurnId: "triage",
				};
			},
		},
	],
});

const processes = createProcessGraphRegistry([declaration]);

function createConfig(
	launch: Record<string, unknown> = {
		skills: ["grilling", "code-review"],
		default_model_profile: "claude_fast",
		turn_configs: { triage: { model_profile: "local_qwen" } },
	},
) {
	return {
		...getDefaultConfig(),
		process_configs: {
			test_process: {
				turn_configs: {},
				watchers: { ticket_default: { enabled: true, project: "CLD", launch } },
			},
		},
	};
}

function createRegistry() {
	return buildProcessWatcherRegistry({ processes }, createConfig(), {
		modelProfiles: defaultModelProfiles,
		getModelProfilesForProcess: (processId) =>
			processId === "test_process" ? filteredModelProfiles : [],
	});
}

function configuredWatcher(registry = createRegistry()) {
	const watcher = registry.listBySource(testWatcherSource)[0];
	if (!watcher) throw new Error("Expected configured test watcher");
	return watcher;
}

describe("buildProcessWatcherRegistry", () => {
	beforeEach(() => {
		observedWatcherContexts.length = 0;
	});

	it("fails startup when a process declares duplicate watcher ids", () => {
		const watchers = declaration.watchers ?? [];
		expect(() => compileProcess({ ...declaration, watchers: [...watchers, ...watchers] })).toThrow(
			"Process watcher 'ticket_default' is already registered",
		);
	});

	it("finds configured watchers when the provider loads another copy of the source", () => {
		const registry = createRegistry();
		const providerSource = defineProcessWatcherSource({ ...testWatcherSource });
		expect(registry.listBySource(providerSource)).toEqual([configuredWatcher(registry)]);
		expect(registry.listBySource({ ...providerSource, id: "another_source" })).toEqual([]);
	});

	it("accepts removed watcher model defaults while retaining structural validation", () => {
		const config = createConfig({
			default_model_profile: "removed_default",
			turn_configs: { triage: { model_profile: "removed_turn_default" } },
		});
		const processModelPolicy = createServerProcessModelPolicy({
			config,
			processGraphs: processes,
			processActionRegistry: buildProcessActionRegistry({ processes }),
		});
		const registry = buildProcessWatcherRegistry({ processes }, config, { processModelPolicy });
		expect(registry.listAll()[0].launchModelConfig).toEqual({
			defaultModelProfileId: "removed_default",
			turnConfigs: { triage: { modelProfileId: "removed_turn_default" } },
		});
		const invalid = createConfig({ turn_configs: { unknown: { model_profile: "local_qwen" } } });
		expect(() =>
			buildProcessWatcherRegistry({ processes }, invalid, { processModelPolicy }),
		).toThrow(/unknown.*LLM turn/);
	});

	it("canonicalizes watcher-provided titles in launch plans", async () => {
		const attempt = await configuredWatcher().resolveLaunchAttempt({
			issueKey: "CLD-101",
			summary: "  Implement\n caching layer  ",
		});

		expect(attempt?.launchConfig.title).toBe("  Implement\n caching layer  ");
		expect(attempt?.launchPlan.processInput.title).toBe("Implement caching layer");
		expect(attempt?.launchPlan.processInput.externalId).toBe("CLD-101");
	});

	it("returns null when a watcher match rejects the payload", async () => {
		await expect(
			configuredWatcher().resolveLaunchAttempt({
				issueKey: "CLD-102",
				reject: true,
			}),
		).resolves.toBeNull();
		expect(observedWatcherContexts).toEqual([filteredModelProfiles]);
	});

	it("adds watcher metadata and configured launch model config", async () => {
		const watcher = configuredWatcher();
		const attempt = await watcher.resolveLaunchAttempt({
			issueKey: "CLD-103",
			summary: "Watcher metadata",
		});

		expect(watcher.launchModelConfig).toEqual({
			defaultModelProfileId: "claude_fast",
			turnConfigs: { triage: { modelProfileId: "local_qwen" } },
		});
		expect(attempt?.launchPlan.launcherId).toBe("test_process.ticket_default");
		expect(attempt?.launchPlan.skillIds).toEqual(["grilling", "code-review"]);
		expect(attempt?.launchPlan.processInput.metadata).toEqual({
			processWatcherId: "ticket_default",
			processWatcherSourceId: "test_ticket",
			processWatcherConfigPath: "process_configs.test_process.watchers.ticket_default",
		});
	});

	it("passes process-filtered model profiles to watcher matches and resolution", async () => {
		await configuredWatcher().resolveLaunchAttempt({ issueKey: "CLD-104" });

		expect(observedWatcherContexts).toEqual([filteredModelProfiles, filteredModelProfiles]);
	});

	it("preserves explicitly supplied model profiles in watcher context", async () => {
		const explicitProfiles = [defaultModelProfiles[0]];

		await configuredWatcher().resolveLaunchAttempt(
			{ issueKey: "CLD-105" },
			{
				modelProfiles: explicitProfiles,
			},
		);

		expect(observedWatcherContexts).toEqual([explicitProfiles, explicitProfiles]);
	});
});
