import type { IntegrationToolExecutionContext } from "@leitwerk-dev/process-sdk";
import { createInMemoryExternalWriteLog } from "@leitwerk-dev/test-support";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
	createIntegrationToolRequestService,
	IntegrationToolRegistry,
	validateTicketCreationReceipt,
} from "./integration-tool-registry.js";
import type { ToolApprovalDecision } from "./tool-approval-gate.js";

const ticketProcess = {
	processId: "ticket_creation_process",
	startTurnId: "create_ticket",
} as const;

function pendingTicketRequest() {
	const registry = new IntegrationToolRegistry(createInMemoryExternalWriteLog());
	const destination = Promise.withResolvers<{
		summary: { id: string; displayName: string };
		data: Record<string, unknown>;
	}>();
	const approval = Promise.withResolvers<ToolApprovalDecision>();
	const review = vi.fn(() => approval.promise);
	const execute = vi.fn(async (_ctx: IntegrationToolExecutionContext) => ({
		externalId: "1",
		url: "https://tracker.test/1",
	}));
	const resolve = vi.fn(() => destination.promise);
	registry.register({
		name: "tracker_create",
		description: "Create tracker item",
		parameters: { type: "object" },
		capability: {
			kind: "ticket_creation",
			displayName: "Tracker",
			...ticketProcess,
			destinations: {
				list: async () => ({ destinations: [] }),
				resolve,
				validate: async () => undefined,
			},
		},
		execute,
	});
	const process = {
		id: "instance-1",
		processId: ticketProcess.processId,
		selectedTurnId: ticketProcess.startTurnId,
		currentExecution: { kind: "worker_start", id: "start-1" },
		paramsJson: JSON.stringify({
			initiatingActor: { id: "operator", kind: "user", provider: null },
		}),
	};
	const turn = {
		id: "turn-1",
		instanceId: process.id,
		turnId: process.selectedTurnId,
		status: "running",
	};
	const update = vi.fn();
	const reportProgress = vi.fn();
	const service = createIntegrationToolRequestService({
		registry,
		reportProgress,
		repos: {
			processes: { getById: () => process, update },
			turnRecords: { getById: () => turn },
			turnStarts: {
				getById: (id: string) =>
					id === "start-1" ? { state: { kind: "accepted", turnRecordId: turn.id } } : null,
			},
			projects: { listByInstance: () => [] },
		} as never,
		processActionRegistry: {
			getTurnDefinition: () => ({ kind: "llm", integrationTools: ["tracker_create"] }),
			resolveContextData: () => ({ params: {}, state: {} }),
		},
		toolApprovalGate: {
			review,
			cancelTurn: () => {
				approval.resolve({ kind: "declined" });
				return 0;
			},
		} as never,
	});
	const payload = {
		turnRecordId: turn.id,
		toolCallId: "call-1",
		toolName: "tracker_create",
		args: { destinationId: "repo" },
	};
	return {
		registry,
		service,
		payload,
		process,
		turn,
		destination,
		approval,
		review,
		execute,
		resolve,
		update,
		reportProgress,
	};
}

describe("ticket request lifetime", () => {
	it.each([
		"cancelled",
		"stale",
		"finished",
	] as const)("reports current activity but ignores updates after the attempt becomes %s", async (reason) => {
		const fixture = pendingTicketRequest();
		const entered = Promise.withResolvers<IntegrationToolExecutionContext>();
		const finish = Promise.withResolvers<void>();
		const report = { title: "Ticket publication", summary: "Creating ticket 1 of 2", steps: [] };
		fixture.execute.mockImplementation(async (ctx) => {
			ctx.reportProgress(report);
			entered.resolve(ctx);
			await finish.promise;
			ctx.reportProgress({ ...report, summary: "Late activity" });
			return { externalId: "1", url: "https://tracker.test/1" };
		});
		const pending = fixture.service.handle(fixture.process.id, fixture.payload);
		fixture.destination.resolve({ summary: { id: "repo", displayName: "Repository" }, data: {} });
		fixture.approval.resolve({ kind: "accepted" });
		await entered.promise;
		expect(fixture.reportProgress).toHaveBeenCalledExactlyOnceWith({
			instanceId: fixture.process.id,
			turnRecordId: fixture.turn.id,
			report,
		});
		if (reason === "cancelled") fixture.service.cancel(fixture.process.id, fixture.payload);
		else if (reason === "stale") fixture.process.currentExecution.id = "replacement-start";
		else fixture.turn.status = "succeeded";
		// The retained reporter must also stop working after the tool has returned.
		finish.resolve();
		await expect(pending).resolves.toMatchObject({ ok: false });
		const ctx = await entered.promise;
		ctx.reportProgress(report);
		expect(fixture.reportProgress).toHaveBeenCalledTimes(1);
	});

	it("shares destination preparation and approval across reconnect replays", async () => {
		const fixture = pendingTicketRequest();
		const first = fixture.service.handle(fixture.process.id, fixture.payload);
		const replay = fixture.service.handle(fixture.process.id, fixture.payload);
		expect(replay).toBe(first);
		fixture.destination.resolve({ summary: { id: "repo", displayName: "Repository" }, data: {} });
		fixture.approval.resolve({ kind: "accepted" });
		await expect(Promise.all([first, replay])).resolves.toMatchObject([{ ok: true }, { ok: true }]);
		expect(fixture.resolve).toHaveBeenCalledTimes(1);
		expect(fixture.review).toHaveBeenCalledTimes(1);
		expect(fixture.execute).toHaveBeenCalledTimes(1);
	});

	it.each([
		"cancelled",
		"stale",
	] as const)("does not open approval after preparation becomes %s", async (reason) => {
		const fixture = pendingTicketRequest();
		const result = fixture.service.handle(fixture.process.id, fixture.payload);
		if (reason === "cancelled")
			expect(fixture.service.cancel(fixture.process.id, fixture.payload)).toBe(true);
		else fixture.turn.status = "failed";
		fixture.destination.resolve({ summary: { id: "repo", displayName: "Repository" }, data: {} });
		await expect(result).resolves.toMatchObject({
			ok: false,
			error: expect.stringContaining(reason),
		});
		expect(fixture.review).not.toHaveBeenCalled();
		expect(fixture.execute).not.toHaveBeenCalled();
		expect(fixture.update).not.toHaveBeenCalled();
	});

	it("rechecks the turn after operator approval", async () => {
		const fixture = pendingTicketRequest();
		const result = fixture.service.handle(fixture.process.id, fixture.payload);
		fixture.destination.resolve({ summary: { id: "repo", displayName: "Repository" }, data: {} });
		await vi.waitFor(() => expect(fixture.review).toHaveBeenCalledTimes(1));
		fixture.turn.status = "failed";
		fixture.approval.resolve({ kind: "accepted" });
		await expect(result).resolves.toMatchObject({
			ok: false,
			error: expect.stringContaining("stale"),
		});
		expect(fixture.execute).not.toHaveBeenCalled();
	});
});

function registerEcho(
	registry: IntegrationToolRegistry,
	execute = vi.fn(async (_ctx, args) => args),
) {
	registry.register({
		name: "provider_echo",
		description: "Echo provider arguments",
		parameters: { type: "object" },
		execute,
	});
	return execute;
}

describe("IntegrationToolRegistry", () => {
	it("validates declarations and rejects duplicate names", () => {
		const registry = new IntegrationToolRegistry(createInMemoryExternalWriteLog());
		registerEcho(registry);
		expect(registry.declarations(["provider_echo"])).toEqual([
			{
				name: "provider_echo",
				executionMode: "sequential",
				description: "Echo provider arguments",
				parameters: { type: "object" },
			},
		]);
		expect(() => registerEcho(registry)).toThrow(/Duplicate/);
		expect(() =>
			registry.register({
				name: "Bad-Name",
				description: "bad",
				parameters: {},
				execute: async () => ({}),
			}),
		).toThrow(/must match/);
		expect(() =>
			registry.register({
				name: " provider_echo ",
				description: "bad",
				parameters: {},
				execute: async () => ({}),
			}),
		).toThrow(/must match/);
		expect(() =>
			registry.register({
				name: "bash",
				description: "Shadow a built-in",
				parameters: {},
				execute: async () => ({}),
			}),
		).toThrow(/reserved/);
	});

	it("discovers only validated ticket capabilities", () => {
		const registry = new IntegrationToolRegistry(createInMemoryExternalWriteLog());
		registerEcho(registry);
		registry.register({
			name: "tracker_create",
			description: "Create tracker item",
			parameters: { type: "object", properties: { fields: { type: "object" } } },
			capability: {
				kind: "ticket_creation",
				displayName: "Tracker",
				...ticketProcess,
				titlePath: "/fields/summary",
			},
			execute: async () => ({ externalId: "ABC-1", url: "https://tracker.test/ABC-1" }),
		});

		expect(registry.ticketCatalog()).toHaveLength(1);
		expect(registry.resolveTicketTool("tracker_create").capability.displayName).toBe("Tracker");
		expect(() =>
			registry.register({
				name: "broken_ticket",
				description: "Broken",
				parameters: {},
				capability: {
					kind: "ticket_creation",
					displayName: "Broken",
					...ticketProcess,
					titlePath: "/bad~2path",
				},
				execute: async () => ({}),
			}),
		).toThrow(/JSON Pointer/);
	});

	it("resolves and validates adapter-owned ticket destinations", async () => {
		const registry = new IntegrationToolRegistry(createInMemoryExternalWriteLog());
		const validate = vi.fn(async () => undefined);
		const list = vi.fn(async () => ({
			destinations: [{ id: "repo-1", displayName: "team/repo" }],
			warnings: ["one profile is unavailable"],
		}));
		const resolve = vi.fn(async () => ({
			summary: { id: "repo-1", displayName: "team/repo" },
			data: { repositoryId: 1 },
		}));
		registry.register({
			name: "tracker_create",
			description: "Create tracker item",
			parameters: { type: "object" },
			capability: {
				kind: "ticket_creation",
				displayName: "Tracker",
				...ticketProcess,
				destinations: {
					list,
					resolve,
					validate,
				},
			},
			execute: async () => ({ externalId: "1", url: "https://tracker.test/1" }),
		});
		const actor = { id: "alice", kind: "user" as const, provider: "oidc" };
		expect(await registry.listTicketDestinations("tracker_create", actor)).toEqual({
			destinations: [{ id: "repo-1", displayName: "team/repo" }],
			warnings: ["one profile is unavailable"],
		});
		const snapshot = await registry.resolveTicketDestination("tracker_create", "repo-1", actor);
		await expect(registry.validateTicketDestination("tracker_create", snapshot)).resolves.toEqual(
			snapshot,
		);
		expect(validate).toHaveBeenCalledWith(snapshot);
		expect(list).toHaveBeenCalledWith({ actor });
		expect(resolve).toHaveBeenCalledWith({ actor, destinationId: "repo-1" });
	});

	it("adds deferred destination choices to child-process tool declarations", () => {
		const registry = new IntegrationToolRegistry(createInMemoryExternalWriteLog());
		registry.register({
			name: "tracker_create",
			description: "Create tracker item",
			parameters: {
				type: "object",
				properties: { title: { type: "string" } },
				required: ["title"],
			},
			capability: {
				kind: "ticket_creation",
				displayName: "Tracker",
				...ticketProcess,
				destinations: {
					list: async () => ({ destinations: [] }),
					resolve: async () => ({ summary: { id: "", displayName: "" }, data: {} }),
					validate: async () => undefined,
				},
			},
			execute: async () => ({ externalId: "1", url: "https://tracker.test/1" }),
		});

		const [declaration] = registry.declarations(["tracker_create"], {
			paramsJson: JSON.stringify({
				ticketDestinations: [{ id: "repo-1", displayName: "team/repo", group: "Tracker" }],
			}),
		});
		expect(declaration?.parameters).toMatchObject({
			required: ["title", "destinationId"],
			properties: {
				destinationId: {
					type: "string",
					oneOf: [{ const: "repo-1", title: "team/repo — Tracker" }],
				},
			},
		});
	});

	it("validates standard ticket receipts", () => {
		expect(
			validateTicketCreationReceipt({ externalId: " ABC-1 ", url: "https://tracker.test/ABC-1" }),
		).toMatchObject({ externalId: "ABC-1", url: "https://tracker.test/ABC-1" });
		expect(() => validateTicketCreationReceipt("created ABC-1")).toThrow(/receipt object/);
		expect(() =>
			validateTicketCreationReceipt({ externalId: "ABC-1", url: "javascript:x" }),
		).toThrow(/http or https/);
	});

	it("coalesces only concurrent executions by stable idempotency key", async () => {
		const registry = new IntegrationToolRegistry(createInMemoryExternalWriteLog());
		const { promise: gate, resolve: release } = Promise.withResolvers<void>();
		const execute = registerEcho(
			registry,
			vi.fn(async (_ctx, args) => {
				await gate;
				return args;
			}),
		);
		const context = {
			process: { id: "process" },
			idempotencyKey: "process:turn:call:provider_echo",
		} as never;

		const first = registry.execute("provider_echo", { value: 1 }, context);
		const replay = registry.execute("provider_echo", { value: 1 }, context);
		release();

		await expect(first).resolves.toEqual({ value: 1 });
		await expect(replay).resolves.toEqual({ value: 1 });
		await expect(registry.execute("provider_echo", { value: 2 }, context)).resolves.toEqual({
			value: 2,
		});
		expect(execute).toHaveBeenCalledTimes(2);
	});

	it("aborts the server execution identified by a worker cancellation", async () => {
		const registry = new IntegrationToolRegistry(createInMemoryExternalWriteLog());
		const execute = registerEcho(
			registry,
			vi.fn(
				async (ctx) =>
					await new Promise((_, reject) => {
						ctx.signal.addEventListener(
							"abort",
							() => reject(new Error("provider request aborted")),
							{ once: true },
						);
					}),
			),
		);
		const idempotencyKey = "process:turn:call:provider_echo";
		const pending = registry.execute("provider_echo", {}, {
			process: { id: "process" },
			idempotencyKey,
		} as never);
		void pending.catch(() => undefined);
		onTestFinished(async () => {
			registry.cancel(idempotencyKey);
			await Promise.allSettled([pending]);
		});
		await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());

		expect(registry.cancel(idempotencyKey)).toBe(true);
		await expect(pending).rejects.toThrow("provider request aborted");
		expect(execute.mock.calls[0]?.[0].signal.aborted).toBe(true);
		expect(registry.cancel(idempotencyKey)).toBe(false);
	});
});

describe("integration tool request service", () => {
	it.each([
		"llm",
		"automatic",
	] as const)("authorizes the active %s turn and resolves an optional project", async (turnKind) => {
		const registry = new IntegrationToolRegistry(createInMemoryExternalWriteLog());
		const execute = registerEcho(registry);
		const process = {
			id: "instance-1",
			processId: "process-type",
			selectedTurnId: "repair",
			currentExecution: { kind: "worker_start", id: "turn-start-1" },
		};
		const turn = {
			id: "turn-record-1",
			instanceId: "instance-1",
			turnId: "repair",
			status: "running",
		};
		const project = { key: "repo" };
		const service = createIntegrationToolRequestService({
			registry,
			repos: {
				processes: { getById: () => process },
				turnRecords: { getById: () => turn },
				turnStarts: {
					getById: () => ({ state: { kind: "accepted", turnRecordId: "turn-record-1" } }),
				},
				projects: { listByInstance: () => [project] },
			} as never,
			processActionRegistry: {
				getTurnDefinition: () => ({ kind: turnKind, integrationTools: ["provider_echo"] }),
				resolveContextData: () => ({ params: {}, state: {} }),
			},
		});

		const result = await service.handle("instance-1", {
			turnRecordId: "turn-record-1",
			toolCallId: "tool-call-1",
			toolName: "provider_echo",
			args: { projectKey: "repo", value: 2 },
		});

		expect(result).toMatchObject({ ok: true, result: { projectKey: "repo", value: 2 } });
		expect(execute.mock.calls[0]?.[0]).toMatchObject({
			process,
			turn,
			project,
			idempotencyKey: "instance-1:turn-record-1:tool-call-1:provider_echo",
		});
		execute.mockClear();
		const invalid = await service.handle("instance-1", {
			turnRecordId: "turn-record-1",
			toolCallId: "invalid-project",
			toolName: "provider_echo",
			args: { projectKey: "APP", value: 3 },
		});
		expect(invalid).toMatchObject({
			ok: false,
			error: "Unknown process project 'APP'. Available project keys: repo",
		});
		expect(execute).not.toHaveBeenCalled();
	});

	it("rejects a stale selected-turn call before execution", async () => {
		const registry = new IntegrationToolRegistry(createInMemoryExternalWriteLog());
		const execute = registerEcho(registry);
		const base = {
			registry,
			repos: {
				processes: {
					getById: () => ({
						id: "instance-1",
						processId: "process-type",
						selectedTurnId: "other",
						currentExecution: { kind: "worker_start", id: "turn-start-1" },
					}),
				},
				turnStarts: {
					getById: () => ({ state: { kind: "accepted", turnRecordId: "turn-record-1" } }),
				},
				turnRecords: {
					getById: () => ({
						id: "turn-record-1",
						instanceId: "instance-1",
						turnId: "repair",
						status: "running",
					}),
				},
				projects: { listByInstance: () => [{ key: "repo" }] },
			} as never,
			processActionRegistry: {
				getTurnDefinition: () => ({ kind: "llm", integrationTools: [] }),
				resolveContextData: () => ({ params: {}, state: {} }),
			},
		};
		const payload = {
			turnRecordId: "turn-record-1",
			toolCallId: "call",
			toolName: "provider_echo",
			args: {},
		};

		await expect(
			createIntegrationToolRequestService(base).handle("instance-1", payload),
		).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/stale/) });
		expect(execute).not.toHaveBeenCalled();
	});

	it("rejects a running record from an older attempt of the selected turn", async () => {
		const registry = new IntegrationToolRegistry(createInMemoryExternalWriteLog());
		const execute = registerEcho(registry);
		const service = createIntegrationToolRequestService({
			registry,
			repos: {
				processes: {
					getById: () => ({
						id: "instance-1",
						processId: "process-type",
						selectedTurnId: "repair",
						currentExecution: { kind: "worker_start", id: "turn-start-current" },
					}),
				},
				turnRecords: {
					getById: () => ({
						id: "turn-record-stale",
						instanceId: "instance-1",
						turnId: "repair",
						status: "running",
					}),
				},
				turnStarts: {
					getById: () => ({ state: { kind: "accepted", turnRecordId: "turn-record-current" } }),
				},
				projects: { listByInstance: () => [] },
			} as never,
			processActionRegistry: {
				getTurnDefinition: () => ({ kind: "llm", integrationTools: ["provider_echo"] }),
			},
		});

		await expect(
			service.handle("instance-1", {
				turnRecordId: "turn-record-stale",
				toolCallId: "call",
				toolName: "provider_echo",
				args: {},
			}),
		).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/stale turn record/) });
		expect(execute).not.toHaveBeenCalled();
	});
});

it("validates ticket process composition after tool registration", () => {
	const { registry } = pendingTicketRequest();
	expect(() => registry.validateTicketProcesses(new Map())).toThrow("ticket_creation_process");
	expect(() =>
		registry.validateTicketProcesses(
			new Map([[ticketProcess.processId, { turns: new Map([["wrong", {}]]) }]]),
		),
	).toThrow("create_ticket");
	expect(() =>
		registry.validateTicketProcesses(
			new Map([[ticketProcess.processId, { turns: new Map([[ticketProcess.startTurnId, {}]]) }]]),
		),
	).not.toThrow();
	expect(() =>
		new IntegrationToolRegistry(createInMemoryExternalWriteLog()).validateTicketProcesses(
			new Map(),
		),
	).not.toThrow();
});

it("binds write receipts to the server's process and keeps replay storage out of tool access", async () => {
	const writes = createInMemoryExternalWriteLog();
	const registry = new IntegrationToolRegistry(writes);
	let executions = 0;
	let remote: { id: number } | null = null;
	registry.register({
		name: "test_write",
		description: "Write once",
		parameters: { type: "object" },
		execute: async (ctx) => {
			expect(Object.keys(ctx.externalWrites)).toEqual(["ensure", "logOnly"]);
			return ctx.externalWrites.ensure(
				{ writeType: "test", dedupKey: "write-1" },
				{
					reconcile: async () => remote,
					execute: async () => {
						executions++;
						remote = { id: 1 };
						return remote;
					},
					toMetadata: (value) => ({ remoteId: value.id }),
				},
			);
		},
	});
	const ctx = {
		process: { id: "owner" },
		projects: [],
		project: null,
		turn: {},
		idempotencyKey: "request-1",
	} as Parameters<IntegrationToolRegistry["execute"]>[2];
	expect(await registry.execute("test_write", {}, ctx)).toMatchObject({ id: 1 });
	expect(await registry.execute("test_write", {}, { ...ctx, idempotencyKey: "request-2" })).toEqual(
		{ id: 1 },
	);
	expect(executions).toBe(1);
	expect(writes.records).toMatchObject([{ instanceId: "owner", dedupKey: "write-1" }]);
});

it("defaults integration tool executionMode to sequential, preserves parallel opt-in, and reserves codemode", () => {
	const registry = new IntegrationToolRegistry(createInMemoryExternalWriteLog());
	registry.register({
		name: "default_tool",
		description: "Defaults to sequential",
		parameters: { type: "object" },
		execute: async () => ({ ok: true }),
	});
	registry.register({
		name: "parallel_read_tool",
		description: "Explicitly parallel read",
		executionMode: "parallel",
		parameters: { type: "object" },
		execute: async () => ({ ok: true }),
	});
	expect(registry.declarations(["default_tool", "parallel_read_tool"])).toMatchObject([
		{ name: "default_tool", executionMode: "sequential" },
		{ name: "parallel_read_tool", executionMode: "parallel" },
	]);
	expect(() =>
		registry.register({
			name: "invalid_mode_tool",
			description: "Invalid mode",
			executionMode: "concurrent" as never,
			parameters: { type: "object" },
			execute: async () => ({ ok: true }),
		}),
	).toThrow("executionMode must be 'sequential' or 'parallel'");
	expect(() =>
		registry.register({
			name: "codemode",
			description: "Reserved name",
			parameters: { type: "object" },
			execute: async () => ({ ok: true }),
		}),
	).toThrow("reserved tool name");
});
