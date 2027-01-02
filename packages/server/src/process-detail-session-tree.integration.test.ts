import { mkdir, mkdtemp, readFile, rm, writeFile as writeRawFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildExtensionCatalogFromModules } from "@leitwerk-dev/extension-runtime/testing";
import {
	defineProcess,
	emptyParamsCodec,
	humanTurn,
	type LeitwerkExtensionModule,
	llmTurn,
	type StructuralProcessState,
} from "@leitwerk-dev/process-sdk";
import { serializeFutureLaunchPayload } from "@leitwerk-dev/protocol";
import type {
	ProcessSidebarInstancesResponseBody,
	ProcessSidebarSummaryResponseBody,
} from "@leitwerk-dev/protocol/http-contracts";
import {
	createIntegrationHarness,
	type IntegrationHarness,
} from "@leitwerk-dev/test-support/integration";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { createAllRepos } from "./db/repositories.js";
import { createFileBackedProcessSessionSnapshotStore } from "./process-session-store.js";
import { createProjectedSessionSnapshotStore } from "./session-summary-projection.js";
import { createAcceptedLlmTurn } from "./test-helpers/accepted-turn-start.js";
import { createTestTurnStart } from "./test-helpers/process-model-fixtures.js";
import {
	createStructuralProcessState,
	createStructuralStateJson,
	structuralProcessStateCodec,
} from "./test-helpers/structural-process-fixtures.js";

const detailProcess = defineProcess<Record<string, never>, StructuralProcessState>({
	id: "process_detail_session_tree_test",
	displayName: "Process Detail Session Tree Test",
	entry: "detail",
	turns: {
		detail: humanTurn({
			description: "Detail",
			actions: { noop: { label: "No-op", acceptanceState: "accepted", complete: true } },
		}),
		implement: llmTurn({
			description: "Implement",
			branchType: "primary",
			context: "fresh",
			availableTools: [],
			prompt: async () => "Implement",
			turnEnd: { outcome: "done", params: {}, complete: true },
		}),
	},
	paramsCodec: emptyParamsCodec,
	stateCodec: structuralProcessStateCodec,
	initialState() {
		return createStructuralProcessState();
	},
	launchers: [
		{
			id: "process_detail_session_tree_test.ui",
			label: "Session Tree Launcher",
			description: "Launch the process detail session tree test",
			visibility: "ui",
			ui: {
				card: { title: "Session Tree Card" },
				launchConfigSchema: { id: "session-tree", title: "Session Tree", fields: [] },
				resolveLaunchConfig: () => ({
					ok: true,
					launchConfig: { processId: "process_detail_session_tree_test", params: {} },
				}),
			},
		},
	],
});

const detailExtension: LeitwerkExtensionModule = {
	manifest: { id: "process-detail-session-tree-test", version: "0.1.0" },
	setupCatalog(api) {
		api.registerProcess(detailProcess);
		for (const id of ["sidebar_detail_process", "alternate_detail_process"]) {
			api.registerProcess(
				defineProcess({
					id,
					displayName: "Process Detail Session Tree Test",
					entry: "detail",
					turns: {
						detail: humanTurn({
							description: "Detail",
							actions: { noop: { label: "No-op", acceptanceState: "accepted", complete: true } },
						}),
					},
					paramsCodec: emptyParamsCodec,
					stateCodec: structuralProcessStateCodec,
					initialState: createStructuralProcessState,
				}),
			);
		}
	},
};

let harness: IntegrationHarness;
let tempRoot = "";
async function writeFile(file: string, content: string, encoding?: "utf8") {
	await writeRawFile(file, content, encoding);
	if (file.endsWith(".jsonl")) {
		const store = createProjectedSessionSnapshotStore(
			createFileBackedProcessSessionSnapshotStore(harness.config.storage.tree_files_dir),
			createAllRepos(harness.ctx.db),
		);
		await store.writeSnapshotFile(path.basename(file, ".jsonl"), file);
	}
}

type TestBrowseItem = Record<string, unknown> & {
	id?: string;
	instanceId?: string;
	initialPromptPreview?: string;
};

function browseItems(body: { items: Array<{ kind: string; item: TestBrowseItem }> }, kind: string) {
	return body.items.flatMap((entry) => (entry.kind === kind ? [entry.item] : []));
}

function createAcceptedLlmTurnRecord(input: {
	instanceId: string;
	id: string;
	turnId: string;
	status: "running" | "succeeded" | "failed";
	current?: boolean;
	forkPiEntryId?: string | null;
	resultPiEntryId?: string | null;
	startedAt: string;
	endedAt?: string;
	turnResultMarkdown?: string;
	errorSummary?: string;
}) {
	const { current = false, ...record } = input;
	return createAcceptedLlmTurn(
		harness.ctx,
		{ ...record, turnType: "llm", pathType: "primary", forkPiEntryId: input.forkPiEntryId ?? null },
		{ current },
	);
}

beforeAll(async () => {
	tempRoot = await mkdtemp(path.join(tmpdir(), "leitwerk-process-detail-session-tree-"));
	harness = await createIntegrationHarness({
		extensionCatalog: buildExtensionCatalogFromModules([detailExtension]),
		inProcessWorkers: false,
		configOverride(config) {
			config.storage.tree_files_dir = path.join(tempRoot, "trees");
			config.storage.process_workspaces_dir = path.join(tempRoot, "workspaces");
		},
	});
});

afterAll(async () => {
	try {
		await harness?.close();
	} finally {
		await rm(tempRoot, { recursive: true, force: true });
	}
});

describe("process detail HTTP route", () => {
	it("includes a redacted conversation tree in the process UI snapshot", async () => {
		const process = harness.ctx.deps.processes.create({
			processId: "process_detail_session_tree_test",
			stateJson: createStructuralStateJson(),
		});
		await mkdir(harness.config.storage.tree_files_dir, { recursive: true });
		await writeFile(
			path.join(harness.config.storage.tree_files_dir, `${process.id}.jsonl`),
			[
				{ type: "session", version: 3, id: "session", timestamp: "0", cwd: "/tmp" },
				{
					type: "message",
					id: "a",
					parentId: null,
					timestamp: "1",
					message: { role: "user", content: "private" },
				},
				{
					type: "message",
					id: "b",
					parentId: "a",
					timestamp: "2",
					message: { role: "assistant", content: "secret" },
				},
				{
					type: "message",
					id: "c",
					parentId: "a",
					timestamp: "3",
					message: { role: "toolResult", toolName: "read", content: "hidden" },
				},
				{
					type: "label",
					id: "label",
					parentId: "b",
					timestamp: "4",
					targetId: "b",
					label: "review",
				},
				{
					type: "custom",
					id: "orphan",
					parentId: "missing",
					timestamp: "5",
					customType: "private-diagnostic",
				},
			]
				.map((entry) => JSON.stringify(entry))
				.join("\n"),
		);

		createAcceptedLlmTurnRecord({
			instanceId: process.id,
			id: "turn-plan",
			turnId: "plan",
			status: "succeeded",
			startedAt: "2025-01-01T00:00:00.000Z",
			endedAt: "2025-01-01T00:01:00.000Z",
			resultPiEntryId: "b",
			turnResultMarkdown: "private turn result",
		});
		createAcceptedLlmTurnRecord({
			instanceId: process.id,
			id: "turn-implement",
			turnId: "implement",
			status: "running",
			startedAt: "2025-01-01T00:02:00.000Z",
			forkPiEntryId: "b",
		});

		const response = await fetch(`${harness.address}/api/processes/${process.id}/ui-snapshot`);
		expect(response.status).toBe(200);
		const { instanceTree } = await response.json();
		expect(instanceTree).toMatchObject({ currentLeafId: "turn-implement" });
		expect(instanceTree.nodes).toEqual([
			expect.objectContaining({
				id: "turn-plan",
				parentId: null,
				resultState: "succeeded",
			}),
			expect.objectContaining({
				id: "turn-implement",
				parentId: "turn-plan",
				resultState: "pending",
			}),
		]);
		expect(JSON.stringify(instanceTree)).not.toMatch(/private|secret|hidden|diagnostic|toolResult/);
		const url = `${harness.address}/api/processes/${process.id}`;
		const map = await fetch(`${url}/context-map`);
		expect(await map.json()).toEqual(instanceTree);
		const page = await fetch(`${url}/history?beforeTurnRecordId=turn-implement`);
		expect(await page.json()).toMatchObject({
			timeline: { turns: [{ id: "turn-plan" }], history: { beforeTurnRecordId: null } },
		});
		expect((await fetch(`${url}/history`)).status).toBe(400);
		expect((await fetch(`${url}/history?beforeTurnRecordId=missing`)).status).toBe(404);
	});

	it("bounds the sidebar overview and exposes paginated server-side browse/search", async () => {
		const created = Array.from({ length: 105 }, (_, index) =>
			harness.ctx.deps.processes.create({
				processId: "process_detail_session_tree_test",
				lifecycleStatus: "active",
				selectedTurnId: "implement",
				title: `Globally sorted ${String(104 - index).padStart(3, "0")}`,
				paramsJson: JSON.stringify({ prompt: `bounded-overview-${index}` }),
				stateJson: createStructuralStateJson(),
			}),
		);
		onTestFinished(() => {
			for (const process of created) harness.ctx.deps.processes.delete(process.id);
		});
		const scheduledAction = harness.ctx.deps.futureExecutions.create({
			kind: "action",
			scheduleKind: "once",
			processId: "process_detail_session_tree_test",
			instanceId: created[0]?.id,
			actionId: "retry",
			payloadJson: "{}",
			nextRunAt: "2026-12-01T00:00:00.000Z",
		});
		const projectBatchSpy = vi.spyOn(harness.ctx.deps.projects, "listByInstances");
		onTestFinished(() => projectBatchSpy.mockRestore());
		const projectNPlusOneSpy = vi.spyOn(harness.ctx.deps.projects, "listByInstance");
		onTestFinished(() => projectNPlusOneSpy.mockRestore());
		const processWindowSpy = vi.spyOn(harness.ctx.deps.processes, "listOverviewWindow");
		onTestFinished(() => processWindowSpy.mockRestore());

		const overviewResponse = await fetch(`${harness.address}/api/processes/overview`);
		const overview = await overviewResponse.json();
		expect(overviewResponse.status).toBe(200);
		expect(overview.processes).toHaveLength(100);
		expect(overview.futureExecutions).toEqual([]);
		expect(overview.truncated).toBe(true);
		expect(projectBatchSpy).toHaveBeenCalledTimes(1);
		expect(projectNPlusOneSpy).not.toHaveBeenCalled();

		const browseResponse = await fetch(
			`${harness.address}/api/processes/browse?limit=20&query=bounded-overview-104`,
		);
		const browse = await browseResponse.json();
		expect(browseResponse.status).toBe(200);
		expect(browseItems(browse, "process").map((item) => item.instanceId)).toEqual([
			created[104]?.id,
		]);
		expect(browse.pagination).toMatchObject({
			limit: 20,
			offset: 0,
			total: 1,
			processTotal: 1,
			futureExecutionTotal: 0,
			hasMore: false,
		});
		expect(browseItems(browse, "future")).toEqual([]);

		const sortedFirstPage = await (
			await fetch(
				`${harness.address}/api/processes/browse?limit=5&query=bounded-overview&sortKey=title&sortDirection=asc`,
			)
		).json();
		const sortedLastPage = await (
			await fetch(
				`${harness.address}/api/processes/browse?limit=5&offset=100&query=bounded-overview&sortKey=title&sortDirection=asc`,
			)
		).json();
		expect(browseItems(sortedFirstPage, "process").map((item) => item.instanceId)).toEqual(
			created
				.slice(100)
				.reverse()
				.map((process) => process.id),
		);
		expect(browseItems(sortedLastPage, "process").map((item) => item.instanceId)).toEqual(
			created
				.slice(0, 5)
				.reverse()
				.map((process) => process.id),
		);
		expect(sortedLastPage.pagination).toMatchObject({ offset: 100, total: 105, hasMore: false });
		expect(processWindowSpy).toHaveBeenCalledWith(
			expect.objectContaining({
				limit: 5,
				offset: 100,
				sortKey: "title",
				sortDirection: "asc",
			}),
		);
		const firstPageIds = new Set(
			browseItems(sortedFirstPage, "process").map((item) => item.instanceId),
		);
		expect(
			projectBatchSpy.mock.calls.some(
				([instanceIds]) =>
					instanceIds.length === 5 && instanceIds.every((id) => firstPageIds.has(id)),
			),
		).toBe(true);

		const externalIdFallback = harness.ctx.deps.processes.create({
			processId: "process_detail_session_tree_test",
			externalId: "VISIBLE-EXTERNAL-FALLBACK",
			stateJson: createStructuralStateJson(),
		});
		const instanceIdFallback = harness.ctx.deps.processes.create({
			processId: "process_detail_session_tree_test",
			stateJson: createStructuralStateJson(),
		});
		for (const [visibleFallback, expectedId] of [
			["VISIBLE-EXTERNAL-FALLBACK", externalIdFallback.id],
			[instanceIdFallback.id, instanceIdFallback.id],
		]) {
			const response = await (
				await fetch(`${harness.address}/api/processes/browse?query=${visibleFallback}`)
			).json();
			expect(browseItems(response, "process").map((item) => item.instanceId)).toEqual([expectedId]);
		}

		const scheduledLaunch = harness.ctx.deps.futureExecutions.create({
			kind: "launch",
			scheduleKind: "once",
			processId: "process_detail_session_tree_test",
			launcherId: "process_detail_session_tree_test.ui",
			payloadJson: serializeFutureLaunchPayload({
				launcherInput: { instructions: "CrossSourceNeedle" },
				modelConfig: {},
				launchPlan: {
					launcherId: "process_detail_session_tree_test.ui",
					processId: "process_detail_session_tree_test",
					processInput: {
						processId: "process_detail_session_tree_test",
						selectedTurnId: "detail",
						lifecycleStatus: "waiting",
						paramsJson: "{}",
						stateJson: createStructuralStateJson(),
					},
					projectInputs: [],
					startTurnId: null,
				},
			}),
			nextRunAt: "2026-12-02T00:00:00.000Z",
		});
		for (const launcherSearch of [
			"Session Tree Launcher",
			"Session Tree Card",
			"Session CrossSourceNeedle",
		]) {
			const response = await (
				await fetch(
					`${harness.address}/api/processes/browse?query=${encodeURIComponent(launcherSearch)}`,
				)
			).json();
			expect(browseItems(response, "future").map((item) => item.id)).toEqual([scheduledLaunch.id]);
		}

		projectBatchSpy.mockRestore();
		projectNPlusOneSpy.mockRestore();
		processWindowSpy.mockRestore();
		harness.ctx.deps.futureExecutions.delete(scheduledAction.id);
		harness.ctx.deps.futureExecutions.delete(scheduledLaunch.id);
		harness.ctx.deps.processes.delete(externalIdFallback.id);
		harness.ctx.deps.processes.delete(instanceIdFallback.id);
		for (const process of created) {
			harness.ctx.deps.processes.delete(process.id);
		}
	});

	it("counts and pages the complete sidebar by definition, replacing delayed-action owners", async () => {
		const { processes, futureExecutions } = harness.ctx.deps;
		const processId = "sidebar_detail_process";
		const otherType = "alternate_detail_process";
		const dayMs = 24 * 60 * 60 * 1000;
		const now = Date.now();
		const cronAt = new Date(now + dayMs).toISOString();
		const startsAt = new Date(now + 2 * dayMs).toISOString();
		const blockedReason = {
			code: "model_unavailable" as const,
			selection: null,
			summary: "Unavailable",
			detectedAt: "2026-06-01T00:00:00.000Z",
		};
		const instanceIds: string[] = [];
		const launchIds: string[] = [];
		onTestFinished(() => {
			for (const id of launchIds) futureExecutions.delete(id);
			for (const id of instanceIds) processes.delete(id);
		});
		function current(
			status: "active" | "discovered" | "waiting" | "error" | "completed" | "aborted",
			title: string,
			type = processId,
		) {
			const instance = processes.create({
				processId: type,
				lifecycleStatus: status,
				selectedTurnId: "implement",
				title,
			});
			instanceIds.push(instance.id);
			return instance.id;
		}
		function schedule(
			id: string,
			options: { owner?: string; blocked?: boolean; cron?: boolean } = {},
		) {
			const { owner, blocked, cron } = options;
			const execution = futureExecutions.create({
				id,
				kind: owner ? "action" : "launch",
				scheduleKind: cron ? "cron" : "once",
				processId,
				instanceId: owner,
				actionId: owner ? "retry" : null,
				launcherId: owner ? null : "process_detail_session_tree_test.ui",
				payloadJson: owner
					? "{}"
					: serializeFutureLaunchPayload({
							launcherInput: { instructions: "do-not-project" },
							modelConfig: {},
							launchPlan: {
								launcherId: "process_detail_session_tree_test.ui",
								processId,
								processInput: {
									processId,
									selectedTurnId: "detail",
									lifecycleStatus: "waiting",
									title: id === "start-205" ? "Late 100% match" : null,
									externalId: id === "start-206" ? "LATE-SCHEDULE" : null,
								},
								projectInputs: [],
								startTurnId: null,
							},
						}),
				nextRunAt: cron ? cronAt : startsAt,
				blockedReason: blocked ? blockedReason : null,
			});
			if (!owner) launchIds.push(id);
			return execution;
		}

		const delayedOwner = current("waiting", "Deferred owner");
		const blockedOwner = current("waiting", "Blocked owner");
		for (const id of [delayedOwner, blockedOwner]) {
			harness.ctx.db.run(
				sql`update process_instances set updated_at = '2025-01-01T00:00:00.000Z' where id = ${id}`,
			);
		}
		schedule("action-future", { owner: delayedOwner });
		schedule("action-blocked", { owner: blockedOwner, blocked: true });
		const oldError = current("error", "Earlier error");
		const newError = current("error", "Latest error");
		harness.ctx.db.run(
			sql`update process_instances set updated_at = '2025-01-01T00:00:00.000Z' where id = ${oldError}`,
		);
		current("waiting", "Waiting for review");
		current("discovered", "Queued review");
		for (let i = 0; i < 220; i++) current("active", `Active review ${i}`);
		const terminal = current("completed", "Completed review");
		schedule("terminal-action", { owner: terminal });
		current("aborted", "Aborted review");
		current("active", "Same display name", otherType);
		current("active", "Unregistered type", "unregistered_type");
		for (let i = 0; i < 220; i++) schedule(`start-${String(i).padStart(3, "0")}`);
		schedule("blocked-start", { blocked: true });
		schedule("cron-review", { cron: true });

		const url = `${harness.address}/api/processes/sidebar`;
		const summary: ProcessSidebarSummaryResponseBody = await (await fetch(url)).json();
		expect(summary.types).toEqual(
			expect.arrayContaining([
				{
					processId,
					displayName: "Process Detail Session Tree Test",
					counts: { error: 4, waiting: 1, running: 221, future: 222 },
				},
				{
					processId: otherType,
					displayName: "Process Detail Session Tree Test",
					counts: { error: 0, waiting: 0, running: 1, future: 0 },
				},
				{
					processId: "unregistered_type",
					displayName: "unregistered_type",
					counts: { error: 0, waiting: 0, running: 1, future: 0 },
				},
			]),
		);
		async function page(query: string): Promise<ProcessSidebarInstancesResponseBody> {
			const response = await fetch(`${url}/${processId}?${query}`);
			expect(response.status).toBe(200);
			return response.json();
		}
		const first = await page("limit=5");
		expect(first.items.map(({ id, bucket }) => [id, bucket])).toEqual([
			[newError, "error"],
			[oldError, "error"],
			["action-blocked", "error"],
			["blocked-start", "error"],
			[expect.any(String), "waiting"],
		]);
		expect(first.items[2]).toMatchObject({
			kind: "action",
			status: "blocked",
			targetId: blockedOwner,
			title: "Blocked owner",
			selectedTurnId: "implement",
		});
		expect(first.nextOffset).toBe(5);
		expect((await page("bucket=waiting")).items.map(({ title }) => title)).toEqual([
			"Waiting for review",
		]);
		expect((await page("bucket=running&query=queued")).items[0]?.status).toBe("discovered");
		expect((await page("bucket=running&query=deferred")).items).toEqual([]);
		expect((await page("bucket=future&query=deferred")).items).toEqual([
			{
				id: "action-future",
				kind: "action",
				status: "scheduled",
				bucket: "future",
				targetId: delayedOwner,
				title: "Deferred owner",
				selectedTurnId: "implement",
				at: startsAt,
			},
		]);
		expect((await page("bucket=future&limit=1")).items[0]).toMatchObject({
			kind: "cron",
			id: "cron-review",
			title: "Session Tree Card",
		});
		expect((await page("bucket=future&limit=2&offset=100")).items.map(({ id }) => id)).toEqual([
			"start-098",
			"start-099",
		]);
		expect((await page("bucket=future&limit=2&offset=102")).items.map(({ id }) => id)).toEqual([
			"start-100",
			"start-101",
		]);
		expect(await page("bucket=future&limit=1&offset=221")).toMatchObject({
			items: [{ id: "start-219" }],
			nextOffset: null,
		});
		const search = await page("query=lAtE%20100%25%20match&limit=1");
		expect(search.items.map(({ id }) => id)).toEqual(["start-205"]);
		expect((await page("query=late-schedule&limit=1")).items[0]).toMatchObject({
			id: "start-206",
			title: "LATE-SCHEDULE",
		});
		expect(JSON.stringify(search)).not.toContain("do-not-project");
	});

	it("returns raw Pi session entries without rewriting the JSONL tree file", async () => {
		const process = harness.ctx.deps.processes.create({
			processId: "process_detail_session_tree_test",
			lifecycleStatus: "completed",
			selectedTurnId: null,
			currentExecution: null,
			stateJson: createStructuralStateJson(),
		});

		await mkdir(harness.config.storage.tree_files_dir, { recursive: true });
		const treeFile = path.join(harness.config.storage.tree_files_dir, `${process.id}.jsonl`);
		const treeContent = `${[
			JSON.stringify({
				type: "session",
				version: 3,
				id: "sess_1",
				timestamp: "2026-04-22T10:00:00.000Z",
				cwd: "/tmp/project",
			}),
			JSON.stringify({
				type: "message",
				id: "root-user",
				parentId: null,
				timestamp: "2026-04-22T10:00:01.000Z",
				message: {
					role: "user",
					content: "Ship the requested change",
					timestamp: 1,
				},
			}),
			JSON.stringify({
				type: "message",
				id: "assistant-plan",
				parentId: "root-user",
				timestamp: "2026-04-22T10:00:02.000Z",
				message: {
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "Need to inspect the repo.\n" },
						{ type: "toolCall", id: "tool_1", name: "read", arguments: { path: "README.md" } },
					],
					api: "openai-responses",
					provider: "openai",
					model: "gpt-5",
					usage: {
						input: 100,
						output: 20,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 120,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "toolUse",
					timestamp: 2,
				},
			}),
			JSON.stringify({
				type: "message",
				id: "tool-result-1",
				parentId: "assistant-plan",
				timestamp: "2026-04-22T10:00:03.000Z",
				message: {
					role: "toolResult",
					toolCallId: "tool_1",
					toolName: "read",
					content: [{ type: "text", text: "README contents" }],
					details: { path: "README.md", bytes: 128 },
					isError: false,
					timestamp: 3,
				},
			}),
			JSON.stringify({
				type: "label",
				id: "label-1",
				parentId: "tool-result-1",
				timestamp: "2026-04-22T10:00:04.000Z",
				targetId: "assistant-plan",
				label: "latest-plan",
			}),
		].join("\n")}\n`;
		await writeFile(treeFile, treeContent, "utf8");
		const before = await readFile(treeFile, "utf8");

		const response = await fetch(`${harness.address}/api/processes/${process.id}`);
		expect(response.status).toBe(200);
		const body = await response.json();

		expect(body.piSessionEntries).toEqual(
			treeContent
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line))
				.filter((entry) => entry.type !== "session"),
		);

		const after = await readFile(treeFile, "utf8");
		expect(after).toBe(before);
	});

	it("serves a compact UI snapshot and lazy full reasoning details", async () => {
		const largeState = "state-payload".repeat(2_000);
		const largePrompt = "Please implement the compact snapshot route. ".repeat(200);
		const privateOutcomePayload = `private-outcome-${"x".repeat(500_000)}`;
		const process = harness.ctx.deps.processes.create({
			processId: "process_detail_session_tree_test",
			lifecycleStatus: "completed",
			selectedTurnId: null,
			currentExecution: null,
			paramsJson: JSON.stringify({ initialPrompt: largePrompt }),
			stateJson: JSON.stringify({ largeState }),
			metadata: { privatePayload: largeState },
		});
		const turnRecord = createAcceptedLlmTurnRecord({
			id: "trn_compact_snapshot",
			instanceId: process.id,
			turnId: "implement",
			status: "succeeded",
			forkPiEntryId: null,
			resultPiEntryId: "tool-result-1",
			startedAt: "2026-04-22T10:00:00.000Z",
			endedAt: "2026-04-22T10:00:03.000Z",
			turnResultMarkdown: "Done",
		});
		harness.ctx.deps.events.create({
			instanceId: process.id,
			eventType: "turn_outcome_recorded",
			data: {
				turnRecordId: turnRecord.id,
				turnId: "implement",
				outcome: "done",
				params: { summary: "Implementation complete", privateOutcomePayload },
			},
		});

		await mkdir(harness.config.storage.tree_files_dir, { recursive: true });
		const treeFile = path.join(harness.config.storage.tree_files_dir, `${process.id}.jsonl`);
		const fullThinking = "Need a compact render model. ".repeat(80);
		const fullAssistantText = "Implemented the compact UI snapshot. ".repeat(80);
		await writeFile(
			treeFile,
			`${[
				JSON.stringify({
					type: "session",
					version: 3,
					id: "sess_1",
					timestamp: "2026-04-22T10:00:00.000Z",
					cwd: "/tmp/project",
				}),
				JSON.stringify({
					type: "message",
					id: "root-user",
					parentId: null,
					timestamp: "2026-04-22T10:00:01.000Z",
					message: { role: "user", content: largePrompt, timestamp: 1 },
				}),
				JSON.stringify({
					type: "message",
					id: "assistant-result",
					parentId: "root-user",
					timestamp: "2026-04-22T10:00:02.000Z",
					message: {
						role: "assistant",
						content: [
							{ type: "thinking", thinking: fullThinking },
							{ type: "toolCall", id: "tool_1", name: "read", arguments: { path: "README.md" } },
							{ type: "text", text: fullAssistantText },
						],
						usage: { input: 100, output: 25, cacheRead: 0, cacheWrite: 0, totalTokens: 125 },
						timestamp: 2,
					},
				}),
				JSON.stringify({
					type: "message",
					id: "tool-result-1",
					parentId: "assistant-result",
					timestamp: "2026-04-22T10:00:03.000Z",
					message: {
						role: "toolResult",
						toolCallId: "tool_1",
						toolName: "read",
						content: [{ type: "text", text: "README contents" }],
						details: {
							path: "README.md",
							bytes: 128,
							fullOutputPath: "/private/workspaces/agt_secret/read-output.txt",
							extensionMetadata: { secret: "diagnostic-only-value" },
						},
						isError: false,
						timestamp: 3,
					},
				}),
			].join("\n")}\n`,
			"utf8",
		);

		const overviewResponse = await fetch(
			`${harness.address}/api/processes/browse?query=compact%20snapshot%20route`,
		);
		expect(overviewResponse.status).toBe(200);
		const overview = await overviewResponse.json();
		const overviewItem = browseItems(overview, "process").find(
			(item) => item.instanceId === process.id,
		);
		expect(overviewItem).toBeDefined();
		expect(overviewItem.process).toBeUndefined();
		expect(overviewItem.initialPromptPreview.length).toBeLessThan(largePrompt.length);
		expect(overviewItem.initialPromptPreview).toContain("compact snapshot route");
		expect(overviewItem).not.toHaveProperty("initialPromptSearchText");

		const readSessionTreeSpy = vi.spyOn(harness.ctx.deps.sessionReader, "readSessionTree");
		onTestFinished(() => readSessionTreeSpy.mockRestore());
		const snapshotResponse = await fetch(
			`${harness.address}/api/processes/${process.id}/ui-snapshot`,
		);
		expect(readSessionTreeSpy).not.toHaveBeenCalled();
		readSessionTreeSpy.mockRestore();
		expect(snapshotResponse.status).toBe(200);
		expect(snapshotResponse.headers.get("server-timing")).toContain("ui-snapshot");
		const snapshotText = await snapshotResponse.text();
		expect(snapshotText).not.toContain(privateOutcomePayload.slice(0, 100));
		expect(snapshotText.length).toBeLessThan(privateOutcomePayload.length / 2);
		const snapshot = JSON.parse(snapshotText);
		expect(snapshot.process.paramsJson).toBeUndefined();
		expect(snapshot.process.stateJson).toBeUndefined();
		expect(snapshot.process.metadata).toBeUndefined();
		expect(snapshot.events).toBeUndefined();
		expect(snapshot.inputs).toBeUndefined();
		expect(snapshot.turnRecords).toBeUndefined();
		expect(snapshot.piSessionEntries).toBeUndefined();
		expect(snapshot.primaryPath.primaryPathEntries).toEqual([]);
		expect(snapshot.primaryPath.entryCount).toBeGreaterThan(0);
		const preview = snapshot.timeline.tracePreviewsByTurnRecordId[turnRecord.id];
		expect(preview.assistantTextPreview.length).toBeLessThan(fullAssistantText.length);
		expect(preview.thinkingPreview.length).toBeLessThan(fullThinking.length);
		expect(preview.thinkingPreview).toContain("compact render model");
		expect(preview.assistantTextPreview).toContain("compact UI snapshot");
		expect(preview.toolCallCount).toBe(1);

		harness.ctx.deps.events.create({
			instanceId: process.id,
			eventType: "pi.usage",
			data: { turnRecordId: turnRecord.id, input: 100, output: 25, totalTokens: 125 },
		});
		const reasoningResponse = await fetch(
			`${harness.address}/api/processes/${process.id}/turn-records/${turnRecord.id}/reasoning`,
		);
		expect(reasoningResponse.status).toBe(200);
		const reasoning = await reasoningResponse.json();
		expect(reasoning.reasoning.assistant.text).toBe(fullAssistantText);
		expect(reasoning.reasoning.assistant.thinking).toBe(fullThinking);
		expect(reasoning.reasoning.toolCalls).toHaveLength(1);
		expect(reasoning.reasoning.usage.totalTokens).toBe(125);
		expect(reasoning.reasoning.toolCalls[0]).toMatchObject({
			startedAt: "2026-04-22T10:00:02.000Z",
			completedAt: "2026-04-22T10:00:03.000Z",
			resultText: "README contents",
			truncated: false,
		});
		const staleReasoningResponse = await fetch(
			`${harness.address}/api/processes/${process.id}/turn-records/${turnRecord.id}/reasoning?sessionSignature=stale`,
		);
		expect(staleReasoningResponse.status).toBe(409);
		const reasoningJson = JSON.stringify(reasoning);
		expect(reasoningJson).not.toContain("/private/workspaces");
		expect(reasoningJson).not.toContain("diagnostic-only-value");
		expect(reasoningJson).not.toContain("assistant-result");
		expect(reasoningJson).not.toContain("tool-result-1");
	});

	it("keeps an older turn's correlated operational events after more than 1,000 newer events", async () => {
		const process = harness.ctx.deps.processes.create({
			processId: "process_detail_session_tree_test",
			lifecycleStatus: "error",
			selectedTurnId: "implement",
			stateJson: createStructuralStateJson(),
		});
		const turnRecord = createAcceptedLlmTurnRecord({
			id: "trn_older_reasoning",
			instanceId: process.id,
			turnId: "implement",
			status: "failed",
			current: true,
			startedAt: "2026-04-22T12:00:00.000Z",
			endedAt: "2026-04-22T12:01:00.000Z",
		});
		harness.ctx.deps.events.create({
			instanceId: process.id,
			eventType: "pi.retry.start",
			data: {
				turnRecordId: turnRecord.id,
				message: "Retrying the older turn",
			},
		});
		for (let index = 0; index < 1_001; index += 1) {
			harness.ctx.deps.events.create({
				instanceId: process.id,
				eventType: "pi.error",
				data: {
					turnRecordId: `trn_newer_${index}`,
					message: `Newer event ${index}`,
				},
			});
		}

		const response = await fetch(
			`${harness.address}/api/processes/${process.id}/turn-records/${turnRecord.id}/reasoning`,
		);
		expect(response.status).toBe(200);
		const detail = await response.json();
		expect(detail.reasoning.traceItems).toEqual([
			expect.objectContaining({
				kind: "operational_event",
				eventType: "pi.retry.start",
				message: "Retrying the older turn",
			}),
		]);
	});

	it("projects only the pending retry and ignores obsolete retry metadata", async () => {
		const process = harness.ctx.deps.processes.create({
			processId: "process_detail_session_tree_test",
			lifecycleStatus: "active",
			selectedTurnId: "implement",
			currentExecution: null,
			stateJson: createStructuralStateJson(),
			metadata: {
				retryFromTurnRecordId: "trn_retry_failed",
				retryForkPiEntryId: "pi_before_retry",
			},
		});
		createAcceptedLlmTurnRecord({
			id: "trn_retry_failed",
			instanceId: process.id,
			turnId: "implement",
			status: "failed",
			forkPiEntryId: "pi_before_retry",
			resultPiEntryId: null,
			startedAt: "2026-04-22T11:00:00.000Z",
			endedAt: "2026-04-22T11:01:00.000Z",
			errorSummary: "Provider timed out",
		});

		const url = `${harness.address}/api/processes/${process.id}/ui-snapshot`;
		const initial = await (await fetch(url)).json();
		expect(initial.timeline.turns).toContainEqual(
			expect.objectContaining({ id: "trn_retry_failed" }),
		);
		const start = harness.ctx.deps.turnStarts.create(
			createTestTurnStart({
				instanceId: process.id,
				turnId: "implement",
				startKind: "startup_retry",
				recoveryTurnRecordId: "trn_retry_failed",
			}),
		);
		harness.ctx.deps.processes.update(process.id, {
			metadata: null,
			currentExecution: { kind: "worker_start", id: start.id },
		});
		const response = await fetch(url);
		expect(response.status).toBe(200);
		const snapshot = await response.json();
		expect(snapshot.process.metadata).toBeUndefined();
		expect(snapshot.timeline.turns).toEqual([
			expect.objectContaining({
				id: "current:implement",
				turnId: "implement",
				status: "in_progress",
			}),
		]);
	});
});

it("serves compact inspection before expanded evidence and validates exact source targets", async () => {
	const repos = createAllRepos(harness.ctx.db);
	const process = repos.processes.create({
		processId: detailProcess.id,
		stateJson: createStructuralStateJson(),
	});
	const first = createAcceptedLlmTurnRecord({
		instanceId: process.id,
		id: "inspect-first",
		turnId: "implement",
		status: "succeeded",
		startedAt: "2026-01-01T00:00:00Z",
		resultPiEntryId: "inspect-result",
	});
	const child = createAcceptedLlmTurnRecord({
		instanceId: process.id,
		id: "inspect-child",
		turnId: "implement",
		status: "failed",
		startedAt: "2026-01-01T00:01:00Z",
		forkPiEntryId: "inspect-middle",
	});
	const automatic = repos.turnRecords.create({
		instanceId: process.id,
		turnId: "detail",
		turnType: "human",
		status: "succeeded",
		startedAt: "2026-01-01T00:02:00Z",
	});
	const append = (
		turn: typeof first,
		id: string,
		fact: import("@leitwerk-dev/domain").ExecutionInspectionCapture["fact"],
	) =>
		repos.executionInspections.append({
			id: `${turn.id}:${id}`,
			version: 1,
			timestamp: turn.startedAt,
			instanceId: process.id,
			turnRecordId: turn.id,
			startRecordId: turn.turnStartRecordId ?? "missing",
			workerLeaseId: turn.acceptedWorkerLeaseId ?? "missing",
			fact,
		});
	append(first, "link", {
		kind: "entry_link",
		entryId: "inspect-middle",
		piTurnId: "pi-1",
		role: "assistant",
	});
	append(child, "supply", {
		kind: "supplied_context",
		origin: {
			pathType: "leaf_branch",
			contextMode: "full",
			startTarget: { kind: "entry", entryId: "inspect-middle" },
			forkPiEntryId: "inspect-middle",
		},
		products: [
			{
				name: "plan",
				producerTurnRecordId: first.id,
				entryId: "inspect-result",
				content: { state: "recorded", value: "Original product" },
			},
		],
	});
	append(child, "consume", { kind: "product_consumed", supplyId: "supply", name: "plan" });
	const modelInput = {
		kind: "model_input",
		boundaryEntryId: null,
		model: { provider: "recorded-provider", id: "old-model", thinkingLevel: "off" },
		systemPrompt: { state: "redacted", value: "Recorded [REDACTED] instructions" },
		appendedInstructions: { state: "recorded", value: [] },
		contextFiles: { state: "recorded", value: [] },
		tools: { state: "recorded", value: [] },
		messages: [],
	} satisfies import("@leitwerk-dev/domain").ExecutionInspectionCapture["fact"];
	append(first, "input", modelInput);
	append(first, "later-input", {
		...modelInput,
		model: { ...modelInput.model, id: "new-model" },
	});
	append(first, "result-link", {
		kind: "entry_link",
		entryId: "inspect-result",
		piTurnId: "pi-2",
		role: "assistant",
	});
	const delta = (turnId: string, streamType: string, text: string) =>
		repos.events.create({
			instanceId: process.id,
			eventType: "pi.stream.delta",
			data: {
				turnRecordId: first.id,
				workerLeaseId: first.acceptedWorkerLeaseId,
				turnId,
				streamType,
				text,
			},
		});
	const uncorrelated = delta("unretained", "text", "Unretained activity");
	const targeted = delta("pi-2", "thinking", "Later");
	const entries = [
		{ type: "session", version: 3, id: "inspection", timestamp: "0", cwd: "/tmp" },
		{
			type: "message",
			id: "inspect-middle",
			parentId: null,
			timestamp: "1",
			message: { role: "assistant", content: [{ type: "text", text: "Middle" }] },
		},
		{
			type: "message",
			id: "inspect-result",
			parentId: "inspect-middle",
			timestamp: "2",
			message: { role: "assistant", content: [{ type: "thinking", thinking: "Later" }] },
		},
	].map((entry) => JSON.stringify(entry));
	const upload = (end?: number) =>
		writeFile(
			path.join(harness.config.storage.tree_files_dir, `${process.id}.jsonl`),
			entries.slice(0, end).join("\n"),
		);
	const base = `${harness.address}/api/processes/${process.id}/turn-records`;
	const get = async (id: string, query = "") =>
		(await fetch(`${base}/${id}/inspection${query}`)).json();
	const summary = await get(child.id);
	expect(summary.origin.conversation).toEqual({
		state: "recorded",
		value: { entryId: "inspect-middle", turnRecordId: first.id },
	});
	expect(summary.nextTurnRecordId).toBe(automatic.id);
	expect(summary.modelInputCount).toBe(0);
	expect(await get(first.id)).toMatchObject({
		modelInputCount: 2,
		model: { state: "recorded", value: { id: "new-model" } },
	});
	await upload(-1);
	const partial = await get(first.id, "?section=trace");
	expect(partial.messages.map((message: { entryId: string }) => message.entryId)).toEqual([
		"inspect-middle",
	]);
	expect(partial.reasoning.assistant.thinking).toBe("Later");
	await upload();
	const trace = await get(first.id, "?section=trace&itemId=reasoning");
	expect(trace.target).toEqual({ state: "available", itemId: trace.messages[1].blocks[0].id });
	expect(trace.messages[1].blocks[0].content).toEqual({ type: "thinking", thinking: "Later" });
	expect(trace.events.map(({ id }: { id: string }) => id)).toEqual([uncorrelated.id]);
	expect(trace.reasoning).toMatchObject({ assistant: { thinking: "" }, traceItems: [] });
	expect(
		(await get(first.id, `?section=trace&itemId=event:${targeted.eventSequence}`)).target,
	).toEqual({ state: "available", itemId: "entry:inspect-result" });
	const source = await get(
		first.id,
		`?section=trace&entryId=inspect-middle&boundaryFor=${child.id}`,
	);
	expect(source.target).toEqual({ state: "available", itemId: "entry:inspect-middle" });
	expect(source.messages.map((m: { entryId: string }) => m.entryId)).toEqual([
		"inspect-middle",
		"inspect-result",
	]);
	expect((await get(child.id, "?section=trace&entryId=inspect-middle")).target.state).toBe(
		"unavailable",
	);
	expect(
		(await get(first.id, `?section=trace&entryId=inspect-result&boundaryFor=${child.id}`)).target
			.state,
	).toBe("unavailable");
	// Later publication must not change the version already supplied to the child.
	repos.turnRecords.update(first.id, { turnResultMarkdown: "Newly published product" });
	expect((await get(child.id, "?section=context")).products.value).toEqual([
		expect.objectContaining({
			producerTurnRecordId: first.id,
			consumed: true,
			content: { state: "recorded", value: "Original product" },
		}),
	]);
	const configuration = await get(first.id, "?section=configuration");
	expect(configuration.revisions.value[0]).toMatchObject({
		model: { id: "old-model" },
		systemPrompt: { state: "redacted" },
	});
	const blockId = source.messages[0].blocks[0].id;
	expect((await get(first.id, `?section=trace&itemId=${blockId}`)).target).toEqual({
		state: "available",
		itemId: blockId,
	});
	expect((await get(child.id, "?section=configuration")).revisions.state).toBe("not_recorded");
	expect((await get(automatic.id, "?section=configuration")).revisions.state).toBe(
		"not_applicable",
	);
	expect((await fetch(`${base}/missing/inspection`)).status).toBe(404);
	expect((await fetch(`${base}/${first.id}/inspection?section=invalid`)).status).toBe(400);
});
