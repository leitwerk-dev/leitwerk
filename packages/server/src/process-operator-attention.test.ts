import { constants } from "node:sqlite";
import { SYSTEM_ACTOR } from "@leitwerk-dev/domain";
import {
	compileProcess,
	emptyParamsCodec,
	externalTurn,
	humanTurn,
	llmTurn,
} from "@leitwerk-dev/process-sdk";
import { serializeFutureLaunchPayload } from "@leitwerk-dev/protocol";
import { createTestQuestion } from "@leitwerk-dev/test-support/fixtures";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { buildProcessActionRegistry } from "./process-action-registry.js";
import { buildProcessAttentionToast } from "./process-operator-attention.js";
import { buildProcessBrowse, buildProcessesOverview } from "./process-overview-presenter.js";
import { createOwnedTestDeps } from "./test-helpers/owned-test-deps.js";

const testProcess = compileProcess({
	id: "test_process",
	displayName: "Test Process",
	entry: "generate_plan",
	paramsCodec: emptyParamsCodec,
	stateCodec: emptyParamsCodec,
	initialState: () => ({}),
	turns: {
		generate_plan: llmTurn({
			description: "Generate the plan",
			prompt: "Generate plan",
			outcomes: {
				plan_saved: { description: "saved", parameters: {}, to: "plan_review" },
			},
		}),
		plan_review: humanTurn({
			description: "Review the generated plan",
			actions: {
				approve_plan: {
					label: "Approve plan",
					acceptanceState: "accepted",
					to: "generate_plan",
					trigger: "plan_approved",
				},
			},
		}),
		await_external_prompt_completion: externalTurn({
			description: "Wait for an external completion trigger",
			routes: [
				{
					source: {
						kind: "example.file.presence",
						label: "Prompt-complete file",
						description: "Write to the prompt-complete trigger file.",
						config: {},
					},
					complete: true,
				},
			],
		}),
		command_console: humanTurn({
			description: "Passive command console",
			operatorAttention: "passive",
			actions: {
				run_command: {
					label: "Run command",
					acceptanceState: "neutral",
					to: "command_console",
				},
			},
		}),
	},
});

const processGraphs = new Map([[testProcess.id, testProcess]]);

const processActionRegistry = buildProcessActionRegistry({
	processes: processGraphs,
});

function createTestDeps() {
	return { ...createOwnedTestDeps(), processGraphs, processActionRegistry };
}

describe("buildProcessAttentionToast", () => {
	it("builds an action-required toast when a waiting process has visible actions", () => {
		const deps = createTestDeps();
		const process = deps.processes.create({
			processId: "test_process",
			selectedTurnId: "plan_review",
			lifecycleStatus: "waiting",
			title: "PROJ-123",
		});

		const toast = buildProcessAttentionToast(deps, { process, kind: "action_required" });

		expect(toast).toMatchObject({
			level: "warn",
			eventType: "action_required",
			message: "PROJ-123 · Review the generated plan needs a decision",
			dedupeKey: `${process.id}:action_required:plan_review`,
		});
	});

	it("suppresses action-required toasts for external-trigger-only waiting states", () => {
		const deps = createTestDeps();
		const process = deps.processes.create({
			processId: "test_process",
			selectedTurnId: "await_external_prompt_completion",
			lifecycleStatus: "waiting",
			title: "PROJ-456",
		});

		const toast = buildProcessAttentionToast(deps, { process, kind: "action_required" });

		expect(toast).toBeNull();
	});

	it("suppresses action-required toasts for passive human turns", () => {
		const deps = createTestDeps();
		const process = deps.processes.create({
			processId: "test_process",
			selectedTurnId: "command_console",
			lifecycleStatus: "waiting",
			title: "Local shell",
		});

		const toast = buildProcessAttentionToast(deps, { process, kind: "action_required" });

		expect(toast).toBeNull();
	});

	it("suppresses action-required toasts when a scheduled action locks the process", () => {
		const deps = createTestDeps();
		const process = deps.processes.create({
			processId: "test_process",
			selectedTurnId: "plan_review",
			lifecycleStatus: "waiting",
			title: "PROJ-789",
		});
		deps.futureExecutions.create({
			kind: "action",
			scheduleKind: "once",
			processId: process.processId,
			instanceId: process.id,
			actionId: "approve_plan",
			payloadJson: JSON.stringify({ input: {}, actionLabel: "Approve plan" }),
			nextRunAt: "2026-04-30T12:00:00.000Z",
		});

		const toast = buildProcessAttentionToast(deps, { process, kind: "action_required" });

		expect(toast).toBeNull();
	});

	it("builds a failed-step toast when recovery is required", () => {
		const deps = createTestDeps();
		const process = deps.processes.create({
			processId: "test_process",
			selectedTurnId: "generate_plan",
			lifecycleStatus: "error",
			title: "PROJ-999",
		});
		deps.turnRecords.create({
			id: "trn_failed",
			instanceId: process.id,
			turnId: "generate_plan",
			turnType: "llm",
			status: "failed",
			pathType: "primary",
		});
		const failedProcess = deps.processes.getById(process.id);
		if (!failedProcess) throw new Error("Fixture process was not persisted");

		const toast = buildProcessAttentionToast(deps, { process: failedProcess, kind: "error" });

		expect(toast).toMatchObject({
			level: "error",
			eventType: "turn_failed",
			message: "PROJ-999 · Generate the plan failed and needs recovery",
			dedupeKey: `${process.id}:turn_failed:trn_failed`,
		});
	});

	it("falls back to a worker-failure toast when no failed turn record exists", () => {
		const deps = createTestDeps();
		const process = deps.processes.create({
			processId: "test_process",
			selectedTurnId: "plan_review",
			lifecycleStatus: "error",
			title: "PROJ-321",
		});

		const toast = buildProcessAttentionToast(deps, {
			process,
			kind: "error",
			errorCode: "startup_timeout",
		});

		expect(toast).toMatchObject({
			level: "error",
			eventType: "worker_failed",
			message: "PROJ-321 · Review the generated plan needs attention",
			dedupeKey: `${process.id}:worker_failed:plan_review:startup_timeout`,
		});
	});
});

describe("server-owned process attention", () => {
	function browseDeps() {
		return { ...createTestDeps(), launcherService: { listUiLaunchers: () => [] } };
	}

	it("filters human decisions before paging and keeps passive and external turns together", () => {
		const deps = browseDeps();
		for (const [title, selectedTurnId] of [
			["A passive", "command_console"],
			["B external", "await_external_prompt_completion"],
			["C review", "plan_review"],
			["D review", "plan_review"],
		] as const) {
			deps.processes.create({
				processId: testProcess.id,
				title,
				selectedTurnId,
				lifecycleStatus: "waiting",
			});
		}
		deps.processes.create({ processId: "unrelated", lifecycleStatus: "error", title: "Unrelated" });
		const query = {
			status: "needs_attention",
			processType: testProcess.id,
			limit: 1,
			offset: 1,
			sortKey: "title",
			sortDirection: "asc",
		} as const;
		const decisions = buildProcessBrowse(deps, query);
		expect(decisions.pagination).toMatchObject({ total: 2, hasMore: false });
		expect(decisions.items).toMatchObject([
			{
				kind: "process",
				item: {
					title: "D review",
					attention: { kind: "decision", label: "Review the generated plan" },
				},
			},
		]);
		expect(decisions.facets.statusCounts).toMatchObject({
			all: 4,
			waiting_on_others: 2,
			needs_attention: 2,
		});
		expect(decisions.facets.processTypes).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ value: testProcess.id, count: 2 }),
				expect.objectContaining({ value: "unrelated", count: 1 }),
			]),
		);
		const passive = buildProcessBrowse(deps, {
			status: "waiting_on_others",
			sortKey: "title",
			sortDirection: "asc",
		});
		expect(passive.items.map((row) => row.item.title)).toEqual(["A passive", "B external"]);
		expect(passive.facets.processTypes).toMatchObject([{ value: testProcess.id, count: 2 }]);
		const searched = buildProcessBrowse(deps, { query: "passive" });
		expect(searched.facets.statusCounts).toMatchObject({
			all: 1,
			waiting_on_others: 1,
			needs_attention: 0,
		});
	});

	it("keeps decisions on distinct pages when titles use mixed case", () => {
		const deps = browseDeps();
		for (const title of ["Zulu", "apple"])
			deps.processes.create({ processId: testProcess.id, title, lifecycleStatus: "error" });
		const query = { status: "needs_attention", sortKey: "title", sortDirection: "asc" } as const;
		const pages = [0, 1].map(
			(offset) => buildProcessBrowse(deps, { ...query, offset, limit: 1 }).items[0].item.title,
		);
		expect(pages.toSorted()).toEqual(["Zulu", "apple"]);
	});

	it("pages tied processes and scheduled launches together without loading process state", () => {
		const deps = browseDeps();
		const processId = testProcess.id;
		const timestamp = "2026-04-25T10:00:00.000Z";
		vi.useFakeTimers({ toFake: ["Date"] });
		onTestFinished(() => {
			vi.useRealTimers();
		});
		vi.setSystemTime(new Date(timestamp));
		for (let i = 0; i < 500; i++) {
			deps.processes.create({ processId, title: `000-${i}`, lifecycleStatus: "completed" });
		}
		deps.processes.create({ processId, title: "Zulu", lifecycleStatus: "error" });
		const { id } = deps.processes.create({
			processId,
			title: "apple",
			lifecycleStatus: "active",
			paramsJson: JSON.stringify({ prompt: "Current request" }),
		});
		deps.projects.create({
			instanceId: id,
			key: "app",
			baseBranch: "main",
			repoLocator: "https://example.org/app.git",
			externalId: "PR-1",
		});
		deps.processes.create({ processId, title: "Éclair", lifecycleStatus: "error" });
		// The two tables can have the same ID. The process wins an exact tie.
		const launcherId = "test.ui";
		deps.futureExecutions.create({
			id,
			kind: "launch",
			scheduleKind: "once",
			processId,
			launcherId,
			nextRunAt: timestamp,
			payloadJson: serializeFutureLaunchPayload({
				launcherInput: { prompt: "Future request" },
				modelConfig: {},
				launchPlan: {
					launcherId,
					processId,
					processInput: {
						processId,
						title: "apple",
						selectedTurnId: "generate_plan",
						lifecycleStatus: "active",
					},
					projectInputs: [],
					startTurnId: null,
				},
			}),
		});
		deps.db.$client.setAuthorizer((action, table, column) =>
			action === constants.SQLITE_READ && table === "process_instances" && column === "state_json"
				? constants.SQLITE_DENY
				: constants.SQLITE_OK,
		);
		const first = buildProcessBrowse(deps, { limit: 2, offset: 500 });
		expect(first.items).toMatchObject([
			{ kind: "process", item: { title: "Zulu" } },
			{
				kind: "process",
				item: {
					instanceId: id,
					title: "apple",
					projectCount: 1,
					externalLinkCount: 1,
					initialPromptPreview: "Current request",
				},
			},
		]);
		expect(first.pagination).toMatchObject({
			total: 504,
			processTotal: 503,
			futureExecutionTotal: 1,
			hasMore: true,
		});
		const last = buildProcessBrowse(deps, { limit: 2, offset: 502 });
		expect(last.items).toMatchObject([
			{ kind: "future", item: { id, title: "apple", initialPromptPreview: "Future request" } },
			{ kind: "process", item: { title: "Éclair" } },
		]);
		expect(last.pagination.hasMore).toBe(false);
		const byStatus = buildProcessBrowse(deps, {
			offset: 500,
			sortKey: "status",
			sortDirection: "desc",
		});
		expect(byStatus.items.map(({ kind, item }) => [kind, item.title])).toEqual([
			["future", "apple"],
			["process", "apple"],
			["process", "Zulu"],
			["process", "Éclair"],
		]);
	});

	it("orders recent requests and newly blocked schedules before limiting each source", () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		onTestFinished(() => vi.useRealTimers());
		const deps = browseDeps();
		vi.setSystemTime(new Date("2026-04-25T07:00:00Z"));
		const processId = testProcess.id;
		const { id: instanceId } = deps.processes.create({
			processId,
			selectedTurnId: "generate_plan",
			lifecycleStatus: "active",
		});
		const { id: turnRecordId } = deps.turnRecords.create({
			instanceId,
			turnId: "generate_plan",
			status: "running",
		});
		vi.setSystemTime(new Date("2026-04-25T08:00:00Z"));
		for (let i = 0; i < 5; i++) deps.processes.create({ processId, lifecycleStatus: "error" });
		vi.setSystemTime(new Date("2026-04-25T09:00:00Z"));
		deps.questionRequests.createIdempotent({
			instanceId,
			turnRecordId,
			toolCallId: "question",
			questions: [createTestQuestion()],
		});
		for (const [id, nextRunAt, detectedAt] of [
			["later", "2026-04-29T12:00:00.000Z", "2026-04-25T07:00:00.000Z"],
			["recent", "2026-04-26T12:00:00.000Z", "2026-04-25T10:00:00.000Z"],
		] as const) {
			deps.futureExecutions.create({
				id,
				processId,
				scheduleKind: "once",
				kind: "launch",
				launcherId: "test.ui",
				payloadJson: "{}",
				nextRunAt,
				blockedReason: {
					code: "invalid_model_configuration",
					selection: null,
					summary: "Unavailable",
					detectedAt,
				},
			});
		}
		const first = (limit: number) =>
			buildProcessBrowse(deps, { status: "needs_attention", limit }).items;
		expect(first(1)).toMatchObject([{ kind: "future", item: { id: "recent" } }]);
		expect(first(2)[1]).toMatchObject({ kind: "process", item: { instanceId } });

		// A newer approval on the same attempt takes the row above the blocked launch.
		const requestedAt = "2026-04-25T11:00:00.000Z";
		deps.toolApprovalRequests.createIdempotent({
			instanceId,
			turnRecordId,
			toolCallId: "publish",
			toolName: "create_issue",
			arguments: {},
			requestedAt,
		});
		expect(first(1)).toMatchObject([
			{ timelineAt: requestedAt, item: { instanceId, attention: { kind: "tool_approval" } } },
		]);
	});

	it("counts only unanswered requests on the accepted attempt and also keeps the process running", () => {
		const deps = browseDeps();
		const instanceId = deps.processes.create({
			processId: testProcess.id,
			selectedTurnId: "generate_plan",
			lifecycleStatus: "active",
		}).id;
		const turn = deps.turnRecords.create({
			instanceId,
			turnId: "generate_plan",
			status: "running",
		});
		const ask = (toolCallId: string) =>
			deps.questionRequests.createIdempotent({
				instanceId,
				turnRecordId: turn.id,
				toolCallId,
				questions: [createTestQuestion()],
			}).request;
		const question = ask("choose");
		const attention = () => buildProcessBrowse(deps, { status: "needs_attention" });
		expect(attention().items).toMatchObject([
			{
				item: {
					lifecycleStatus: "active",
					attention: { kind: "question", label: "Answer question" },
				},
			},
		]);
		expect(attention().facets.statusCounts).toMatchObject({
			all: 1,
			running: 1,
			needs_attention: 1,
		});
		expect(buildProcessBrowse(deps, { status: "running" }).items).toHaveLength(1);
		deps.questionRequests.answer({ id: question.id, answers: ["Garden"], actor: SYSTEM_ACTOR });
		expect(attention().pagination.total).toBe(0);
		deps.toolApprovalRequests.createIdempotent({
			instanceId,
			turnRecordId: turn.id,
			toolCallId: "publish",
			toolName: "create_issue",
			arguments: {},
		});
		expect(attention().items).toMatchObject([{ item: { attention: { kind: "tool_approval" } } }]);
		ask("again");
		expect(attention().pagination.total).toBe(1);
		deps.processes.update(instanceId, { currentExecution: null });
		expect(attention().items).toEqual([]);
		expect(attention().facets.statusCounts).toMatchObject({ needs_attention: 0, running: 1 });
		expect(buildProcessesOverview(deps).processes[0].attention).toBeNull();
	});

	it("replaces a pending choice with its scheduled action and surfaces blocked actions and starts once", () => {
		const deps = browseDeps();
		const instanceId = deps.processes.create({
			processId: testProcess.id,
			selectedTurnId: "plan_review",
			lifecycleStatus: "waiting",
		}).id;
		const common = {
			scheduleKind: "once",
			processId: testProcess.id,
			nextRunAt: "2026-04-25T09:00:00.000Z",
		} as const;
		const action = deps.futureExecutions.create({
			...common,
			kind: "action",
			instanceId,
			actionId: "approve_plan",
			payloadJson: '{"input":{}}',
		});
		const scheduled = buildProcessBrowse(deps, { status: "scheduled" });
		expect(scheduled.items).toMatchObject([
			{ kind: "process", item: { instanceId, attention: { kind: "scheduled_action" } } },
		]);
		expect(scheduled.facets.statusCounts).toMatchObject({
			all: 1,
			scheduled: 1,
			needs_attention: 0,
			waiting_on_others: 0,
		});
		const blockedReason = {
			code: "invalid_model_configuration",
			selection: null,
			summary: "Invalid model",
			detectedAt: "2026-04-25T08:00:00.000Z",
		} as const;
		deps.futureExecutions.update(action.id, { blockedReason });
		deps.futureExecutions.create({
			...common,
			kind: "launch",
			launcherId: "test.ui",
			payloadJson: "{}",
			blockedReason,
		});
		const blocked = buildProcessBrowse(deps, { status: "needs_attention" });
		expect(blocked.facets.statusCounts).toMatchObject({ all: 2, scheduled: 0, needs_attention: 2 });
		expect(blocked.pagination).toMatchObject({
			total: 2,
			processTotal: 1,
			futureExecutionTotal: 1,
		});
		expect(blocked.items.find((row) => row.kind === "process")?.item.attention?.kind).toBe(
			"blocked_action",
		);
		expect(blocked.items.find((row) => row.kind === "future")?.item.status).toBe("blocked");
	});
});
