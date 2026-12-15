import type {
	ExtensionProcessDefinition,
	LeitwerkExtensionModule,
	ProcessLauncherDefinition,
	ProcessWatcherDefinition,
} from "@leitwerk-dev/process-sdk";
import {
	compileProcess,
	createCapabilityAccessor,
	createEventBus,
	defineProcessWatcherSource,
	emptyParamsCodec,
	humanTurn,
	MARKDOWN_RESULT_TOOL_NAME,
	validateLeafOutcomeCaptureResult,
} from "@leitwerk-dev/process-sdk";
import { describe, expect, it, vi } from "vitest";
import {
	buildWorkerRuntimeDefinition,
	createCatalogWorkerDefinitionResolver,
	setupServerExtensions,
	setupWorkerExtensions,
} from "./index.js";
import { buildExtensionCatalogFromModules } from "./testing.js";

describe("createEventBus", () => {
	it("delivers emitted data to subscribed handlers", () => {
		const bus = createEventBus();
		const handler = vi.fn();
		bus.on("e", handler);

		bus.emit("e", { x: 1 });

		expect(handler).toHaveBeenCalledWith({ x: 1 });
	});

	it("does not invoke handlers after off", () => {
		const bus = createEventBus();
		const handler = vi.fn();
		bus.on("e", handler);
		bus.off("e", handler);

		bus.emit("e", {});

		expect(handler).not.toHaveBeenCalled();
	});

	it("continues notifying other handlers when one throws", () => {
		const bus = createEventBus();
		const bad = vi.fn(() => {
			throw new Error("boom");
		});
		const good = vi.fn();
		bus.on("e", bad);
		bus.on("e", good);

		expect(() => bus.emit("e", null)).not.toThrow();
		expect(bad).toHaveBeenCalledWith(null);
		expect(good).toHaveBeenCalledWith(null);
	});
});

const testWatcherSource = defineProcessWatcherSource<Record<string, never>>({
	id: "test_source",
	label: "Test source",
	parseConfig: () => ({ config: {}, enabled: true }),
	presentConfig: () => ({ targetSummary: "Test target" }),
});

const entry = {
	kind: "llm",
	availableTools: [],
	description: "Entry",
	branchType: "primary",
	context: "fresh",
	prompt: async () => "entry",
	turnEnd: { outcome: "done", complete: true },
} as const;

const baseProcess = {
	id: "test_process",
	displayName: "Test Process",
	entry: "entry_turn",
	paramsCodec: emptyParamsCodec,
	stateCodec: emptyParamsCodec,
	initialState: () => ({}),
	turns: { entry_turn: entry },
} satisfies ExtensionProcessDefinition;

describe("buildWorkerRuntimeDefinition", () => {
	const process = compileProcess<{ flag: boolean }, { attempts: number }>({
		...baseProcess,
		piConfig: {
			systemPromptTemplate: "You are working with {{flag}}",
		},
		runtime: { docker: true },
		paramsCodec: {
			parse: (value: unknown) => ({
				flag:
					typeof value === "object" && value !== null && "flag" in value
						? Boolean(value.flag)
						: true,
			}),
			serialize: (value: { flag: boolean }) => value,
		},
		stateCodec: {
			parse: (value: unknown) => ({
				attempts:
					typeof value === "object" && value !== null && "attempts" in value
						? Number(value.attempts)
						: 0,
			}),
			serialize: (value: { attempts: number }) => value,
		},
		initialState: (params: { flag: boolean }) => ({ attempts: params.flag ? 1 : 0 }),
	});

	it("builds a resolved worker process with parsed params and state", () => {
		const runtime = buildWorkerRuntimeDefinition(process, {
			params: { flag: true },
			state: { attempts: 0 },
			paramsJson: JSON.stringify({ flag: 0 }),
			stateJson: JSON.stringify({ attempts: "7" }),
		});

		expect(runtime).toMatchObject({
			processId: "test_process",
			entryTurnId: "entry_turn",
			params: { flag: false },
			state: { attempts: 7 },
			piConfig: {
				systemPromptTemplate: "You are working with {{flag}}",
			},
			runtime: { developmentTools: false, docker: true },
		});
		expect(runtime.workerTurns.has("entry_turn")).toBe(true);
	});

	it("falls back to codec/default-derived params, state, and disabled capabilities", () => {
		const runtime = buildWorkerRuntimeDefinition({ ...process, runtime: undefined });

		expect(runtime).toMatchObject({
			params: { flag: true },
			state: { attempts: 1 },
			runtime: { developmentTools: false, docker: false },
		});
	});

	it("preserves explicitly supplied undefined params and state", () => {
		const runtime = buildWorkerRuntimeDefinition(process, { params: undefined, state: undefined });
		expect(runtime.params).toBeUndefined();
		expect(runtime.state).toBeUndefined();
		expect(runtime.processId).toBe(process.id);
	});
});

describe("createCatalogWorkerDefinitionResolver", () => {
	it("resolves worker processes from the catalog by process id", async () => {
		const catalog = await buildExtensionCatalogFromModules([
			{
				manifest: { id: "catalog-test", version: "0.1.0" },
				setupCatalog(api) {
					api.registerProcess(baseProcess);
				},
			},
		]);

		const resolve = createCatalogWorkerDefinitionResolver(catalog);
		expect(resolve(baseProcess.id)?.processId).toBe(baseProcess.id);
		expect(resolve("missing")).toBeUndefined();
	});
});

function compileSpecProcess(overrides: Partial<ExtensionProcessDefinition>) {
	return compileProcess({ ...baseProcess, ...overrides });
}

describe("declarative process definitions", () => {
	it("collects server actions, turn outcome handlers, and cleanup hooks", () => {
		const outcomeHandler = vi.fn();
		const cleanupHandler = vi.fn();
		const plan = vi.fn();
		const definition = compileSpecProcess({
			server: {
				actions: [{ id: "retry", label: "Retry", plan }],
				turnOutcomeHandlers: { entry_turn: outcomeHandler },
				cleanupHandlers: [cleanupHandler],
			},
		}).server;

		expect(definition.actions.get("retry")).toEqual({ id: "retry", label: "Retry", plan });
		expect(definition.turnOutcomeHandlers.get("entry_turn")).toEqual([outcomeHandler]);
		expect(definition.cleanupHandlers).toEqual([cleanupHandler]);
	});

	it("requires execute-only actions to opt into side-effect execution", () => {
		expect(() =>
			compileSpecProcess({
				server: {
					actions: [
						{
							id: "send_notification",
							label: "Send notification",
							execute: async () => {},
						},
					],
				},
			}),
		).toThrow(
			"Process action 'send_notification' with execute(...) must set executionMode: \"side_effect\"",
		);
	});

	it("collects explicit side-effect execute-only actions", () => {
		const execute = vi.fn();
		const definition = compileSpecProcess({
			server: {
				actions: [
					{
						id: "send_notification",
						label: "Send notification",
						executionMode: "side_effect",
						execute,
					},
				],
			},
		}).server;

		expect(definition.actions.get("send_notification")?.execute).toBe(execute);
	});

	it.each(["preview", "scheduling"])("rejects an invalid action %s", (key) => {
		const preview = { kind: "fixed_turn", turnId: "   " } as const;
		expect(() =>
			compileSpecProcess({
				server: {
					actions: [
						{
							id: "retry",
							label: "Retry",
							...(key === "preview" ? { preview } : { scheduling: { preview } }),
							plan: async () => {},
						},
					],
				},
			}),
		).toThrow(
			`Process action 'retry' ${key} must declare a non-empty fixed turn id when turnId is not null`,
		);
	});

	it("rejects a server action that duplicates a human action", () => {
		expect(() =>
			compileSpecProcess({
				server: { actions: [{ id: "done", label: "Done", plan: async () => {} }] },
				turns: {
					entry_turn: humanTurn({
						description: "Entry",
						actions: { done: { label: "Finish", acceptanceState: "accepted", complete: true } },
					}),
				},
			}),
		).toThrow("Process action 'done' is already registered");
	});

	it("collects a single leaf outcome definition", () => {
		const capture = vi.fn();
		const definition = compileSpecProcess({
			ui: { leafOutcome: { rendererId: "test:details.leaf_outcome", capture } },
		}).ui;
		expect(definition?.leafOutcome).toEqual({
			rendererId: "test:details.leaf_outcome",
			capture,
		});
	});

	it("rejects invalid leaf outcome definitions and validates capture results", () => {
		expect(() =>
			compileSpecProcess({
				ui: {
					leafOutcome: {
						rendererId: "",
						capture: () => ({ rendererId: "", props: {} }),
					},
				},
			}),
		).toThrow("Leaf outcome definition must declare a non-empty rendererId");

		expect(validateLeafOutcomeCaptureResult({ rendererId: "test:ok", props: {} })).toEqual([]);
		expect(
			validateLeafOutcomeCaptureResult({ rendererId: "test:wrong", props: [] }, "test:expected"),
		).toEqual([
			"Leaf outcome capture result rendererId 'test:wrong' must match 'test:expected'",
			"Leaf outcome capture result props must be an object",
		]);
	});

	it("seeds the core markdown_result tool renderer and collects extension renderers", async () => {
		const extension: LeitwerkExtensionModule = {
			manifest: { id: "tool-renderer-test", version: "0.1.0" },
			setupCatalog(api) {
				api.registerToolRenderer({
					toolName: "publish_review",
					title: "Publish review",
					fields: [
						{
							id: "review",
							label: "Rendered review",
							kind: "markdown",
							source: "arguments",
							path: "reviewMarkdown",
						},
					],
				});
			},
		};

		const catalog = await buildExtensionCatalogFromModules([extension]);
		expect(catalog.toolRenderers.get(MARKDOWN_RESULT_TOOL_NAME)).toMatchObject({
			toolName: MARKDOWN_RESULT_TOOL_NAME,
			fields: [{ kind: "markdown", source: "arguments", path: "markdown" }],
		});
		expect(catalog.toolRenderers.get("publish_review")).toMatchObject({
			toolName: "publish_review",
			fields: [{ kind: "markdown", source: "arguments", path: "reviewMarkdown" }],
		});
	});

	it("rejects invalid or duplicate tool renderers", async () => {
		await expect(
			buildExtensionCatalogFromModules([
				{
					manifest: { id: "tool-renderer-invalid", version: "0.1.0" },
					setupCatalog(api) {
						api.registerToolRenderer({
							toolName: "broken",
							fields: [],
						});
					},
				},
			]),
		).rejects.toThrow("must declare at least one field");

		await expect(
			buildExtensionCatalogFromModules([
				{
					manifest: { id: "tool-renderer-duplicate", version: "0.1.0" },
					setupCatalog(api) {
						api.registerToolRenderer({
							toolName: MARKDOWN_RESULT_TOOL_NAME,
							fields: [
								{
									id: "markdown",
									label: "Markdown",
									kind: "markdown",
									source: "arguments",
									path: "markdown",
								},
							],
						});
					},
				},
			]),
		).rejects.toThrow(`Tool renderer '${MARKDOWN_RESULT_TOOL_NAME}' is already registered`);
	});

	const launcher: ProcessLauncherDefinition = {
		id: "local_repo_ui",
		label: "Local Repo",
		description: "Run against a local repository",
		visibility: "ui",
		ui: {
			card: {},
			launchConfigSchema: {
				id: "local_repo_form",
				title: "Local Repo",
				fields: [{ id: "repoPath", label: "Repo", kind: "text", required: true }],
			},
			resolveLaunchConfig: (input) => ({
				ok: true,
				launchConfig: {
					processId: "test_process",
					params: { repoPath: String(input.repoPath ?? "") },
				},
			}),
		},
	};

	it("resolves launcher input with its registered schema and handler", async () => {
		const { launchers } = compileSpecProcess({ launchers: [launcher] });
		const ui = launchers.get("local_repo_ui")?.ui;
		expect(ui?.launchConfigSchema).toMatchObject({
			id: "local_repo_form",
			fields: [{ id: "repoPath", kind: "text", required: true }],
		});
		expect(await ui?.resolveLaunchConfig({ repoPath: "/tmp/repo" }, {})).toEqual({
			ok: true,
			launchConfig: { processId: "test_process", params: { repoPath: "/tmp/repo" } },
		});
	});

	it("rejects non-UI launcher visibility", () => {
		expect(() =>
			compileSpecProcess({
				launchers: [{ ...launcher, visibility: "watcher" as "ui" }],
			}),
		).toThrow(/unsupported visibility/);
	});

	it("rejects UI launchers without a ui block", () => {
		expect(() =>
			compileSpecProcess({
				launchers: [{ ...launcher, ui: undefined } as never],
			}),
		).toThrow("UI launcher 'local_repo_ui' must define a ui block");
	});

	it("rejects duplicate launcher ids", () => {
		expect(() =>
			compileSpecProcess({
				launchers: [launcher, { ...launcher, label: "Second" }],
			}),
		).toThrow(/Launcher 'local_repo_ui' is already registered/);
	});

	it.each([
		"card",
		"launchConfigSchema",
		"resolveLaunchConfig",
	])("rejects an incomplete UI launcher missing %s at catalog admission", (field) => {
		const ui = { ...launcher.ui, [field]: undefined };
		expect(() => compileSpecProcess({ launchers: [{ ...launcher, ui }] })).toThrow(field);
	});

	const watcher: ProcessWatcherDefinition = {
		id: "fs_repo",
		label: "Filesystem Repo",
		description: "Launch from filesystem events",
		source: testWatcherSource,
		resolveLaunchConfig: () => ({
			processId: "test_process",
			params: { repoPath: "/tmp/repo" },
		}),
	};

	it("resolves watcher events with their registered source and handler", async () => {
		const { watchers } = compileSpecProcess({ watchers: [watcher] });
		const registered = watchers.get("fs_repo");
		expect(registered?.source).toMatchObject({ id: "test_source" });
		expect(await registered?.resolveLaunchConfig({}, {})).toEqual({
			processId: "test_process",
			params: { repoPath: "/tmp/repo" },
		});
	});

	it("rejects duplicate process watcher ids", () => {
		expect(() =>
			compileSpecProcess({
				watchers: [watcher, { ...watcher, label: "Second" }],
			}),
		).toThrow(/Process watcher 'fs_repo' is already registered/);
	});
});

describe("extension catalog test helpers", () => {
	it("builds a catalog directly from modules", async () => {
		const dependency: LeitwerkExtensionModule = {
			manifest: { id: "review", version: "0.1.0" },
			setupCatalog(api) {
				api.provide({ id: "cap:review", cardinality: "single" }, { name: "review" });
			},
		};
		const extension: LeitwerkExtensionModule = {
			manifest: { id: "implement", version: "0.1.0", requires: ["review"] },
			setupCatalog(api) {
				const capability = api.require<{ name: string }>({
					id: "cap:review",
					cardinality: "single",
				});
				if (Array.isArray(capability)) throw new Error("Expected one review capability");
				api.registerProcess({
					...baseProcess,
					id: "implement_process",
					entry: "implement",
					turns: {
						implement: { ...entry, description: capability.name },
						plan_review: humanTurn({
							description: "Review the generated plan",
							actions: {
								approve_plan: {
									label: "Approve plan",
									acceptanceState: "accepted",
									complete: true,
								},
								request_revision: {
									label: "Request revision",
									acceptanceState: "requires_changes",
									to: "implement",
								},
							},
						}),
					},
				});
			},
		};

		const catalog = await buildExtensionCatalogFromModules([extension, dependency]);
		expect(catalog.modules.map((module) => module.module.manifest.id)).toEqual([
			"review",
			"implement",
		]);
		expect(
			catalog.processes.get("implement_process")?.turns.get("implement")?.definition.description,
		).toBe("review");
		expect(
			catalog.processes.get("implement_process")?.turns.get("plan_review")?.definition.kind,
		).toBe("human");
	});

	it("rejects processes whose entry turn is not declared", async () => {
		await expect(
			buildExtensionCatalogFromModules([
				{
					manifest: { id: "invalid-entry-turn", version: "0.1.0" },
					setupCatalog(api) {
						api.registerProcess({ ...baseProcess, entry: "missing_turn" });
					},
				},
			]),
		).rejects.toThrow(/entry turn 'missing_turn' is not declared in turns/i);
	});

	it.each([
		"requiredSemanticMarkdownRefs",
		"optionalSemanticMarkdownRefs",
	] as const)("scopes %s to the process declaring the turn", async (field) => {
		const refs = ["plan", "review"] as const;
		const catalog = await buildExtensionCatalogFromModules([
			{
				manifest: { id: "semantic-markdown", version: "1" },
				setupCatalog(api) {
					for (const ref of refs) {
						api.registerProcess({
							...baseProcess,
							id: ref,
							turns: { entry_turn: { ...entry, [field]: [ref] } },
						});
					}
				},
			},
		]);
		for (const ref of refs) {
			expect(catalog.processes.get(ref)?.turns.get("entry_turn")?.definition).toMatchObject({
				[field]: [ref],
			});
		}
	});
});

describe("extension host setup", () => {
	it("awaits server setup hooks in catalog dependency order", async () => {
		const calls: string[] = [];
		const dependency: LeitwerkExtensionModule = {
			manifest: { id: "ticket", version: "0.1.0" },
			async setupServer() {
				await Promise.resolve();
				calls.push("ticket");
			},
		};
		const extension: LeitwerkExtensionModule = {
			manifest: { id: "implement", version: "0.1.0", requires: ["ticket"] },
			async setupServer() {
				calls.push("implement");
			},
		};
		const catalog = await buildExtensionCatalogFromModules([extension, dependency]);

		const capabilities = createCapabilityAccessor();
		await setupServerExtensions(catalog, {
			events: createEventBus(),
			provide: capabilities.provide,
			get: capabilities.get,
			require: capabilities.require,
			tool() {},
			onStart() {},
			onStop() {},
		});
		expect(calls).toEqual(["ticket", "implement"]);
	});

	it("runs worker setup hooks with a shared event bus", async () => {
		const seen: unknown[] = [];
		const extension: LeitwerkExtensionModule = {
			manifest: { id: "review", version: "0.1.0" },
			setupWorker(api) {
				api.events.on("worker.ready", (payload) => {
					seen.push(payload);
				});
			},
		};
		const catalog = await buildExtensionCatalogFromModules([extension]);
		const events = createEventBus();

		const capabilities = createCapabilityAccessor();
		await setupWorkerExtensions(catalog, {
			events,
			get: capabilities.get,
			require: capabilities.require,
		});
		events.emit("worker.ready", { instanceId: "ag1" });

		expect(seen).toEqual([{ instanceId: "ag1" }]);
	});
});
