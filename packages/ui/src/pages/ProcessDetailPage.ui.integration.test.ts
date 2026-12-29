import {
	DEFAULT_CONTINUE_PROMPT,
	type ProcessEvent,
	type ProcessInput,
	type ProcessInstance,
	type ProcessProject,
	type ProcessTurnAnnotation,
	type ProcessTurnRecord,
	type WorkerLease,
} from "@leitwerk-dev/domain";
import {
	createDurableWsFrame,
	type PiSessionEntry,
	type PrimaryPathSnapshot,
} from "@leitwerk-dev/protocol";
import type { ProcessActionModelPreview } from "@leitwerk-dev/protocol/http-contracts";
import {
	createCompactProcessDetailFixtureFactory,
	createTestQuestionRequest,
} from "@leitwerk-dev/test-support/fixtures";
import { mount, unmount } from "svelte";
import { get } from "svelte/store";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProcessDetailData } from "../lib/api.js";

const {
	mockDeleteFutureExecution,
	mockFetchProcessActionModelPreview,
	mockFetchProcessDetail,
	mockFetchTicketCreationTools,
	mockFetchInspectionTrace,
	mockWs,
	mockPostProcessAction,
	mockPostProcessRetry,
	mockPostProcessTurnContinue,
	mockLaunchTicketCreation,
	mockSubmitQuestionAnswers,
	mockUpdateScheduledAction,
} = vi.hoisted(() => ({
	mockDeleteFutureExecution: vi.fn(),
	mockFetchProcessActionModelPreview: vi.fn(),
	mockFetchProcessDetail: vi.fn(),
	mockFetchTicketCreationTools: vi.fn(),
	mockFetchInspectionTrace: vi.fn(),
	mockWs: (() => {
		let state = {
			status: "disconnected" as "connecting" | "connected" | "disconnected",
			serverVersion: null as string | null,
			reconnectCount: 0,
		};
		const subscribers = new Set<(value: typeof state) => void>();
		return {
			set(next: typeof state) {
				state = next;
				for (const subscriber of subscribers) {
					subscriber(state);
				}
			},
			subscribe(subscriber: (value: typeof state) => void) {
				subscribers.add(subscriber);
				subscriber(state);
				return () => subscribers.delete(subscriber);
			},
		};
	})(),
	mockPostProcessAction: vi.fn(),
	mockPostProcessRetry: vi.fn(),
	mockPostProcessTurnContinue: vi.fn(),
	mockLaunchTicketCreation: vi.fn(),
	mockSubmitQuestionAnswers: vi.fn(),
	mockUpdateScheduledAction: vi.fn(),
}));

vi.mock("../lib/api", () => ({
	fetchProcessActionModelPreview: mockFetchProcessActionModelPreview,
	fetchProcessDetail: async (...args: unknown[]) =>
		compactTestDetail(await mockFetchProcessDetail(...args)),
	fetchTicketCreationTools: mockFetchTicketCreationTools,
	fetchExecutionInspection: async (
		instanceId: string,
		recordId: string,
		section: string,
		...rest: unknown[]
	) =>
		section === "summary"
			? buildMockInspectionSummary(instanceId, recordId)
			: mockFetchInspectionTrace(instanceId, recordId, section, ...rest),
	postProcessAction: mockPostProcessAction,
	postProcessRetry: mockPostProcessRetry,
	postProcessTurnContinue: mockPostProcessTurnContinue,
	launchTicketCreation: mockLaunchTicketCreation,
	submitQuestionAnswers: mockSubmitQuestionAnswers,
	updateScheduledAction: mockUpdateScheduledAction,
	deleteFutureExecution: mockDeleteFutureExecution,
}));

vi.mock("../lib/ws.svelte", () => ({
	wsStore: { subscribe: mockWs.subscribe },
}));

import {
	clearPendingProcessToastFocus,
	queuePendingProcessToastFocus,
} from "../lib/process-toast-focus.svelte.js";
import { clearDetail, detailState, handleWsEvent } from "../lib/processes.svelte";
import { emptyLaunchConfiguration } from "../lib/test-fixtures.js";
import { dismissToast, handleToastFrame, openToast, toastStore } from "../lib/toasts.svelte.js";
import ProcessDetailPage from "./ProcessDetailPage.svelte";

const mountedApps: Array<ReturnType<typeof mount>> = [];
let scheduledFrameCallbacks = new Map<number, FrameRequestCallback>();

const ticketProcessGraph = {
	id: "ticket_issue_process",
	entryTurnIds: ["generate_plan"],
	reachableTurnIds: [
		"generate_plan",
		"plan_review",
		"implement",
		"run_llm_review",
		"address_review",
		"verify_build",
		"fix_build",
		"commit_and_complete",
		"implementation_review",
	],
	turnTransitions: {
		generate_plan: [{ nextTurnId: "plan_review", outcome: "plan_saved" }],
		plan_review: [
			{ nextTurnId: "generate_plan", trigger: "revision_requested" },
			{ nextTurnId: "implement", trigger: "plan_approved" },
		],
		implement: [{ nextTurnId: "run_llm_review", trigger: "handoff_review" }],
		run_llm_review: [
			{ nextTurnId: "address_review", outcome: "issues_found" },
			{ nextTurnId: "implementation_review", outcome: "no_issues" },
		],
		address_review: [{ nextTurnId: "verify_build" }],
		verify_build: [
			{ nextTurnId: "fix_build", outcome: "build_failing" },
			{ nextTurnId: "commit_and_complete", outcome: "build_passing" },
		],
		fix_build: [{ nextTurnId: "verify_build", outcome: "build_fixed" }],
		commit_and_complete: [
			{ nextTurnId: "implementation_review", trigger: "completion_policy_ready" },
		],
	},
};

const ticketProcessFlow = {
	processId: "ticket_issue_process",
	entryTurnIds: ["generate_plan"],
	spine: ["generate_plan", "plan_review", "implement", "implementation_review"],
	nodes: [
		{
			turnId: "generate_plan",
			description: "Draft plan",
			turnType: "llm" as const,
			role: "spine" as const,
			spineIndex: 0,
			anchorTurnId: null,
			isEntry: true,
		},
		{
			turnId: "plan_review",
			description: "Review plan",
			turnType: "human" as const,
			role: "spine" as const,
			spineIndex: 1,
			anchorTurnId: null,
			isEntry: false,
		},
		{
			turnId: "implement",
			description: "Implement",
			turnType: "llm" as const,
			role: "spine" as const,
			spineIndex: 2,
			anchorTurnId: null,
			isEntry: false,
		},
		{
			turnId: "implementation_review",
			description: "Review implementation",
			turnType: "human" as const,
			role: "spine" as const,
			spineIndex: 3,
			anchorTurnId: null,
			isEntry: false,
		},
		{
			turnId: "run_llm_review",
			description: "Run automated review",
			turnType: "llm" as const,
			role: "branch" as const,
			spineIndex: null,
			anchorTurnId: "implement",
			isEntry: false,
		},
		{
			turnId: "address_review",
			description: "Address review",
			turnType: "llm" as const,
			role: "branch" as const,
			spineIndex: null,
			anchorTurnId: "implement",
			isEntry: false,
		},
		{
			turnId: "verify_build",
			description: "Verify build",
			turnType: "automatic" as const,
			role: "branch" as const,
			spineIndex: null,
			anchorTurnId: "implement",
			isEntry: false,
		},
		{
			turnId: "fix_build",
			description: "Fix build",
			turnType: "llm" as const,
			role: "branch" as const,
			spineIndex: null,
			anchorTurnId: "implement",
			isEntry: false,
		},
		{
			turnId: "commit_and_complete",
			description: "Commit and complete",
			turnType: "automatic" as const,
			role: "branch" as const,
			spineIndex: null,
			anchorTurnId: "implement",
			isEntry: false,
		},
	],
	edges: [
		{
			from: "generate_plan",
			to: "plan_review",
			lifecycleStatus: null,
			kind: "forward" as const,
			label: "plan_saved",
		},
		{
			from: "plan_review",
			to: "implement",
			lifecycleStatus: null,
			kind: "forward" as const,
			label: "plan_approved",
		},
		{
			from: "plan_review",
			to: "generate_plan",
			lifecycleStatus: null,
			kind: "loopback" as const,
			label: "revision_requested",
		},
		{
			from: "implement",
			to: "run_llm_review",
			lifecycleStatus: null,
			kind: "branch" as const,
			label: "handoff_review",
		},
	],
	endStates: [{ lifecycleStatus: "aborted" as const, synthetic: true }],
};

class FakeResizeObserver {
	static instances: FakeResizeObserver[] = [];

	private readonly observedTargets = new Set<Element>();

	constructor(private readonly callback: ResizeObserverCallback) {
		FakeResizeObserver.instances.push(this);
	}

	observe(target: Element): void {
		this.observedTargets.add(target);
	}

	unobserve(target: Element): void {
		this.observedTargets.delete(target);
	}

	disconnect(): void {
		this.observedTargets.clear();
	}

	trigger(): void {
		this.callback([], this as unknown as ResizeObserver);
	}

	static reset(): void {
		FakeResizeObserver.instances = [];
	}

	static triggerAll(): void {
		for (const instance of FakeResizeObserver.instances) {
			instance.trigger();
		}
	}

	static triggerFor(target: Element): void {
		for (const instance of FakeResizeObserver.instances) {
			if (instance.observedTargets.has(target)) {
				instance.trigger();
			}
		}
	}
}

class FakeMutationObserver {
	static instances: FakeMutationObserver[] = [];

	private readonly observedTargets = new Map<Node, MutationObserverInit | undefined>();

	constructor(private readonly callback: MutationCallback) {
		FakeMutationObserver.instances.push(this);
	}

	observe(target: Node, options?: MutationObserverInit): void {
		this.observedTargets.set(target, options);
	}

	disconnect(): void {
		this.observedTargets.clear();
	}

	takeRecords(): MutationRecord[] {
		return [];
	}

	trigger(): void {
		this.callback([], this as unknown as MutationObserver);
	}

	static reset(): void {
		FakeMutationObserver.instances = [];
	}

	static triggerAll(): void {
		for (const instance of FakeMutationObserver.instances) {
			instance.trigger();
		}
	}

	static observedOptions(): MutationObserverInit[] {
		return FakeMutationObserver.instances.flatMap((instance) =>
			[...instance.observedTargets.values()].filter(
				(options): options is MutationObserverInit => options !== undefined,
			),
		);
	}
}

function createPrimaryPathSnapshot(): PrimaryPathSnapshot {
	return {
		instanceId: "agt_1",
		rebuiltAt: "2026-01-01T00:03:00Z",
		primaryPathEntries: [
			{
				id: "root-user",
				parentId: null,
				type: "message",
				timestamp: "2026-01-01T00:00:00Z",
				message: {
					role: "user",
					content: "Ship the requested change",
				},
			},
			{
				id: "assistant-plan",
				parentId: "root-user",
				type: "message",
				timestamp: "2026-01-01T00:02:00Z",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "## Plan\n\n- Inspect the repo\n- Patch the bug" }],
				},
			},
		],
		currentLeaf: { entryId: "assistant-plan", turnRecordId: "trn_1" },
		semanticEntryRefs: {
			rootEntry: { entryId: "root-user", turnRecordId: null },
			currentPrimaryPathLeaf: { entryId: "assistant-plan", turnRecordId: "trn_1" },
			plan: { entryId: "assistant-plan", turnRecordId: "trn_1" },
			review: null,
		},
		labels: {},
		turnAnnotations: [],
		detailRail: {
			keyPoints: [],
			futureTurns: [],
			currentPosition: null,
		},
		turnState: {
			currentTurnRecordId: null,
			workerState: "busy",
			isStreaming: false,
			activeTurn: null,
		},
	};
}

function createEmptyPrimaryPathSnapshot(): PrimaryPathSnapshot {
	return {
		instanceId: "agt_1",
		rebuiltAt: "2026-01-01T00:00:00Z",
		primaryPathEntries: [],
		currentLeaf: null,
		semanticEntryRefs: {
			rootEntry: null,
			currentPrimaryPathLeaf: null,
			plan: null,
			review: null,
		},
		labels: {},
		turnAnnotations: [],
		detailRail: {
			keyPoints: [],
			futureTurns: [],
			currentPosition: null,
		},
		turnState: {
			currentTurnRecordId: null,
			workerState: null,
			isStreaming: false,
			activeTurn: null,
		},
	};
}

function createBasePiSessionEntries() {
	return [
		{
			type: "message",
			id: "root-user",
			parentId: null,
			timestamp: "2026-01-01T00:00:00Z",
			message: {
				role: "user",
				content: "Ship the requested change",
			},
		},
		{
			type: "message",
			id: "assistant-plan",
			parentId: "root-user",
			timestamp: "2026-01-01T00:02:00Z",
			message: {
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "Inspect the repo carefully.\n" },
					{ type: "text", text: "## Plan\n\n- Inspect the repo\n- Patch the bug" },
				],
				usage: {
					input: 640,
					output: 180,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 820,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			},
		},
	];
}

type LegacyProcessDetailTestData = Omit<ProcessDetailData, "primaryPath"> & {
	primaryPath: import("@leitwerk-dev/protocol").PrimaryPathSnapshot;
	process: ProcessInstance;
	projects: ProcessProject[];
	inputs: ProcessInput[];
	events: ProcessEvent[];
	turnRecords: ProcessTurnRecord[];
	turnAnnotations: ProcessTurnAnnotation[];
	workerLease: WorkerLease | null;
	processGraph: typeof ticketProcessGraph;
	piSessionEntries: PiSessionEntry[];
};

let inspectionSource: LegacyProcessDetailTestData;
const compactFixtureFactory = createCompactProcessDetailFixtureFactory();

function compactTestDetail(
	input: ProcessDetailData | LegacyProcessDetailTestData,
): ProcessDetailData {
	if ("turnRecords" in input) inspectionSource = input;
	const compacted = compactFixtureFactory.compact(input);
	return {
		...compacted,
		questionRequests: input.questionRequests ?? compacted.questionRequests,
		recovery: input.recovery ?? compacted.recovery,
		startup: input.startup ?? compacted.startup,
		startupRecovery: input.startupRecovery ?? compacted.startupRecovery,
	};
}

function createFailedTurnRecovery(
	turnRecordId: string,
	overrides: Partial<
		ProcessDetailData["recovery"] extends infer Recovery ? NonNullable<Recovery> : never
	> = {},
) {
	return {
		turnRecordId,
		title: "Implement Fix needs attention",
		summary: "The turn failed and can be retried or continued.",
		defaultContinuePrompt: DEFAULT_CONTINUE_PROMPT,
		canContinue: true,
		supportsModelOverride: true,
		defaultModelProfileId: null,
		providerOptions: {},
		...overrides,
	};
}

function buildMockInspectionSummary(instanceId: string, turnRecordId: string) {
	const record = inspectionSource.turnRecords.find((record) => record.id === turnRecordId);
	const active = inspectionSource.primaryPath.turnState.activeTurn;
	const execution =
		record ??
		(active?.turnRecordId === turnRecordId
			? {
					id: turnRecordId,
					turnId: active.turnId,
					turnType: "llm",
					status: "running",
					attemptNumber: 1,
					startedAt: "2026-01-01T00:03:00Z",
					endedAt: null,
				}
			: null);
	if (!execution) throw new Error("Execution not found");
	const ids = inspectionSource.turnRecords.map((record) => record.id);
	const index = ids.indexOf(turnRecordId);
	return {
		instanceId,
		execution,
		origin: {
			summary: "Context origin not recorded",
			authoredMode: { state: "not_recorded", reason: "Legacy fixture" },
			startTarget: { state: "not_recorded", reason: "Legacy fixture" },
			conversation: { state: "not_recorded", reason: "Legacy fixture" },
			structuralPath: "primary",
		},
		startKind: { state: "not_recorded", reason: "Legacy fixture" },
		model: { state: "not_recorded", reason: "Legacy fixture" },
		usage: compactFixtureFactory.reasoningResponse(instanceId, turnRecordId).reasoning.usage,
		previousTurnRecordId: ids[index - 1] ?? null,
		nextTurnRecordId: ids[index + 1] ?? null,
		modelInputCount: 0,
	};
}
function buildMockReasoningResponse(requestInstanceId: string, turnRecordId: string) {
	const response = compactFixtureFactory.reasoningResponse(requestInstanceId, turnRecordId);
	const messages: import("@leitwerk-dev/protocol").InspectionTraceMessage[] = [];
	const add = (
		role: string,
		id: string,
		blocks: import("@leitwerk-dev/protocol").PiSessionContentBlock[],
	) =>
		messages.push({
			id,
			entryId: id,
			aliases: [],
			role,
			timestamp: "2026-01-01T00:00:00Z",
			blocks: blocks.map((content, index) => ({ id: id + ":" + index, content })),
			toolCallId: null,
			toolName: null,
			isError: false,
		});
	if (response.reasoning.piInput)
		add("user", turnRecordId + ":input", [
			{ type: "text", text: response.reasoning.piInput.fullPrompt },
		]);
	const blocks: import("@leitwerk-dev/protocol").PiSessionContentBlock[] = [];
	if (response.reasoning.assistant.thinking)
		blocks.push({ type: "thinking", thinking: response.reasoning.assistant.thinking });
	if (response.reasoning.assistant.text)
		blocks.push({ type: "text", text: response.reasoning.assistant.text });
	for (const tool of response.reasoning.toolCalls)
		blocks.push({
			type: "toolCall",
			id: tool.toolCallId,
			name: tool.toolName,
			arguments: tool.arguments ?? {},
		});
	if (blocks.length) add("assistant", turnRecordId + ":assistant", blocks);
	return {
		...response,
		messages,
		events: [],
		annotations: [],
		output: null,
		target: null,
		inheritedBoundary: null,
	};
}

function createProcessDetail(): LegacyProcessDetailTestData {
	return {
		process: {
			id: "agt_1",
			processId: "ticket_issue_process",
			selectedTurnId: null,
			lifecycleStatus: "completed",
			currentExecution: null,
			planRevision: 0,
			title: null,
			externalId: "PROJ-1",
			externalUrl: null,
			metadata: null,
			modelProfileId: null,
			paramsJson: null,
			stateJson: null,
			createdAt: "2026-01-01T00:00:00Z",
			updatedAt: "2026-01-01T00:10:00Z",
		},
		projects: [],
		inputs: [],
		events: [],
		leafOutcomeSnapshots: [],
		turnRecords: [
			{
				id: "trn_1",
				instanceId: "agt_1",
				turnId: "generate_plan",
				turnType: "llm",
				status: "succeeded",
				attemptNumber: 1,
				parentTurnRecordId: null,
				pathType: "primary",
				forkPiEntryId: null,
				resultPiEntryId: "assistant-plan",
				turnResultMarkdown: "## Plan\n\n- Inspect the repo\n- Patch the bug",
				errorSummary: null,
				errorClass: null,
				startedAt: "2026-01-01T00:01:00Z",
				endedAt: "2026-01-01T00:02:00Z",
			},
		],
		turnAnnotations: [],
		workerLease: null,
		processDisplayName: "PROJ-1",
		processGraph: ticketProcessGraph,
		processFlow: ticketProcessFlow,
		piSessionEntries: createBasePiSessionEntries(),
		definesLeafOutcome: false,
		actions: [],
		toolRenderers: [],
		modelConfiguration: {
			state: { kind: "ready" },
			availableProfiles: [],
			effectiveSelectedTurn: null,
			defaultModel: {
				processConfigModelProfileId: null,
				instanceModelProfileId: null,
				effectiveModelProfileId: null,
				source: "none",
			},
			turns: [],
		},
		runDetails: {
			systemPrompt: "You are a careful coding assistant.",
			appendSystemPrompt: "Always explain your work briefly.",
			availablePiToolNames: ["read", "bash", "edit", "write"],
			turns: [
				{
					turnId: "generate_plan",
					description: "Generate plan",
					activePiToolNames: ["read", "bash"],
					outcomeActions: [
						{
							name: "plan_saved",
							description: "Save the generated plan",
							parameters: [
								{
									name: "summary",
									type: "string",
									description: "Short summary of the plan",
									required: true,
								},
							],
						},
					],
				},
				{
					turnId: "implement_fix",
					description: "Implement fix",
					activePiToolNames: ["read", "bash", "edit"],
					outcomeActions: [],
				},
			],
		},
		launchConfiguration: emptyLaunchConfiguration(),
		primaryPath: createPrimaryPathSnapshot(),
	};
}

const firstReasoningFullPrompt = [
	"Process context for the planning turn.",
	"",
	"Operator request:",
	"First prompt input",
	"",
	"Return a concise plan.",
].join("\n");
const secondReasoningFullPrompt = [
	"Process context for the implementation turn.",
	"",
	"Operator request:",
	"Second prompt input",
	"",
	"Patch the implementation and report the result.",
].join("\n");

function createInspectionDetail(): ProcessDetailData {
	const detail = createProcessDetail();
	detail.turnRecords = [
		{
			...detail.turnRecords[0],
			resultPiEntryId: "tool-result-1",
			modelProfileId: "claude-sonnet-4",
		},
		{
			...detail.turnRecords[0],
			id: "trn_2",
			turnId: "implement_fix",
			parentTurnRecordId: "trn_1",
			forkPiEntryId: "tool-result-1",
			resultPiEntryId: "assistant-fix",
			modelProfileId: "gpt-5-mini",
			turnResultMarkdown: "## Fix\n\n- Applied the patch",
			errorSummary: null,
			errorClass: null,
			startedAt: "2026-01-01T00:03:00Z",
			endedAt: "2026-01-01T00:04:00Z",
		},
	];
	detail.inputs = [
		{
			id: "inp_1",
			instanceId: "agt_1",
			sequence: 1,
			source: "app_steer",
			kind: "instruction",
			target: null,
			bodyMarkdown: "First prompt input",
			receivedAt: "2026-01-01T00:00:55Z",
			consumedAt: "2026-01-01T00:00:58Z",
		},
		{
			id: "inp_2",
			instanceId: "agt_1",
			sequence: 2,
			source: "app_steer",
			kind: "instruction",
			target: null,
			bodyMarkdown: "Second prompt input",
			receivedAt: "2026-01-01T00:02:55Z",
			consumedAt: "2026-01-01T00:02:58Z",
		},
	];
	detail.events = [];
	detail.piSessionEntries = [
		{
			type: "message",
			id: "root-user",
			parentId: null,
			timestamp: "2026-01-01T00:01:00Z",
			message: {
				role: "user",
				content: firstReasoningFullPrompt,
			},
		},
		{
			type: "message",
			id: "assistant-plan",
			parentId: "root-user",
			timestamp: "2026-01-01T00:01:05Z",
			message: {
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "Need to inspect the repo.\n" },
					{ type: "toolCall", id: "tool_1", name: "read", arguments: { path: "README.md" } },
				],
				usage: {
					input: 1200,
					output: 340,
					cacheRead: 12,
					cacheWrite: 0,
					totalTokens: 1552,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			},
		},
		{
			type: "message",
			id: "tool-result-1",
			parentId: "assistant-plan",
			timestamp: "2026-01-01T00:01:09Z",
			message: {
				role: "toolResult",
				toolCallId: "tool_1",
				toolName: "read",
				content: [{ type: "text", text: "README contents" }],
				details: { ok: true },
				isError: false,
			},
		},
		{
			type: "message",
			id: "user-fix-prompt",
			parentId: "tool-result-1",
			timestamp: "2026-01-01T00:03:00Z",
			message: {
				role: "user",
				content: secondReasoningFullPrompt,
			},
		},
		{
			type: "message",
			id: "assistant-fix",
			parentId: "user-fix-prompt",
			timestamp: "2026-01-01T00:03:05Z",
			message: {
				role: "assistant",
				content: [{ type: "thinking", thinking: "Need to patch the implementation.\n" }],
				usage: {
					input: 980,
					output: 210,
					cacheRead: 0,
					cacheWrite: 14,
					totalTokens: 1204,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			},
		},
	];
	detail.primaryPath.primaryPathEntries = [
		detail.piSessionEntries[0] as PrimaryPathSnapshot["primaryPathEntries"][number],
		detail.piSessionEntries[1] as PrimaryPathSnapshot["primaryPathEntries"][number],
		detail.piSessionEntries[2] as PrimaryPathSnapshot["primaryPathEntries"][number],
		detail.piSessionEntries[3] as PrimaryPathSnapshot["primaryPathEntries"][number],
		detail.piSessionEntries[4] as PrimaryPathSnapshot["primaryPathEntries"][number],
	];
	detail.primaryPath.currentLeaf = { entryId: "assistant-fix", turnRecordId: "trn_2" };
	detail.primaryPath.semanticEntryRefs.currentPrimaryPathLeaf = {
		entryId: "assistant-fix",
		turnRecordId: "trn_2",
	};
	detail.primaryPath.semanticEntryRefs.plan = {
		entryId: "tool-result-1",
		turnRecordId: "trn_1",
	};
	return detail;
}

function createOperatorDecisionTraceIsolationDetail(): ProcessDetailData {
	const detail = createProcessDetail();
	detail.turnRecords = [
		{
			...detail.turnRecords[0],
			id: "trn_plan",
			modelProfileId: "claude-sonnet-4",
			turnResultMarkdown: "## Plan\n\n- Draft the implementation",
		},
		{
			...detail.turnRecords[0],
			id: "trn_decision",
			turnId: "implementation_decision",
			turnType: "human",
			resultPiEntryId: null,
			modelProfileId: null,
			turnResultMarkdown: null,
			errorSummary: null,
			errorClass: null,
			startedAt: "2026-01-01T00:03:00Z",
			endedAt: "2026-01-01T00:03:00Z",
		},
		{
			...detail.turnRecords[0],
			id: "trn_impl",
			turnId: "implement_fix",
			forkPiEntryId: "assistant-plan",
			resultPiEntryId: "assistant-fix",
			modelProfileId: "gpt-5-mini",
			turnResultMarkdown: "## Fix\n\n- Applied the patch",
			errorSummary: null,
			errorClass: null,
			startedAt: "2026-01-01T00:04:00Z",
			endedAt: "2026-01-01T00:05:00Z",
		},
	];
	detail.turnAnnotations = [
		{
			id: "tan_decision",
			instanceId: "agt_1",
			annotationType: "acceptance_state",
			annotationKey: "acceptance_state:trn_decision",
			references: [{ kind: "turn_record", turnRecordId: "trn_decision", role: "subject" }],
			payload: {
				actionId: "request_revision",
				actionLabel: "Request revision",
				acceptanceState: "requires_changes",
				submittedFields: [
					{
						fieldId: "message",
						label: "Revision notes",
						value: "Tighten the implementation.",
					},
				],
			},
			createdAt: "2026-01-01T00:03:00Z",
			updatedAt: "2026-01-01T00:03:00Z",
		},
	];
	detail.inputs = [
		{
			id: "inp_decision",
			instanceId: "agt_1",
			sequence: 1,
			source: "action_prompt",
			kind: "instruction",
			target: { semanticRef: "currentPrimaryPathLeaf" },
			bodyMarkdown: "Tighten the implementation.",
			receivedAt: "2026-01-01T00:03:30Z",
			consumedAt: "2026-01-01T00:03:55Z",
		},
	];
	detail.piSessionEntries = [
		{
			type: "message",
			id: "root-user",
			parentId: null,
			timestamp: "2026-01-01T00:00:00Z",
			message: {
				role: "user",
				content: "Ship the requested change",
			},
		},
		{
			type: "message",
			id: "assistant-plan",
			parentId: "root-user",
			timestamp: "2026-01-01T00:01:05Z",
			message: {
				role: "assistant",
				content: [{ type: "thinking", thinking: "Plan the implementation.\n" }],
				usage: {
					input: 420,
					output: 120,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 540,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			},
		},
		{
			type: "message",
			id: "assistant-fix",
			parentId: "assistant-plan",
			timestamp: "2026-01-01T00:04:05Z",
			message: {
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "Patch the code carefully.\n" },
					{ type: "text", text: "Applied the patch" },
				],
				usage: {
					input: 210,
					output: 64,
					cacheRead: 8,
					cacheWrite: 0,
					totalTokens: 282,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			},
		},
	];
	detail.primaryPath.primaryPathEntries = [
		detail.piSessionEntries[0] as PrimaryPathSnapshot["primaryPathEntries"][number],
		detail.piSessionEntries[1] as PrimaryPathSnapshot["primaryPathEntries"][number],
		detail.piSessionEntries[2] as PrimaryPathSnapshot["primaryPathEntries"][number],
	];
	detail.primaryPath.currentLeaf = { entryId: "assistant-fix", turnRecordId: "trn_impl" };
	detail.primaryPath.semanticEntryRefs.currentPrimaryPathLeaf = {
		entryId: "assistant-fix",
		turnRecordId: "trn_impl",
	};
	detail.primaryPath.semanticEntryRefs.plan = {
		entryId: "assistant-plan",
		turnRecordId: "trn_plan",
	};
	return detail;
}

function setSingleTextareaActionForm(
	action: ProcessDetailData["actions"][number],
	label: string,
	options: { formId?: string; primaryPrompt?: boolean; required?: boolean } = {},
) {
	action.form = {
		id: options.formId ?? action.id,
		fields: [
			{
				id: "message",
				label,
				kind: "textarea",
				...(options.primaryPrompt ? { primaryPrompt: true } : {}),
				...(options.required ? { required: true } : {}),
			},
		],
	};
}

function createActionRequiredDetail(): ProcessDetailData {
	const detail = createInspectionDetail();
	detail.actions = [
		{
			id: "approve_patch",
			label: "Approve patch",
			description: "Approve the implementation and continue.",
			preview: {
				kind: "turn",
				turnId: "implement_fix",
				turnKind: "llm",
				description: "Implement the next revision",
			},
			supportsScheduling: true,
			supportsNextTurnModelOverride: true,
		},
	];
	detail.process.selectedTurnId = "implementation_review";
	detail.process.lifecycleStatus = "waiting";
	detail.selectedTurn = {
		turnId: "implementation_review",
		kind: "human",
		description: "Review implementation",
		commentary: "Choose what should happen after reviewing the implementation.",
		externalTriggers: [],
	};
	detail.modelConfiguration = {
		availableProfiles: [
			{
				id: "claude-sonnet-4",
				label: "claude-sonnet-4 — anthropic/claude-sonnet-4",
				description: "High quality.",
				availability: "available",
			},
			{
				id: "gpt-5-mini",
				label: "gpt-5-mini — openai/gpt-5-mini",
				description: "Fast.",
				availability: "available",
			},
		],
		effectiveSelectedTurn: null,
		defaultModel: {
			processConfigModelProfileId: null,
			instanceModelProfileId: "claude-sonnet-4",
			effectiveModelProfileId: "claude-sonnet-4",
			source: "instance",
		},
		turns: [
			{
				turnId: "implement_fix",
				description: "Implement the next revision",
				processConfigModelProfileId: null,
				instanceModelProfileId: null,
				effectiveConfiguredModelProfileId: null,
				source: "default",
			},
		],
	};
	return detail;
}

function createActionRequiredDetailWithMultipleActions(): ProcessDetailData {
	const detail = createActionRequiredDetail();
	const primaryAction = detail.actions[0];
	if (!primaryAction) {
		throw new Error("expected base action");
	}
	detail.actions = [
		primaryAction,
		{
			id: "request_revision",
			label: "Request revision",
			description: "Ask for another pass.",
			preview: {
				kind: "turn",
				turnId: "review_from_fallback",
				turnKind: "llm",
				description: "Review from fallback",
			},
			supportsScheduling: false,
			supportsNextTurnModelOverride: true,
		},
	];
	return detail;
}

function createSplitApprovalDetail() {
	const detail = createActionRequiredDetailWithMultipleActions();
	const [, revise] = detail.actions;
	if (!revise) throw new Error("Expected a revision action");
	setSingleTextareaActionForm(revise, "Revision notes", { required: true });
	return detail;
}

function createActionRequiredDetailWithPromptForms(): ProcessDetailData {
	const detail = createActionRequiredDetailWithMultipleActions();
	const approve = detail.actions[0];
	const revise = detail.actions[1];
	if (!approve || !revise) throw new Error("expected two actions");
	approve.form = {
		id: "approve_patch",
		title: "Approve patch",
		fields: [
			{
				id: "approvalPrompt",
				label: "Approval prompt",
				kind: "textarea",
				primaryPrompt: true,
			},
			{ id: "approvalNote", label: "Approval note", kind: "text" },
		],
	};
	revise.form = {
		id: "request_revision",
		title: "Request revision",
		fields: [
			{
				id: "revisionPrompt",
				label: "Revision prompt",
				kind: "textarea",
				primaryPrompt: true,
			},
			{ id: "revisionNote", label: "Revision note", kind: "text" },
		],
	};
	return detail;
}

function createScheduledActionRailDetail(): ProcessDetailData {
	const detail = createActionRequiredDetail();
	detail.actions = [];
	detail.scheduledAction = {
		id: "fut_1",
		nextRunAt: "2026-01-01T01:00:00Z",
		actionId: "approve_patch",
		actionLabel: "Approve patch",
		input: {},
		nextTurnModelProfileId: "gpt-5-mini",
		action: {
			id: "approve_patch",
			label: "Approve patch",
			description: "Approve the implementation and continue.",
			preview: {
				kind: "turn",
				turnId: "implement_fix",
				turnKind: "llm",
				description: "Implement the next revision",
			},
			supportsScheduling: true,
			supportsNextTurnModelOverride: true,
		},
	};
	return detail;
}

function createBlockedScheduledActionRailDetail(): ProcessDetailData {
	const detail = createScheduledActionRailDetail();
	if (!detail.scheduledAction) throw new Error("expected scheduled action");
	detail.scheduledAction.status = "blocked";
	detail.scheduledAction.blockedReason = {
		code: "model_unavailable",
		selection: {
			modelProfileId: "gpt-5-mini",
			provenance: { kind: "explicit", source: "action_override" },
		},
		summary: "The selected model is unavailable",
		detectedAt: "2026-01-01T00:00:00Z",
		availabilityRevision: 2,
	};
	return detail;
}

function createExternalTriggerRailDetail(): ProcessDetailData {
	const detail = createInspectionDetail();
	detail.process.selectedTurnId = "await_review_file";
	detail.process.lifecycleStatus = "waiting";
	detail.selectedTurn = {
		turnId: "await_review_file",
		kind: "external",
		description: "Watch the configured review file for the next revision request",
		commentary: "The process is paused until an outside system triggers the next step.",
		externalTriggers: [
			{
				id: "review_file",
				kind: "human_action_external_trigger",
				label: "Configured review file",
				description: "Write revision notes to the watched file.",
			},
		],
	};
	return detail;
}

function createActionRequiredDetailWithLeafOutcome(): ProcessDetailData {
	const detail = createActionRequiredDetail();
	detail.definesLeafOutcome = true;
	detail.leafOutcomeSnapshots = [
		{
			id: "los_patch",
			instanceId: detail.process.id,
			leafEntryId: "assistant-fix",
			turnRecordId: "trn_2",
			rendererId: null,
			schemaVersion: null,
			props: {},
			fallbackMarkdown: "## Patch summary\n\nReady for review.",
			status: "ready",
			warningCode: null,
			warningMessage: null,
			anchoredAt: "2026-01-01T00:04:30Z",
			createdAt: "2026-01-01T00:04:31Z",
		},
	];
	return detail;
}

function createAbortedDetail(): ProcessDetailData {
	const detail = createActionRequiredDetail();
	detail.process.lifecycleStatus = "aborted";
	detail.process.updatedAt = "2026-01-01T00:10:00Z";
	return detail;
}

function createContinuableFailedDetail(): ProcessDetailData {
	const detail = createInspectionDetail();
	detail.process.selectedTurnId = "implement_fix";
	detail.process.lifecycleStatus = "error";
	detail.process.currentExecution = { kind: "worker_start", id: "tsr_2" };
	detail.recovery = createFailedTurnRecovery("trn_2");
	detail.turnRecords[1] = {
		...detail.turnRecords[1],
		status: "failed",
		resultPiEntryId: null,
		errorSummary: "Turn 'implement_fix' prompt failed: exceeded inactivity timeout after 300000ms",
		errorClass: "llm_error",
		endedAt: "2026-01-01T00:04:30Z",
	};
	detail.actions = [];
	detail.selectedTurn = null;
	return detail;
}

function createContinuableFailedDetailWithHistoricalLeafOutcome(): ProcessDetailData {
	const detail = createInspectionDetail();
	detail.process.selectedTurnId = "implement_fix";
	detail.process.lifecycleStatus = "error";
	detail.process.currentExecution = { kind: "worker_start", id: "tsr_3" };
	detail.recovery = createFailedTurnRecovery("trn_3");
	detail.actions = [];
	detail.definesLeafOutcome = true;
	detail.selectedTurn = {
		turnId: "implement_fix",
		kind: "llm",
		description: "Implement change",
		commentary: null,
		externalTriggers: [],
	};
	detail.turnRecords = [
		detail.turnRecords[0],
		detail.turnRecords[1],
		{
			id: "trn_review",
			instanceId: "agt_1",
			turnId: "implementation_decision",
			turnType: "human",
			status: "succeeded",
			attemptNumber: 1,
			parentTurnRecordId: null,
			pathType: "primary",
			forkPiEntryId: null,
			resultPiEntryId: null,
			modelProfileId: null,
			turnResultMarkdown: null,
			errorSummary: null,
			errorClass: null,
			startedAt: "2026-01-01T00:04:35Z",
			endedAt: "2026-01-01T00:04:35Z",
		},
		{
			...detail.turnRecords[1],
			id: "trn_3",
			parentTurnRecordId: null,
			attemptNumber: 1,
			status: "failed",
			resultPiEntryId: null,
			errorSummary:
				"Turn 'implement_fix' prompt failed: exceeded inactivity timeout after 300000ms",
			errorClass: "llm_error",
			startedAt: "2026-01-01T00:05:00Z",
			endedAt: "2026-01-01T00:06:30Z",
		},
	];
	detail.leafOutcomeSnapshots = [
		{
			id: "los_patch",
			instanceId: detail.process.id,
			leafEntryId: "assistant-fix",
			turnRecordId: "trn_2",
			rendererId: null,
			schemaVersion: null,
			props: {},
			fallbackMarkdown: "## Patch summary\n\nReady for review.",
			status: "ready",
			warningCode: null,
			warningMessage: null,
			anchoredAt: "2026-01-01T00:04:30Z",
			createdAt: "2026-01-01T00:04:31Z",
		},
	];
	return detail;
}

function createWorkerFailedDetail(): ProcessDetailData {
	const detail = createInspectionDetail();
	detail.process.selectedTurnId = "generate_plan";
	detail.process.lifecycleStatus = "error";
	detail.process.currentExecution = null;
	detail.actions = [];
	detail.selectedTurn = {
		turnId: "generate_plan",
		kind: "llm",
		description: "Generate plan",
		commentary: null,
		externalTriggers: [],
	};
	detail.events = [
		{
			id: "evt_worker_failed",
			instanceId: detail.process.id,
			eventType: "worker_failed",
			data: {
				message: "Worker timed out during startup",
				errorCode: "startup_timeout",
				errorClass: "infrastructure",
				selectedTurnId: "generate_plan",
			},
			createdAt: "2026-01-01T00:04:45Z",
		},
	];
	return detail;
}

function createPreStreamingActiveDetail(): ProcessDetailData {
	const detail = createProcessDetail();
	detail.process.lifecycleStatus = "active";
	detail.process.selectedTurnId = "generate_plan";
	detail.process.currentExecution = null;
	detail.turnRecords = [];
	detail.piSessionEntries = [
		{
			type: "message",
			id: "root-user",
			parentId: null,
			timestamp: "2026-01-01T00:00:00Z",
			message: {
				role: "user",
				content: "Ship the requested change",
			},
		},
	];
	detail.primaryPath.primaryPathEntries = [
		detail.piSessionEntries[0] as PrimaryPathSnapshot["primaryPathEntries"][number],
	];
	detail.primaryPath.currentLeaf = { entryId: "root-user", turnRecordId: null };
	detail.primaryPath.semanticEntryRefs.currentPrimaryPathLeaf = {
		entryId: "root-user",
		turnRecordId: null,
	};
	detail.primaryPath.turnState = {
		currentTurnRecordId: null,
		workerState: "busy",
		isStreaming: false,
		activeTurn: null,
	};
	return detail;
}

function createLiveReasoningTransitionDetail(): ProcessDetailData {
	const detail = createProcessDetail();
	detail.process.lifecycleStatus = "active";
	detail.process.currentExecution = { kind: "worker_start", id: "tsr_live" };
	detail.turnRecords = [
		{
			...detail.turnRecords[0],
			id: "trn_live",
			status: "running",
			forkPiEntryId: "root-user",
			resultPiEntryId: null,
			modelProfileId: "claude-sonnet-4",
			turnResultMarkdown: null,
			endedAt: null,
		},
	];
	detail.piSessionEntries = [
		{
			type: "message",
			id: "root-user",
			parentId: null,
			timestamp: "2026-01-01T00:00:00Z",
			message: {
				role: "user",
				content: "Ship the requested change",
			},
		},
	];
	detail.primaryPath.primaryPathEntries = [
		detail.piSessionEntries[0] as PrimaryPathSnapshot["primaryPathEntries"][number],
	];
	detail.primaryPath.currentLeaf = { entryId: "root-user", turnRecordId: null };
	detail.primaryPath.semanticEntryRefs.currentPrimaryPathLeaf = {
		entryId: "root-user",
		turnRecordId: null,
	};
	detail.primaryPath.turnState = {
		currentTurnRecordId: "trn_live",
		workerState: "busy",
		isStreaming: true,
		activeTurn: {
			turnRecordId: "trn_live",
			turnId: "generate_plan",
			turnType: "llm",
			pathType: "primary",
			startedAt: "2026-01-01T00:01:00Z",
			assistant: {
				text: "",
				thinking: "Keep this live reasoning intact.\nNothing should disappear after commit.",
				lastUpdatedAt: "2026-01-01T00:01:10Z",
			},
			toolCalls: [],
			traceItems: [
				{
					kind: "thinking",
					text: "Keep this live reasoning intact.\nNothing should disappear after commit.",
				},
			],
			usage: {
				input: 220,
				output: 80,
				cacheRead: 400,
				cacheWrite: 40,
				totalTokens: 740,
				cost: {
					input: 0.0044,
					output: 0.0048,
					cacheRead: 0.004,
					cacheWrite: 0.0016,
					total: 0.0148,
				},
			},
			eventWindowTruncated: false,
		},
	};
	return detail;
}

function createQuestionRequestDetail(): ProcessDetailData {
	const detail = createLiveReasoningTransitionDetail();
	detail.questionRequests = [
		createTestQuestionRequest({ turnRecordId: "trn_live", askedAt: "2026-01-01T00:01:15Z" }),
	];
	return detail;
}

function createReplacementQuestionRequestDetail(): ProcessDetailData {
	const detail = createLiveReasoningTransitionDetail();
	detail.questionRequests = [
		createTestQuestionRequest({
			id: "qst_1",
			turnRecordId: "trn_live",
			status: "answered",
			answers: ["Use the existing tracker"],
			askedAt: "2026-01-01T00:01:15Z",
			answeredAt: "2026-01-01T00:01:30Z",
		}),
		createTestQuestionRequest({
			id: "qst_2",
			toolCallId: "tool-question-2",
			turnRecordId: "trn_live",
			askedAt: "2026-01-01T00:01:45Z",
		}),
	];
	return detail;
}

function createCommittedReasoningTransitionDetail(): ProcessDetailData {
	const detail = createProcessDetail();
	detail.turnRecords = [
		{
			...detail.turnRecords[0],
			id: "trn_live",
			forkPiEntryId: "root-user",
			resultPiEntryId: "assistant-final",
			modelProfileId: "claude-sonnet-4",
			turnResultMarkdown: "## Plan\n\nCommitted answer",
		},
	];
	detail.piSessionEntries = [
		{
			type: "message",
			id: "root-user",
			parentId: null,
			timestamp: "2026-01-01T00:00:00Z",
			message: {
				role: "user",
				content: "Ship the requested change",
			},
		},
		{
			type: "message",
			id: "assistant-final",
			parentId: "root-user",
			timestamp: "2026-01-01T00:02:00Z",
			message: {
				role: "assistant",
				content: [
					{
						type: "thinking",
						thinking: "Keep this live reasoning intact.\nNothing should disappear after commit.",
					},
					{ type: "text", text: "Committed answer" },
				],
				usage: {
					input: 400,
					output: 120,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 520,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			},
		},
	];
	detail.primaryPath.primaryPathEntries = [
		detail.piSessionEntries[0] as PrimaryPathSnapshot["primaryPathEntries"][number],
		detail.piSessionEntries[1] as PrimaryPathSnapshot["primaryPathEntries"][number],
	];
	detail.primaryPath.currentLeaf = { entryId: "assistant-final", turnRecordId: "trn_live" };
	detail.primaryPath.semanticEntryRefs.currentPrimaryPathLeaf = {
		entryId: "assistant-final",
		turnRecordId: "trn_live",
	};
	detail.primaryPath.semanticEntryRefs.plan = {
		entryId: "assistant-final",
		turnRecordId: "trn_live",
	};
	detail.primaryPath.turnState = {
		currentTurnRecordId: null,
		workerState: null,
		isStreaming: false,
		activeTurn: null,
	};
	return detail;
}

function createCommittedActionRequiredTransitionDetail(): ProcessDetailData {
	const detail = createCommittedReasoningTransitionDetail();
	detail.actions = [
		{
			id: "approve_plan",
			label: "Approve plan",
			description: "Approve the current result and continue.",
			preview: {
				kind: "turn",
				turnId: "implement_fix",
				turnKind: "llm",
				description: "Implement the next revision",
			},
			supportsScheduling: true,
			supportsNextTurnModelOverride: true,
		},
	];
	detail.process.lifecycleStatus = "waiting";
	detail.process.selectedTurnId = "implementation_review";
	detail.selectedTurn = {
		turnId: "implementation_review",
		kind: "human",
		description: "Review implementation",
		commentary: "Choose what should happen after reviewing the implementation.",
		externalTriggers: [],
	};
	return detail;
}

function createActionModelPreview(
	overrides: Partial<ProcessActionModelPreview> = {},
): ProcessActionModelPreview {
	return {
		kind: "llm_turn",
		turnId: "implement_fix",
		description: "Implement the next revision",
		resolvedModel: {
			status: "resolved",
			modelProfileId: "claude-sonnet-4",
			source: "instance_default",
			error: null,
		},
		warmPromptCache: {
			previousModelProfileId: "claude-sonnet-4",
			compatibleModelProfileIds: ["claude-sonnet-4"],
			expiresAt: "2099-01-01T00:00:00.000Z",
		},
		...overrides,
	};
}

function installViewportMetrics(
	element: HTMLDivElement,
	initial: { clientHeight: number; scrollHeight: number },
): {
	getScrollTop: () => number;
	setScrollTop: (value: number) => void;
	setScrollHeight: (value: number) => void;
} {
	const clientHeight = initial.clientHeight;
	let scrollHeight = initial.scrollHeight;
	let scrollTop = 0;
	const clampScrollTop = (value: number) =>
		Math.max(0, Math.min(Number(value), Math.max(scrollHeight - clientHeight, 0)));

	Object.defineProperty(element, "clientHeight", {
		configurable: true,
		get: () => clientHeight,
	});
	Object.defineProperty(element, "scrollHeight", {
		configurable: true,
		get: () => scrollHeight,
	});
	Object.defineProperty(element, "scrollTop", {
		configurable: true,
		get: () => scrollTop,
		set: (value: number) => {
			scrollTop = clampScrollTop(value);
		},
	});
	Object.defineProperty(element, "scrollTo", {
		configurable: true,
		value: ({ top }: { top?: number }) => {
			scrollTop = clampScrollTop(top ?? 0);
		},
	});

	return {
		getScrollTop: () => scrollTop,
		setScrollTop: (value: number) => {
			scrollTop = clampScrollTop(value);
		},
		setScrollHeight: (value: number) => {
			scrollHeight = value;
			scrollTop = clampScrollTop(scrollTop);
		},
	};
}

function installElementLayoutMetrics(
	element: HTMLElement,
	layout: { top: number; height: number; offsetParent?: HTMLElement | null },
) {
	Object.defineProperty(element, "offsetTop", {
		configurable: true,
		get: () => layout.top,
	});
	Object.defineProperty(element, "offsetHeight", {
		configurable: true,
		get: () => layout.height,
	});
	if ("offsetParent" in layout) {
		Object.defineProperty(element, "offsetParent", {
			configurable: true,
			get: () => layout.offsetParent ?? null,
		});
	}
}

function installAnchorLayoutMetrics(
	root: HTMLElement,
	layouts: Record<string, { top: number; height: number }>,
) {
	for (const [anchorId, layout] of Object.entries(layouts)) {
		const element = root.querySelector<HTMLElement>(`[data-anchor-id="${anchorId}"]`);
		if (!element) {
			throw new Error(`Expected anchor layout element for ${anchorId}`);
		}
		installElementLayoutMetrics(element, layout);
	}
}

async function installActionChronicleLayout(
	target: HTMLElement,
	viewport: HTMLDivElement,
	actionHeight: number,
) {
	const metrics = installViewportMetrics(viewport, { clientHeight: 900, scrollHeight: 2_400 });
	await flushUi();
	installAnchorLayoutMetrics(target, {
		"chronicle-prompt": { top: 0, height: 180 },
		"chronicle-turn-trn_1": { top: 500, height: 320 },
		"chronicle-turn-trn_2": { top: 1_500, height: 320 },
		"chronicle-action-section": { top: 2_250, height: actionHeight },
	});
	FakeResizeObserver.triggerAll();
	await flushUi();
	return metrics;
}

async function scrollToCompactActionComposer(
	target: HTMLElement,
	viewport: HTMLDivElement,
	metrics: ReturnType<typeof installViewportMetrics>,
) {
	metrics.setScrollTop(1_000);
	viewport.dispatchEvent(new Event("scroll"));
	await flushUi();
	return target.querySelector('[data-section="compact-action-composer"]');
}

async function flushUi(): Promise<void> {
	await Promise.resolve();
	await Promise.resolve();
	for (let i = 0; i < 5; i += 1) {
		if (vi.getTimerCount() > 0) {
			vi.advanceTimersByTime(0);
			await Promise.resolve();
		}
		const callbacks = [...scheduledFrameCallbacks.entries()];
		if (callbacks.length === 0 && vi.getTimerCount() === 0) {
			break;
		}
		scheduledFrameCallbacks = new Map();
		for (const [, callback] of callbacks) {
			callback(Date.now());
		}
		await Promise.resolve();
	}
	for (let i = 0; i < 10; i++) await Promise.resolve();
}

async function mountSubjectWithCurrentMocks() {
	const target = document.createElement("div");
	document.body.appendChild(target);
	const app = mount(ProcessDetailPage, {
		target,
		props: { instanceId: "agt_1" },
	});
	mountedApps.push(app);

	const viewport = target.querySelector<HTMLDivElement>('[data-role="chronicle-scroll"]');
	if (!viewport) {
		throw new Error("Expected chronicle viewport to be rendered");
	}

	return {
		target,
		viewport,
	};
}

async function mountSubject(
	detail: ProcessDetailData,
	options: { preserveActionModelPreviewMock?: boolean } = {},
) {
	mockFetchProcessDetail.mockReset();
	mockFetchProcessDetail.mockResolvedValue(detail);
	if (!options.preserveActionModelPreviewMock) {
		mockFetchProcessActionModelPreview.mockReset();
		mockFetchProcessActionModelPreview.mockResolvedValue(createActionModelPreview());
	}
	return mountSubjectWithCurrentMocks();
}

function queryRecoveryAction(
	target: HTMLElement,
	action: "continue-failed-turn" | "retry-failed-turn",
	turnRecordId = "trn_2",
) {
	return target.querySelector<HTMLButtonElement>(
		`[data-action="${action}"][data-turn-record-id="${turnRecordId}"]`,
	);
}

function requireRecoveryAction(
	target: HTMLElement,
	action: "continue-failed-turn" | "retry-failed-turn",
	turnRecordId = "trn_2",
) {
	const button = queryRecoveryAction(target, action, turnRecordId);
	if (!button) {
		throw new Error(`expected ${action} button for ${turnRecordId}`);
	}
	return button;
}

function requireContinuePromptField(target: HTMLElement) {
	const field = target.querySelector<HTMLTextAreaElement>('[data-field="continue-prompt"]');
	if (!field) {
		throw new Error("expected continue prompt field");
	}
	return field;
}

function editContinuePrompt(target: HTMLElement, value: string) {
	const field = requireContinuePromptField(target);
	field.value = value;
	field.dispatchEvent(new Event("input", { bubbles: true }));
	return field;
}

async function clickRecoveryAction(
	target: HTMLElement,
	action: "continue-failed-turn" | "retry-failed-turn",
	turnRecordId = "trn_2",
) {
	requireRecoveryAction(target, action, turnRecordId).click();
	await flushUi();
}

const originalScrollIntoView = Object.getOwnPropertyDescriptor(
	HTMLElement.prototype,
	"scrollIntoView",
);

beforeEach(() => {
	mockPostProcessAction.mockReset();
	mockPostProcessRetry.mockReset();
	mockPostProcessTurnContinue.mockReset();
	mockFetchTicketCreationTools.mockReset();
	mockFetchTicketCreationTools.mockResolvedValue([
		{
			name: "tracker_create_issue",
			displayName: "Issue tracker",
		},
	]);
	mockLaunchTicketCreation.mockReset();
	mockSubmitQuestionAnswers.mockReset();
	mockFetchInspectionTrace.mockReset();
	mockFetchInspectionTrace.mockImplementation(
		async (requestInstanceId: string, turnRecordId: string) =>
			buildMockReasoningResponse(requestInstanceId, turnRecordId),
	);

	mockUpdateScheduledAction.mockReset();
	mockUpdateScheduledAction.mockResolvedValue({ kind: "success" });
	vi.useFakeTimers();
	mockWs.set({ status: "disconnected", serverVersion: null, reconnectCount: 0 });
	window.history.replaceState(null, "", "/processes/agt_1");
	window.dispatchEvent(new PopStateEvent("popstate"));
	clearPendingProcessToastFocus();

	let frameId = 0;
	scheduledFrameCallbacks = new Map();
	vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
		const id = ++frameId;
		scheduledFrameCallbacks.set(id, callback);
		return id;
	});
	vi.stubGlobal("cancelAnimationFrame", (id: number) => {
		scheduledFrameCallbacks.delete(id);
	});
	vi.stubGlobal("ResizeObserver", FakeResizeObserver);
	vi.stubGlobal("MutationObserver", FakeMutationObserver);
	Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
		configurable: true,
		value: vi.fn(),
	});
});

afterEach(async () => {
	for (const app of mountedApps.splice(0)) {
		await unmount(app);
	}
	clearPendingProcessToastFocus();
	clearDetail();
	for (const toast of get(toastStore)) dismissToast(toast.id);
	scheduledFrameCallbacks = new Map();
	FakeResizeObserver.reset();
	FakeMutationObserver.reset();
	document.body.innerHTML = "";
	window.history.replaceState(null, "", "/");
	window.dispatchEvent(new PopStateEvent("popstate"));
	if (originalScrollIntoView)
		Object.defineProperty(HTMLElement.prototype, "scrollIntoView", originalScrollIntoView);
	else Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	vi.clearAllMocks();
	vi.useRealTimers();
});

describe("ProcessDetailPage", () => {
	it("keeps a bounded streamed answer visible alongside preceding reasoning", async () => {
		const detail = createLiveReasoningTransitionDetail();
		const activeTurn = detail.primaryPath.turnState.activeTurn;
		if (!activeTurn) throw new Error("Expected a live turn");
		activeTurn.assistant.text = `${"Earlier response. ".repeat(100)}Latest response.`;
		const { target } = await mountSubject(detail);
		await flushUi();
		const live = target.querySelector('[data-section="live-tail"]');
		expect(live?.getAttribute("data-live-state")).toBe("thinking");
		expect(live?.querySelector('[data-section="thinking-preview"]')?.textContent).toContain(
			"Keep this live reasoning intact.",
		);
		const answer = live?.querySelector(".live-result p")?.textContent ?? "";
		expect(answer).toContain("Latest response.");
		expect(answer.length).toBeLessThanOrEqual(1024);
		expect(mockFetchInspectionTrace).not.toHaveBeenCalled();
	});

	it("loads live history only on expansion and reconnects only while it stays open", async () => {
		const { target } = await mountSubject(createLiveReasoningTransitionDetail());
		await flushUi();
		expect(mockFetchInspectionTrace).not.toHaveBeenCalled();
		mockWs.set({ status: "connected", serverVersion: null, reconnectCount: 1 });
		await flushUi();
		expect(mockFetchInspectionTrace).not.toHaveBeenCalled();
		target.querySelector<HTMLButtonElement>('[data-action="open-reasoning-details"]')?.click();
		await flushUi();
		expect(mockFetchInspectionTrace).toHaveBeenCalledTimes(1);
		const restored = buildMockReasoningResponse("agt_1", "trn_live");
		const pending = Promise.withResolvers<typeof restored>();
		mockFetchInspectionTrace.mockImplementationOnce(() => pending.promise);
		mockWs.set({ status: "connected", serverVersion: null, reconnectCount: 2 });
		await flushUi();
		expect(mockFetchInspectionTrace).toHaveBeenCalledTimes(2);
		expect(target.textContent).toContain("Keep this live reasoning intact.");
		expect(target.querySelector("[data-section=process-inspector]")).toBeTruthy();
		target.querySelector<HTMLButtonElement>('[data-action="return-to-process"]')?.click();
		await flushUi();
		pending.resolve(restored);
		mockWs.set({ status: "connected", serverVersion: null, reconnectCount: 3 });
		await flushUi();
		expect(mockFetchInspectionTrace).toHaveBeenCalledTimes(2);
		expect(target.querySelector('[data-section="process-inspector"]')).toBeNull();
	});

	it("keeps the overlay open when completion overtakes a delayed live recovery response", async () => {
		const { target } = await mountSubject(createLiveReasoningTransitionDetail());
		await flushUi();
		const stale = buildMockReasoningResponse("agt_1", "trn_live");
		const pending = Promise.withResolvers<typeof stale>();
		mockFetchInspectionTrace.mockImplementationOnce(() => pending.promise);
		target.querySelector<HTMLButtonElement>('[data-action="open-reasoning-details"]')?.click();
		await flushUi();
		const committed = compactTestDetail(createCommittedReasoningTransitionDetail());
		detailState.set({ data: committed, loading: false, error: null, loadedAtMs: Date.now() });
		await flushUi();
		expect(mockFetchInspectionTrace).toHaveBeenCalledTimes(2);
		stale.reasoning.assistant.thinking = "Stale live response";
		pending.resolve(stale);
		await flushUi();
		expect(target.querySelector('[data-section="process-inspector"]')).toBeTruthy();
		expect(target.textContent).toContain("Nothing should disappear after commit.");
		expect(target.textContent).not.toContain("Stale live response");
	});
	it("renders authoritative startup history and remediation inside the Chronicle", async () => {
		const recovery = {
			startRecordId: "str_failed",
			kind: "bootstrap_failed" as const,
			action: "retry_startup" as const,
			defaultModelProfileId: null,
			providerOptions: {},
			title: "Worker startup failed",
			summary: "Worker timed out while preparing the workspace",
		};
		const detail = compactTestDetail({
			...createProcessDetail(),
			startup: {
				authoritativeAttemptId: null,
				recovery,
				attempts: [
					{
						startRecordId: "str_failed",
						workerLeaseId: "wls_failed",
						status: "failed",
						startedAt: "2026-01-01T00:00:00.000Z",
						readyAt: null,
						durationMs: null,
						summary: recovery.summary,
						recoveredByStartRecordId: null,
						steps: [
							{
								id: "start_worker",
								label: "Start worker",
								status: "completed",
								occurredAt: "2026-01-01T00:00:00.000Z",
							},
							{
								id: "connect_worker",
								label: "Connect worker",
								status: "completed",
								occurredAt: "2026-01-01T00:00:02.000Z",
							},
							{
								id: "prepare_workspace",
								label: "Prepare workspace",
								status: "failed",
								occurredAt: null,
							},
							{
								id: "start_first_turn",
								label: "Start first turn",
								status: "pending",
								occurredAt: null,
							},
						],
					},
				],
			},
			startupRecovery: recovery,
		});

		const detailWithProgress: ProcessDetailData = {
			...detail,
			timeline: {
				...detail.timeline,
				turns: detail.timeline.turns.map((turn, index) =>
					index === 0
						? {
								...turn,
								progress: {
									title: "LLM workspace preparation",
									steps: [
										{ id: "checkout", label: "Check out repositories", status: "completed" },
										{ id: "skills", label: "Prepare skills", status: "in_progress" },
										{ id: "instructions", label: "Collect instructions", status: "incomplete" },
									],
								},
							}
						: turn,
				),
			},
		};

		const { target } = await mountSubject(detailWithProgress);
		await flushUi();

		const startupHistory = target.querySelector('[data-section="startup-history"]');
		expect(startupHistory?.textContent).toContain("Process startup failed");
		expect(startupHistory?.querySelector(".checklist-rows")).not.toBeNull();
		expect(
			startupHistory
				?.querySelector('[data-progress-step="start_worker"]')
				?.getAttribute("data-progress-status"),
		).toBe("completed");
		expect(
			startupHistory
				?.querySelector('[data-progress-step="prepare_workspace"]')
				?.getAttribute("data-progress-status"),
		).toBe("failed");

		const workspacePreparation = target.querySelector('[data-section="turn-progress"]');
		expect(workspacePreparation?.textContent).toContain("LLM workspace preparation");
		expect(workspacePreparation?.classList.contains("progress-checklist")).toBe(true);
		expect(
			workspacePreparation
				?.querySelector('[data-progress-step="checkout"]')
				?.getAttribute("data-progress-status"),
		).toBe("completed");
		expect(
			workspacePreparation
				?.querySelector('[data-progress-step="skills"]')
				?.getAttribute("data-progress-status"),
		).toBe("unrecorded");
		expect(
			workspacePreparation
				?.querySelector('[data-progress-step="instructions"]')
				?.getAttribute("data-progress-status"),
		).toBe("incomplete");
		expect(target.querySelector('[data-section="startup-recovery"]')?.textContent).toContain(
			"Retry startup",
		);
		expect(target.querySelector('[aria-label="Process startup"]')).toBeNull();
	});

	it("renders transient startup diagnostics, retry schedule, and expandable Kubernetes details", async () => {
		const nextRetryAt = "2026-09-10T00:05:30.000Z";
		const diagnostic = {
			phase: "image_pull" as const,
			exceptionClass: "ImagePullError",
			providerReason: "ImagePullBackOff",
			retryable: true,
			workerId: "wrk_1",
			workerLeaseId: "wls_failed",
			startRecordId: "str_diag",
			correlationId: "corr-image-pull-42",
			failedAt: "2026-09-10T00:04:00.000Z",
			summary: "Worker container image could not be pulled from registry.",
			podPhase: "Pending",
			pvcPhase: "Bound",
			podConditions: [
				{
					type: "ContainersReady",
					status: "False",
					reason: "ContainersNotReady",
					message: "containers with unready status: [worker]",
					lastTransitionTime: "2026-09-10T00:03:55.000Z",
				},
			],
			containerStates: [
				{
					containerName: "worker",
					state: "waiting" as const,
					reason: "ImagePullBackOff",
					message: "Back-off pulling image",
				},
				{
					containerName: "init-workspace",
					state: "terminated" as const,
					reason: "Completed",
					exitCode: 0,
				},
			],
			kubernetesEvents: [
				{
					type: "Warning",
					reason: "Failed",
					message: "Failed to pull image",
					count: 3,
					involvedKind: "Pod" as const,
					lastObservedAt: "2026-09-10T00:03:58.000Z",
				},
			],
		};
		const recovery = {
			startRecordId: "str_diag",
			turnId: "implement",
			kind: "bootstrap_failed" as const,
			action: "retry_startup" as const,
			defaultModelProfileId: null,
			providerOptions: {},
			title: "Worker startup failed",
			summary: diagnostic.summary,
			technicalDetail:
				"phase=image_pull · reason=ImagePullBackOff · correlationId=corr-image-pull-42",
			diagnostic,
			automaticRetry: {
				status: "waiting" as const,
				reason: "A transient worker startup failure is eligible for automatic recovery.",
				starts: 1,
				maxStarts: 3,
				nextRetryAt,
			},
		};
		const detail = compactTestDetail({
			...createProcessDetail(),
			startup: {
				authoritativeAttemptId: null,
				recovery,
				attempts: [
					{
						startRecordId: "str_diag",
						turnId: "implement",
						workerLeaseId: "wls_failed",
						status: "failed",
						startedAt: "2026-09-10T00:03:00.000Z",
						readyAt: null,
						durationMs: null,
						summary: diagnostic.summary,
						recoveredByStartRecordId: null,
						diagnostic,
						steps: [],
					},
				],
			},
			startupRecovery: recovery,
		});

		const { target } = await mountSubject(detail);
		await flushUi();

		const recoverySection = target.querySelector('[data-section="startup-recovery"]');
		expect(recoverySection).not.toBeNull();
		expect(recoverySection?.textContent).toContain(diagnostic.summary);
		expect(
			recoverySection?.querySelector('[data-field="startup-diagnostic-phase"]')?.textContent,
		).toBe("Image pull");
		expect(
			recoverySection?.querySelector('[data-field="startup-diagnostic-reason"]')?.textContent,
		).toBe("ImagePullBackOff");
		expect(
			recoverySection
				?.querySelector('[data-field="startup-diagnostic-retryability"]')
				?.getAttribute("data-retryable"),
		).toBe("true");
		expect(
			recoverySection?.querySelector('[data-field="startup-diagnostic-retryability"]')?.textContent,
		).toContain("Transient");
		expect(
			recoverySection?.querySelector('[data-field="startup-diagnostic-turn-id"]')?.textContent,
		).toBe("implement");
		expect(
			recoverySection
				?.querySelector('[data-field="startup-diagnostic-correlation-id"]')
				?.textContent?.trim(),
		).toBe("corr-image-pull-42");

		const retryPolicy = recoverySection?.querySelector('[data-field="startup-retry-policy"]');
		expect(retryPolicy?.textContent).toContain("Starts: 1/3.");
		const retryTime = retryPolicy?.querySelector("time");
		expect(retryTime?.getAttribute("datetime")).toBe(nextRetryAt);
		expect(retryTime?.getAttribute("title")).toBe(nextRetryAt);

		const k8sDetails = recoverySection?.querySelector<HTMLDetailsElement>(
			'[data-section="startup-k8s-details"]',
		);
		expect(k8sDetails).not.toBeNull();
		expect(k8sDetails?.open).toBe(false);
		k8sDetails?.querySelector("summary")?.click();
		await flushUi();
		expect(k8sDetails?.open).toBe(true);
		expect(k8sDetails?.textContent).toContain("Pending");
		expect(k8sDetails?.textContent).toContain("Bound");
		expect(k8sDetails?.textContent).toContain("ContainersReady=False");
		expect(k8sDetails?.textContent).toContain("ContainersNotReady");
		expect(k8sDetails?.textContent).toContain("worker");
		expect(k8sDetails?.textContent).toContain("waiting");
		expect(k8sDetails?.textContent).toContain("init-workspace");
		expect(k8sDetails?.textContent).toContain("terminated");
		expect(k8sDetails?.textContent).toContain("exit 0");
		expect(k8sDetails?.textContent).toContain("Failed");
		expect(k8sDetails?.textContent).toContain("×3");
	});

	it("renders persistent config failure without automatic retry countdown or empty Kubernetes disclosure", async () => {
		const diagnostic = {
			phase: "storage_configuration" as const,
			exceptionClass: "ConfigError",
			providerReason: "MissingStorageClass",
			retryable: false,
			workerId: null,
			workerLeaseId: null,
			startRecordId: "str_blocked",
			correlationId: "corr-config-99",
			failedAt: "2026-09-10T00:10:00.000Z",
			summary: "Configured storage class does not exist in the cluster.",
			podConditions: [],
			containerStates: [],
			kubernetesEvents: [],
		};
		const recovery = {
			startRecordId: "str_blocked",
			kind: "bootstrap_failed" as const,
			action: "retry_startup" as const,
			defaultModelProfileId: null,
			providerOptions: {},
			title: "Worker startup failed",
			summary: diagnostic.summary,
			diagnostic,
			automaticRetry: {
				status: "blocked" as const,
				reason: "Automatic retry stopped. Correct the failure and retry manually.",
				starts: 1,
				maxStarts: 3,
				nextRetryAt: "2026-09-10T00:15:00.000Z",
			},
		};
		const detail = compactTestDetail({
			...createProcessDetail(),
			startup: {
				authoritativeAttemptId: null,
				recovery,
				attempts: [],
			},
			startupRecovery: recovery,
		});

		const { target } = await mountSubject(detail);
		await flushUi();

		const recoverySection = target.querySelector('[data-section="startup-recovery"]');
		expect(
			recoverySection?.querySelector('[data-field="startup-diagnostic-phase"]')?.textContent,
		).toBe("Storage configuration");
		expect(
			recoverySection
				?.querySelector('[data-field="startup-diagnostic-retryability"]')
				?.getAttribute("data-retryable"),
		).toBe("false");
		expect(
			recoverySection?.querySelector('[data-field="startup-diagnostic-retryability"]')?.textContent,
		).toContain("Persistent — requires operator intervention");
		expect(
			recoverySection
				?.querySelector('[data-field="startup-diagnostic-correlation-id"]')
				?.textContent?.trim(),
		).toBe("corr-config-99");
		expect(recoverySection?.querySelector('[data-section="startup-k8s-details"]')).toBeNull();

		const retryPolicy = recoverySection?.querySelector('[data-field="startup-retry-policy"]');
		expect(retryPolicy?.textContent).toContain("Automatic retry stopped.");
		expect(retryPolicy?.textContent).toContain("Starts: 1/3.");
		expect(retryPolicy?.textContent).not.toContain("Next automatic retry");
		expect(retryPolicy?.querySelector("time")).toBeNull();
	});

	it("suppresses stale retry timestamps when exhausted and ignores malformed nextRetryAt values", async () => {
		for (const automaticRetry of [
			{
				status: "exhausted" as const,
				reason: "Automatic retry limit reached.",
				starts: 3,
				maxStarts: 3,
				nextRetryAt: "2026-09-10T00:20:00.000Z",
			},
			{
				status: "waiting" as const,
				reason: "Transient failure pending retry.",
				starts: 1,
				maxStarts: 3,
				nextRetryAt: "not-a-timestamp",
			},
		]) {
			const recovery = {
				startRecordId: `str_${automaticRetry.status}`,
				kind: "bootstrap_failed" as const,
				action: "retry_startup" as const,
				defaultModelProfileId: null,
				providerOptions: {},
				title: "Worker startup failed",
				summary: "Startup attempt failed.",
				automaticRetry,
			};
			const detail = compactTestDetail({
				...createProcessDetail(),
				startup: {
					authoritativeAttemptId: null,
					recovery,
					attempts: [],
				},
				startupRecovery: recovery,
			});

			const { target } = await mountSubject(detail);
			await flushUi();

			const retryPolicy = target.querySelector('[data-field="startup-retry-policy"]');
			expect(retryPolicy).not.toBeNull();
			expect(retryPolicy?.textContent).not.toContain("Invalid Date");
			expect(retryPolicy?.textContent).not.toContain("Next automatic retry");
			expect(retryPolicy?.querySelector("time")).toBeNull();
		}
	});

	it("keeps the chronicle pinned to the bottom while the initial layout is still settling", async () => {
		const { viewport } = await mountSubject(createProcessDetail());
		const metrics = installViewportMetrics(viewport, { clientHeight: 500, scrollHeight: 1_000 });

		await flushUi();
		expect(mockFetchProcessDetail).toHaveBeenCalledWith("agt_1");
		expect(metrics.getScrollTop()).toBe(500);

		metrics.setScrollHeight(1_500);
		FakeResizeObserver.triggerAll();
		await flushUi();

		expect(metrics.getScrollTop()).toBe(1_000);
	});

	it("keeps a followed live tail pinned when earlier chronicle content mutates", async () => {
		const { target, viewport } = await mountSubject(createLiveReasoningTransitionDetail());
		const metrics = installViewportMetrics(viewport, { clientHeight: 500, scrollHeight: 1_000 });

		await flushUi();
		expect(metrics.getScrollTop()).toBe(500);
		await flushUi();
		await flushUi();

		const prompt = target.querySelector<HTMLElement>('[data-section="chronicle-prompt"]');
		expect(prompt).toBeTruthy();
		metrics.setScrollHeight(1_500);
		prompt?.appendChild(document.createElement("div"));
		FakeResizeObserver.triggerAll();
		await flushUi();

		expect(metrics.getScrollTop()).toBe(1_000);
	});

	it("forces the chronicle back to the bottom when refresh starts from a restored mid-history scroll position", async () => {
		const { viewport } = await mountSubject(createProcessDetail());
		const metrics = installViewportMetrics(viewport, { clientHeight: 500, scrollHeight: 1_000 });
		metrics.setScrollTop(180);

		await flushUi();
		expect(metrics.getScrollTop()).toBe(500);
	});

	it("renders the process title with a subdued process-name suffix in the page header", async () => {
		const detail = createProcessDetail();
		detail.process.title = "Generate Poem: Germany April 2026 or Cloud Software";
		detail.processDisplayName = "Poem Creator";

		const { target } = await mountSubject(detail);
		await flushUi();

		expect(target.querySelector(".page-header h1")?.textContent?.trim()).toBe(
			"Generate Poem: Germany April 2026 or Cloud Software",
		);
		expect(target.querySelector(".page-header-process-name")?.textContent).toBe("Poem Creator");
	});

	it("renders an issue reference as a shared external link", async () => {
		const detail = createProcessDetail();
		detail.process.title = null;
		detail.process.externalId = "jonas/vocabelle#6";
		detail.process.externalUrl = "https://codehost.example/jonas/vocabelle/issues/6";

		const { target } = await mountSubject(detail);
		await flushUi();

		const link = target.querySelector<HTMLAnchorElement>(".page-header h1 a.external-link");
		expect(link?.textContent).toContain("jonas/vocabelle#6");
		expect(link?.getAttribute("href")).toBe("https://codehost.example/jonas/vocabelle/issues/6");
		expect(link?.target).toBe("_blank");
		expect(link?.rel).toBe("noopener noreferrer");
		expect(link?.getAttribute("aria-label")).toBe("Issue: jonas/vocabelle#6 (opens in a new tab)");
		expect(link?.querySelector('.external-link-icon[aria-hidden="true"]')).toBeTruthy();
	});

	it("refreshes the page header when a late title update arrives over websocket", async () => {
		const detail = createProcessDetail();
		detail.process.title = null;
		detail.processDisplayName = "Poem Creator";

		const { target } = await mountSubject(detail);
		await flushUi();
		expect(target.querySelector(".page-header h1")?.textContent ?? "").toContain("PROJ-1");
		const refreshedDetail = structuredClone(detail);
		refreshedDetail.process.title = "Recovered title";
		mockFetchProcessDetail.mockResolvedValue(refreshedDetail);

		handleWsEvent(
			createDurableWsFrame({
				type: "process.updated",
				instanceId: "agt_1",
				payload: {
					process: { title: "Recovered title" },
					changedFields: ["title"],
				},
			}),
		);
		await vi.advanceTimersByTimeAsync(121);
		await flushUi();

		const headerText = target.querySelector(".page-header h1")?.textContent ?? "";
		expect(headerText).toContain("Recovered title");
		expect(target.querySelector(".page-header-process-name")?.textContent ?? "").toContain(
			"Poem Creator",
		);
	});

	it("moves mobile process navigation and utilities into a dismissible quick-nav sheet", async () => {
		const { target } = await mountSubject(createProcessDetail());
		await flushUi();

		const trigger = target.querySelector<HTMLButtonElement>(
			'[data-action="open-mobile-quick-nav"]',
		);
		expect(trigger?.textContent).toContain("Quick nav");
		expect(target.querySelector('[data-section="mobile-process-quick-nav"]')).toBeNull();

		trigger?.click();
		await flushUi();

		const sheet = target.querySelector<HTMLElement>('[data-section="mobile-process-quick-nav"]');
		expect(sheet?.tagName).toBe("DIALOG");
		expect(sheet?.querySelector('[data-section="turn-rail-list"]')).toBeTruthy();
		expect(sheet?.textContent).toContain("Inspect process");
		expect(
			sheet?.querySelector<HTMLButtonElement>('[aria-label^="Open actions for"]'),
		).toBeTruthy();

		const promptButton = sheet?.querySelector<HTMLButtonElement>(
			'[data-rail-anchor-id="chronicle-prompt"]',
		);
		expect(promptButton).toBeTruthy();
		promptButton?.click();
		await flushUi();

		expect(target.querySelector('[data-section="mobile-process-quick-nav"]')).toBeNull();
		expect(document.activeElement).toBe(trigger);
	});

	it("does not render a leaf-outcome placeholder for processes without a registered leaf outcome", async () => {
		const { target } = await mountSubject(createProcessDetail());

		await flushUi();
		expect(target.querySelector('[data-section="leaf-outcome-placeholder"]')).toBeNull();
	});

	it("stops pinning to the bottom as soon as the operator nudges upward", async () => {
		const { viewport } = await mountSubject(createProcessDetail());
		const metrics = installViewportMetrics(viewport, { clientHeight: 500, scrollHeight: 1_000 });

		await flushUi();
		expect(metrics.getScrollTop()).toBe(500);
		await flushUi();
		await flushUi();

		metrics.setScrollTop(480);
		viewport.dispatchEvent(new Event("scroll"));

		metrics.setScrollHeight(1_500);
		FakeResizeObserver.triggerAll();
		await flushUi();

		expect(metrics.getScrollTop()).toBe(480);
	});

	it("joins external waiting to its latest turn in the chronicle and desktop and mobile navigation", async () => {
		const detail = createProcessDetail();
		detail.process.selectedTurnId = "deliver_change";
		detail.process.lifecycleStatus = "waiting";
		const deliver = {
			...detail.turnRecords[0],
			turnId: "deliver_change",
			turnType: "automatic" as const,
			resultPiEntryId: null,
			turnResultMarkdown: null,
		};
		detail.turnRecords = [
			{
				...deliver,
				id: "trn_previous_delivery",
				startedAt: "2026-01-01T00:00:00Z",
				endedAt: "2026-01-01T00:00:30Z",
			},
			deliver,
		];
		detail.selectedTurn = {
			turnId: "deliver_change",
			kind: "automatic",
			description: "Deliver",
			commentary: null,
			externalTriggers: [
				{
					id: "merge",
					kind: "example.pr",
					label: "Pull request merged",
					description: "Continue delivery after the pull request merges.",
				},
			],
		};
		const { target, viewport } = await mountSubject(detail);
		const metrics = installViewportMetrics(viewport, { clientHeight: 900, scrollHeight: 2_400 });
		await flushUi();
		installAnchorLayoutMetrics(target, {
			"chronicle-prompt": { top: 0, height: 180 },
			"chronicle-turn-trn_previous_delivery": { top: 500, height: 320 },
			"chronicle-turn-trn_1": { top: 1_500, height: 900 },
			"chronicle-action-section": { top: 2_300, height: 100 },
		});
		const rail = target.querySelector('[data-column="turn-rail"]');
		const waitingTurn = rail?.querySelector<HTMLButtonElement>('[data-turn-record-id="trn_1"]');
		expect(rail?.querySelectorAll('[data-turn-id="deliver_change"]')).toHaveLength(2);
		expect(rail?.querySelector('[data-rail-kind="action"]')).toBeNull();
		expect(waitingTurn?.dataset.state).toBe("waiting");
		expect(waitingTurn?.querySelector(".rail-detail")?.textContent).toBe("Waiting for an event");
		rail?.querySelector<HTMLButtonElement>('[data-rail-anchor-id="chronicle-prompt"]')?.click();
		await flushUi();
		expect(metrics.getScrollTop()).toBe(0);
		waitingTurn?.click();
		await flushUi();
		expect(waitingTurn?.getAttribute("aria-current")).toBe("step");
		expect(metrics.getScrollTop()).toBe(1_500);
		waitingTurn?.focus();
		waitingTurn?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
		await flushUi();
		expect(document.activeElement?.getAttribute("data-turn-record-id")).toBe(
			"trn_previous_delivery",
		);
		document.activeElement?.dispatchEvent(
			new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
		);
		await flushUi();
		expect(document.activeElement).toBe(waitingTurn);
		expect(waitingTurn?.getAttribute("aria-current")).toBe("step");

		const quickNav = target.querySelector<HTMLButtonElement>(
			'[data-action="open-mobile-quick-nav"]',
		);
		quickNav?.click();
		await flushUi();
		const sheet = target.querySelector('[data-section="mobile-process-quick-nav"]');
		expect(sheet?.querySelector('[data-rail-kind="action"]')).toBeNull();
		const mobileWaitingTurn = sheet?.querySelector<HTMLButtonElement>(
			'[data-turn-record-id="trn_1"]',
		);
		expect(mobileWaitingTurn?.dataset.state).toBe("waiting");
		mobileWaitingTurn?.click();
		await flushUi();
		expect(target.querySelector('[data-section="mobile-process-quick-nav"]')).toBeNull();
		expect(document.activeElement).toBe(quickNav);
		expect(metrics.getScrollTop()).toBe(1_500);
		const waiting = target.querySelector('[data-section="leaf-outcome-actions"]');
		expect(target.querySelectorAll('[data-section="leaf-outcome-actions"]')).toHaveLength(1);
		expect(
			waiting?.closest('[data-section="chronicle-turn"]')?.getAttribute("data-turn-record-id"),
		).toBe("trn_1");
		expect(waiting?.querySelector("h3")).toBeNull();
		const disclosure = waiting?.querySelector<HTMLDetailsElement>(
			'[data-section="external-triggers"]',
		);
		expect(disclosure?.open).toBe(false);
		expect(disclosure?.querySelector("summary")?.textContent).toContain("Waiting for an event");
		expect(disclosure?.querySelector("summary")?.textContent).toContain("1 monitored event type");
		disclosure?.querySelector("summary")?.click();
		await flushUi();
		expect(disclosure?.open).toBe(true);
		expect(disclosure?.querySelector("summary")?.textContent).toContain("Collapse");
		expect(disclosure?.querySelector('[data-external-trigger-id="merge"]')?.textContent).toContain(
			"Continue delivery after the pull request merges.",
		);
		disclosure?.querySelector("summary")?.click();
		await flushUi();
		expect(disclosure?.open).toBe(false);
	});

	it("keeps Observe → Assess → Observe waiting chronological in the timeline and both navigation views", async () => {
		const detail = createProcessDetail();
		detail.process.selectedTurnId = "observe";
		detail.process.lifecycleStatus = "waiting";
		const completed = {
			...detail.turnRecords[0],
			resultPiEntryId: null,
			turnResultMarkdown: null,
		};
		detail.turnRecords = [
			{
				...completed,
				id: "trn_observe",
				turnId: "observe",
				turnType: "external",
				startedAt: "2026-01-01T00:00:00Z",
				endedAt: "2026-01-01T00:00:00Z",
			},
			{
				...completed,
				id: "trn_assess",
				turnId: "assess",
				turnType: "automatic",
				startedAt: "2026-01-01T00:01:00Z",
				endedAt: "2026-01-01T00:01:10Z",
				turnResultMarkdown: "CI passed; watching for later failures or comments.",
			},
		];
		detail.selectedTurn = {
			turnId: "observe",
			kind: "external",
			description: "Observe merge request",
			commentary: null,
			externalTriggers: [
				{ id: "observe", kind: "example.pr", label: "MR update", description: "Observe MR state" },
			],
		};
		const { target } = await mountSubject(detail);
		await flushUi();
		const waiting = target.querySelector('[data-section="leaf-outcome-actions"]');
		const assess = target.querySelector(
			'[data-section="chronicle-turn"][data-turn-record-id="trn_assess"]',
		);
		if (!waiting || !assess) throw new Error("Expected the Assess card and current wait");
		expect(waiting.closest('[data-section="chronicle-turn"]')).toBeNull();
		expect(assess.compareDocumentPosition(waiting) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		expect(target.querySelectorAll('[data-section="leaf-outcome-actions"]')).toHaveLength(1);

		const assertNavigation = (navigation: Element | null) => {
			if (!navigation) throw new Error("Expected process navigation");
			const observe = navigation.querySelector('[data-turn-record-id="trn_observe"]');
			const assess = navigation.querySelector('[data-turn-record-id="trn_assess"]');
			const action = navigation.querySelector('[data-rail-kind="action"]');
			expect(observe?.getAttribute("data-state")).toBe("completed");
			expect(assess?.getAttribute("data-state")).toBe("completed");
			if (!assess || !action) throw new Error("Expected Assess followed by the current wait");
			expect(
				assess.compareDocumentPosition(action) & Node.DOCUMENT_POSITION_FOLLOWING,
			).toBeTruthy();
		};
		assertNavigation(target.querySelector('[data-column="turn-rail"]'));
		target.querySelector<HTMLButtonElement>('[data-action="open-mobile-quick-nav"]')?.click();
		await flushUi();
		assertNavigation(target.querySelector('[data-section="mobile-process-quick-nav"]'));
	});

	it("renders the prompt and exposes process info in the inspector", async () => {
		vi.setSystemTime(new Date("2026-01-01T00:10:00Z"));
		const detail = createProcessDetail();
		detail.process.processId = "single_prompt_external_complete_process";
		detail.process.selectedTurnId = "await_external_prompt_completion";
		detail.process.lifecycleStatus = "waiting";
		detail.events = [
			{
				id: "evt_armed_1",
				instanceId: detail.process.id,
				eventType: "external_source_armed",
				data: {
					armingId: "await_external_prompt_completion:example.file.presence:0",
					kind: "example.file.presence",
					path: "/tmp/complete-prompt",
					pollInterval: "50ms",
				},
				createdAt: "2026-01-01T00:09:30Z",
			},
		];
		detail.selectedTurn = {
			turnId: "await_external_prompt_completion",
			kind: "external",
			description: "Wait for an external completion trigger",
			commentary: null,
			externalTriggers: [
				{
					id: "await_external_prompt_completion:example.file.presence:0",
					kind: "example.file.presence",
					label: "Configured prompt-complete file",
					description:
						"Write any content to the configured prompt-complete trigger file (default: /tmp/complete-prompt) to complete the process.",
				},
			],
		};
		detail.process.initialDefaultModelProfileId = "gpt-5.5-medium";
		detail.modelConfiguration = {
			...detail.modelConfiguration,
			defaultModel: {
				processConfigModelProfileId: "deepseek-v4-pro-xhigh",
				instanceModelProfileId: null,
				effectiveModelProfileId: "deepseek-v4-pro-xhigh",
				source: "process_config",
			},
			turns: [
				{
					turnId: "generate_plan",
					description: "Generate plan",
					pathType: "primary",
					processConfigModelProfileId: null,
					instanceModelProfileId: null,
					effectiveConfiguredModelProfileId: null,
					source: "default",
				},
			],
		};

		const { target } = await mountSubject(detail);
		await flushUi();

		expect(target.textContent).toContain("Initial prompt");
		expect(target.textContent).toContain("Ship the requested change");
		expect(target.textContent).toContain("Wait for an external completion trigger");
		expect(target.textContent).toContain("Configured prompt-complete file");
		expect(target.textContent).toContain("Listening");
		expect(target.textContent).toContain("Listening since 30s ago.");
		expect(target.textContent).toContain("Watching /tmp/complete-prompt · polling every 50ms.");
		expect(target.querySelector('[data-section="external-triggers"]')).toBeTruthy();
		const disclosure = target.querySelector<HTMLDetailsElement>(
			'[data-section="external-triggers"]',
		);
		expect(disclosure?.open).toBe(false);
		expect(disclosure?.closest('[data-section="chronicle-turn"]')).toBeNull();
		disclosure?.querySelector("summary")?.click();
		await flushUi();
		expect(disclosure?.open).toBe(true);
		const listener = disclosure?.querySelector(
			'[data-external-trigger-id="await_external_prompt_completion:example.file.presence:0"]',
		);
		expect(listener?.textContent).toContain(
			"Write any content to the configured prompt-complete trigger file",
		);
		expect(listener?.textContent).toContain("polling every 50ms");
		expect(listener?.textContent).toContain(
			"Listening since 30s ago. Watching /tmp/complete-prompt",
		);
		expect(disclosure?.querySelectorAll("details")).toHaveLength(0);

		[...target.querySelectorAll<HTMLButtonElement>("button")]
			.find((button) => button.textContent?.trim() === "Inspect process")
			?.click();
		await flushUi();
		expect(target.querySelector('[data-section="process-inspector"]')).toBeTruthy();
	});

	it("shows launcher config repository settings in the process inspector", async () => {
		const detail = createProcessDetail();
		detail.process.processId = "local_repo_change_process";
		detail.process.metadata = { launcherId: "local_repo_change_process.ui_launcher" };
		detail.launchConfiguration = {
			launcherId: "local_repo_change_process.ui_launcher",
			launcherLabel: "Local Repo Change",
			launcherSchemaTitle: "Local Repo Change",
			paramsParseError: null,
			parameters: [
				{
					fieldId: "repoLocator",
					label: "Repository path or URL",
					value: "https://git.example.com/team/repo.git",
				},
				{ fieldId: "baseBranch", label: "Base branch", value: "main" },
				{
					fieldId: "workBranch",
					label: "Work branch",
					value: "display-launcher-config-in-process-467-c65d919d0bb3",
				},
			],
			projects: [
				{
					key: "repo",
					repoLocator: "https://git.example.com/team/repo.git",
					repoLocatorKind: "remote_url",
					baseBranch: "main",
					workBranch: "display-launcher-config-in-process-467-c65d919d0bb3",
					externalId: null,
					externalUrl: null,
					pipelineStatus: null,
				},
			],
		};

		const { target } = await mountSubject(detail);
		await flushUi();

		const processInfoButton = Array.from(target.querySelectorAll("button")).find(
			(button) => button.textContent?.trim() === "Inspect process",
		) as HTMLButtonElement | undefined;
		processInfoButton?.click();
		await flushUi();

		const launchInputsTab = Array.from(
			target.querySelectorAll<HTMLAnchorElement>('[aria-label="Inspector sections"] a'),
		).find((button) => button.textContent?.trim() === "Inputs & configuration");
		expect(launchInputsTab).toBeTruthy();
		launchInputsTab?.click();
		await flushUi();

		const launcherConfigSection = target.querySelector<HTMLElement>(
			'[data-role="inspector-scroll"]',
		);
		expect(launcherConfigSection?.hidden).toBe(false);
		expect(launcherConfigSection?.textContent).toContain("Local Repo Change");
		expect(launcherConfigSection?.textContent).toContain("https://git.example.com/team/repo.git");
		expect(launcherConfigSection?.textContent).toContain("Base branch");
		expect(launcherConfigSection?.textContent).toContain("main");
		expect(launcherConfigSection?.textContent).toContain("Work branch");
		expect(launcherConfigSection?.textContent).toContain(
			"display-launcher-config-in-process-467-c65d919d0bb3",
		);
	});

	it("does not warn about blocked saved model configuration on closed processes", async () => {
		const detail = createProcessDetail();
		detail.process.lifecycleStatus = "completed";
		detail.modelConfiguration = {
			...detail.modelConfiguration,
			state: {
				kind: "blocked",
				issues: [{ code: "invalid_turn_configs_json", reason: "invalid_json" }],
			},
		};

		const { target } = await mountSubject(detail);
		await flushUi();
		const processInfoButton = Array.from(target.querySelectorAll("button")).find(
			(button) => button.textContent?.trim() === "Inspect process",
		) as HTMLButtonElement | undefined;
		processInfoButton?.click();
		await flushUi();
		const launchInputsTab = Array.from(
			target.querySelectorAll<HTMLAnchorElement>('[aria-label="Inspector sections"] a'),
		).find((button) => button.textContent?.trim() === "Inputs & configuration");
		launchInputsTab?.click();
		await flushUi();

		const launcherConfigSection = target.querySelector<HTMLElement>(
			'[data-role="inspector-scroll"]',
		);
		expect(launcherConfigSection?.textContent).not.toContain(
			"Saved model configuration needs attention",
		);
	});

	it("keeps chronicle current-turn estimates hidden while showing overall process cost in Run info", async () => {
		const detail = createLiveReasoningTransitionDetail();
		detail.turnRecords = [
			{
				id: "trn_done",
				instanceId: "agt_1",
				turnId: "generate_plan",
				turnType: "llm",
				status: "succeeded",
				attemptNumber: 1,
				parentTurnRecordId: null,
				pathType: "primary",
				forkPiEntryId: null,
				resultPiEntryId: "assistant-done",
				modelProfileId: "claude-sonnet-4",
				turnResultMarkdown: "## Plan\n\nCommitted answer",
				errorSummary: null,
				errorClass: null,
				startedAt: "2026-01-01T00:00:30Z",
				endedAt: "2026-01-01T00:00:50Z",
			},
			...detail.turnRecords,
		];
		detail.events = [
			{
				id: "evt_usage_done",
				instanceId: detail.process.id,
				eventType: "pi.usage",
				data: {
					turnRecordId: "trn_done",
					input: 500,
					output: 120,
					cacheRead: 100,
					cacheWrite: 0,
					totalTokens: 720,
					cost: {
						input: 0.005,
						output: 0.0024,
						cacheRead: 0.0008,
						cacheWrite: 0,
						total: 0.0082,
					},
				},
				createdAt: "2026-01-01T00:00:50Z",
			},
		];

		const { target } = await mountSubject(detail);
		await flushUi();

		expect(target.querySelector('[data-section="effective-model-status"]')).toBeNull();
		expect(target.querySelector('[data-section="current-turn-usage-estimate"]')).toBeNull();
		expect(target.textContent).not.toContain("Current turn estimate");
		expect(target.textContent).not.toContain("Estimated spend so far");

		const processInfoButton = Array.from(target.querySelectorAll("button")).find(
			(button) => button.textContent?.trim() === "Inspect process",
		) as HTMLButtonElement | undefined;
		processInfoButton?.click();
		await flushUi();

		const usageLine = target.querySelector<HTMLElement>('[data-role="inspector-scroll"]');
		expect(usageLine?.textContent).not.toContain("Partial totals");
		expect(usageLine?.textContent).toMatch(/0[.,]0230(?!\d)/);
		expect(usageLine?.textContent).toContain("2/");
	});

	it("builds the overall estimate from committed turn usage when raw diagnostics are sparse", async () => {
		const detail = createInspectionDetail();
		const planUsage = detail.piSessionEntries.find((entry) => entry.id === "assistant-plan")
			?.message?.usage;
		const implementUsage = detail.piSessionEntries.find((entry) => entry.id === "assistant-fix")
			?.message?.usage;
		if (!planUsage || !implementUsage) {
			throw new Error("Expected committed turn usage in the session tree fixture");
		}
		planUsage.cost = {
			input: 0.5,
			output: 0.25,
			cacheRead: 0,
			cacheWrite: 0,
			total: 0.75,
		};
		implementUsage.cost = {
			input: 0.2,
			output: 0.1,
			cacheRead: 0,
			cacheWrite: 0,
			total: 0.3,
		};
		detail.events = [
			{
				id: "evt_usage_sparse",
				instanceId: detail.process.id,
				eventType: "pi.usage",
				data: {
					turnRecordId: "trn_1",
					input: 5,
					output: 1,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 6,
					cost: {
						input: 0.006,
						output: 0.004,
						cacheRead: 0,
						cacheWrite: 0,
						total: 0.01,
					},
				},
				createdAt: "2026-01-01T00:01:05Z",
			},
		];

		const { target } = await mountSubject(detail);
		await flushUi();

		const processInfoButton = Array.from(target.querySelectorAll("button")).find(
			(button) => button.textContent?.trim() === "Inspect process",
		) as HTMLButtonElement | undefined;
		processInfoButton?.click();
		await flushUi();

		const usageLine = target.querySelector<HTMLElement>('[data-role="inspector-scroll"]');
		expect(usageLine?.textContent).not.toContain("Partial totals");
		expect(usageLine?.textContent).toMatch(/1[.,]0500(?!\d)/);
		expect(usageLine?.textContent).not.toMatch(/0[.,]0100(?!\d)/);
		expect(usageLine?.textContent).toContain("2/");
		expect(target.querySelector('[data-field="missing-usage-turn-count"]')).toBeNull();
	});

	it("marks the process total as partial when some llm turns are missing telemetry", async () => {
		const detail = createLiveReasoningTransitionDetail();
		detail.turnRecords = [
			{
				id: "trn_done",
				instanceId: "agt_1",
				turnId: "generate_plan",
				turnType: "llm",
				status: "succeeded",
				attemptNumber: 1,
				parentTurnRecordId: null,
				pathType: "primary",
				forkPiEntryId: null,
				resultPiEntryId: "assistant-done",
				modelProfileId: "claude-sonnet-4",
				turnResultMarkdown: "## Plan\n\nCommitted answer",
				errorSummary: null,
				errorClass: null,
				startedAt: "2026-01-01T00:00:30Z",
				endedAt: "2026-01-01T00:00:50Z",
			},
			{
				id: "trn_missing",
				instanceId: "agt_1",
				turnId: "generate_plan",
				turnType: "llm",
				status: "failed",
				attemptNumber: 2,
				parentTurnRecordId: "trn_done",
				pathType: "primary",
				forkPiEntryId: "assistant-done",
				resultPiEntryId: null,
				modelProfileId: "claude-sonnet-4",
				turnResultMarkdown: null,
				errorSummary: "Missing usage",
				errorClass: null,
				startedAt: "2026-01-01T00:01:00Z",
				endedAt: "2026-01-01T00:01:30Z",
			},
		];
		detail.process.currentExecution = null;
		detail.primaryPath.turnState = {
			currentTurnRecordId: null,
			workerState: null,
			isStreaming: false,
			activeTurn: null,
		};
		detail.events = [
			{
				id: "evt_usage_done",
				instanceId: detail.process.id,
				eventType: "pi.usage",
				data: {
					turnRecordId: "trn_done",
					input: 500,
					output: 120,
					cacheRead: 100,
					cacheWrite: 0,
					totalTokens: 720,
					cost: {
						input: 0.005,
						output: 0.0024,
						cacheRead: 0.0008,
						cacheWrite: 0,
						total: 0.0082,
					},
				},
				createdAt: "2026-01-01T00:00:50Z",
			},
		];

		const { target } = await mountSubject(detail);
		await flushUi();

		const processInfoButton = Array.from(target.querySelectorAll("button")).find(
			(button) => button.textContent?.trim() === "Inspect process",
		) as HTMLButtonElement | undefined;
		processInfoButton?.click();
		await flushUi();

		const usageLine = target.querySelector<HTMLElement>('[data-role="inspector-scroll"]');
		expect(usageLine?.textContent).toContain("Partial totals");
		expect(usageLine?.textContent).toMatch(/0[.,]0082(?!\d)/);
		expect(usageLine?.textContent).toContain("1/");
		expect(usageLine?.textContent).toContain("1 missing usage");
	});

	it("uses the committed session tree user message for the displayed prompt", async () => {
		const detail = createProcessDetail();
		detail.primaryPath.primaryPathEntries[0] = {
			...detail.primaryPath.primaryPathEntries[0],
			message: {
				role: "user",
				content: "Wrong prompt from primary-path entries",
			},
		};
		detail.piSessionEntries = [
			{
				type: "message",
				id: "root-user",
				parentId: null,
				timestamp: "2026-01-01T00:00:00Z",
				message: {
					role: "user",
					content: "Correct prompt from the committed session tree",
				},
			},
			{
				type: "message",
				id: "assistant-plan",
				parentId: "root-user",
				timestamp: "2026-01-01T00:02:00Z",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "Committed answer" }],
				},
			},
		];
		detail.primaryPath.currentLeaf = { entryId: "assistant-plan", turnRecordId: "trn_1" };
		detail.primaryPath.semanticEntryRefs.currentPrimaryPathLeaf = {
			entryId: "assistant-plan",
			turnRecordId: "trn_1",
		};

		const { target } = await mountSubject(detail);
		await flushUi();

		expect(target.textContent).toContain("Correct prompt from the committed session tree");
		expect(target.textContent).not.toContain("Wrong prompt from primary-path entries");
	});

	it("keeps live reasoning content intact after the turn is committed", async () => {
		const { target } = await mountSubject(createLiveReasoningTransitionDetail());
		await flushUi();

		const reasoningButton = target.querySelector<HTMLButtonElement>(
			'[data-section="live-tail"] [data-action="open-reasoning-details"]',
		);
		expect(reasoningButton?.closest(".live-footer")).toBeTruthy();
		expect(reasoningButton?.nextElementSibling?.getAttribute("data-action")).toBe(
			"open-turn-details",
		);
		reasoningButton?.click();
		await flushUi();
		expect(target.querySelector('[data-section="process-inspector"]')).toBeTruthy();
		expect(target.textContent).toContain("Keep this live reasoning intact.");
		expect(target.textContent).toContain("Nothing should disappear after commit.");
		expect(target.querySelector('[data-section="live-tail"]')).toBeTruthy();

		detailState.set({
			data: compactTestDetail(createCommittedReasoningTransitionDetail()),
			loading: false,
			error: null,
			loadedAtMs: Date.now(),
		});
		await flushUi();

		expect(target.querySelector('[data-section="process-inspector"]')).toBeTruthy();
		expect(target.textContent).toContain("Keep this live reasoning intact.");
		expect(target.textContent).toContain("Nothing should disappear after commit.");
		expect(target.querySelector('[data-section="live-tail"]')).toBeNull();
		expect(target.querySelector('[data-section="chronicle-turn"]')).toBeTruthy();
	});

	it("reloads only when the websocket reconnect count changes", async () => {
		await mountSubject(createProcessDetail());
		await flushUi();

		expect(mockFetchProcessDetail).toHaveBeenCalledTimes(1);

		mockWs.set({ status: "connected", serverVersion: null, reconnectCount: 0 });
		await flushUi();
		expect(mockFetchProcessDetail).toHaveBeenCalledTimes(1);

		mockWs.set({ status: "disconnected", serverVersion: null, reconnectCount: 0 });
		await flushUi();
		expect(mockFetchProcessDetail).toHaveBeenCalledTimes(1);

		mockWs.set({ status: "connected", serverVersion: null, reconnectCount: 1 });
		await flushUi();
		expect(mockFetchProcessDetail).toHaveBeenCalledTimes(2);
	});

	it("retries the detail load when live-turn metadata arrives before the first detail response resolves", async () => {
		const pendingInitialDetail = Promise.withResolvers<ProcessDetailData>();
		let fetchCallCount = 0;
		mockFetchProcessDetail.mockReset();
		mockFetchProcessDetail.mockImplementation(async () => {
			fetchCallCount += 1;
			if (fetchCallCount === 1) {
				return await pendingInitialDetail.promise;
			}
			return createLiveReasoningTransitionDetail();
		});

		const { target } = await mountSubjectWithCurrentMocks();
		await flushUi();

		handleWsEvent(
			createDurableWsFrame({
				type: "process.updated",
				instanceId: "agt_1",
				payload: {
					process: { currentExecution: { kind: "worker_start", id: "tsr_live" } },
					changedFields: ["currentExecution"],
				},
			}),
		);
		await vi.advanceTimersByTimeAsync(121);
		await flushUi();

		pendingInitialDetail.resolve(createPreStreamingActiveDetail());
		await flushUi();
		await flushUi();

		expect(mockFetchProcessDetail).toHaveBeenCalledTimes(2);
		expect(target.querySelector('[data-section="live-tail"]')).toBeTruthy();
	});

	it("keeps the empty chronicle state when no prompt or turns are present", async () => {
		const detail = createProcessDetail();
		detail.turnRecords = [];
		detail.primaryPath = createEmptyPrimaryPathSnapshot();

		const { target } = await mountSubject(detail);
		await flushUi();

		expect(target.querySelector('[data-section="chronicle-prompt"]')).toBeNull();
		expect(target.querySelector('[data-section="chronicle-empty-state"]')).toBeTruthy();
		expect(target.textContent).toContain("This process has not recorded activity yet.");
		expect(target.textContent).toContain("Completed");
	});

	it.each([
		["Scheduled for", createScheduledActionRailDetail],
		["Waiting for an event", createExternalTriggerRailDetail],
	] as const)("shows the rail target for %s before the first turn", async (text, makeDetail) => {
		const detail = compactTestDetail(makeDetail());
		detail.timeline = {
			...detail.timeline,
			turns: [],
			inputs: [],
			prompt: { text: null, createdAt: null },
		};
		const { target } = await mountSubject(detail);
		await flushUi();

		const anchor = target
			.querySelector('[data-section="action-required-indicator"]')
			?.getAttribute("data-rail-anchor-id");
		expect(target.querySelector(`[data-anchor-id="${anchor}"]`)?.textContent).toContain(text);
		expect(target.querySelector('[data-section="chronicle-empty-state"]')).toBeNull();
	});

	it("renders recovery controls for the current failed llm turn and reloads after continuing", async () => {
		mockPostProcessTurnContinue.mockResolvedValue(undefined);
		const { target } = await mountSubject(createContinuableFailedDetail());
		await flushUi();

		expect(target.querySelector('[data-section="current-turn-recovery"]')).toBeTruthy();
		expect(queryRecoveryAction(target, "continue-failed-turn")).toBeTruthy();

		await clickRecoveryAction(target, "continue-failed-turn");

		expect(mockPostProcessTurnContinue).toHaveBeenCalledWith(
			"agt_1",
			"trn_2",
			"continue",
			undefined,
			undefined,
		);
		expect(mockFetchProcessDetail).toHaveBeenCalledTimes(2);
	});

	it("pre-fills an editable continue prompt from recovery metadata and submits operator edits", async () => {
		mockPostProcessTurnContinue.mockResolvedValue(undefined);
		const detail = createContinuableFailedDetail();
		detail.recovery = createFailedTurnRecovery("trn_2", {
			defaultContinuePrompt: "Call markdown_result now with the final summary.",
		});
		const { target } = await mountSubject(detail);
		await flushUi();

		expect(requireContinuePromptField(target).value).toBe(
			"Call markdown_result now with the final summary.",
		);
		editContinuePrompt(target, "Please call markdown_result with the final summary and stop.");
		await flushUi();

		await clickRecoveryAction(target, "continue-failed-turn");

		expect(mockPostProcessTurnContinue).toHaveBeenCalledWith(
			"agt_1",
			"trn_2",
			"Please call markdown_result with the final summary and stop.",
			undefined,
			undefined,
		);
	});

	it("preserves continue prompt edits when new timeline items arrive", async () => {
		mockPostProcessTurnContinue.mockResolvedValue(undefined);
		const { target } = await mountSubject(createContinuableFailedDetail());
		await flushUi();

		editContinuePrompt(target, "Use the logs from the latest operator note before continuing.");
		await flushUi();

		detailState.update((state) => {
			if (!state.data) {
				return state;
			}
			const operatorInput: ProcessDetailData["timeline"]["inputs"][number] = {
				id: "inp_late_operator_note",
				sequence: 99,
				source: "app_steer",
				kind: "instruction",
				bodyMarkdown: "Extra context arrived while editing the recovery prompt.",
				receivedAt: "2026-01-01T00:05:00Z",
				consumedAt: null,
			};
			return {
				...state,
				data: {
					...state.data,
					timeline: {
						...state.data.timeline,
						inputs: [...state.data.timeline.inputs, operatorInput],
					},
				},
			};
		});
		await flushUi();

		expect(requireContinuePromptField(target).value).toBe(
			"Use the logs from the latest operator note before continuing.",
		);

		await clickRecoveryAction(target, "continue-failed-turn");

		expect(mockPostProcessTurnContinue).toHaveBeenCalledWith(
			"agt_1",
			"trn_2",
			"Use the logs from the latest operator note before continuing.",
			undefined,
			undefined,
		);
	});

	it("submits the unedited default continue prompt supplied by the server", async () => {
		mockPostProcessTurnContinue.mockResolvedValue(undefined);
		const detail = createContinuableFailedDetail();
		detail.recovery = createFailedTurnRecovery("trn_2", {
			defaultContinuePrompt: "Use the operator-approved prompt.",
		});
		const { target } = await mountSubject(detail);
		await flushUi();

		expect(requireContinuePromptField(target).value).toBe("Use the operator-approved prompt.");
		await clickRecoveryAction(target, "continue-failed-turn");

		expect(mockPostProcessTurnContinue).toHaveBeenCalledWith(
			"agt_1",
			"trn_2",
			"Use the operator-approved prompt.",
			undefined,
			undefined,
		);
	});

	it("hides retry model controls when recovery does not support an override", async () => {
		mockPostProcessRetry.mockResolvedValue(undefined);
		const detail = createContinuableFailedDetail();
		detail.recovery = createFailedTurnRecovery("trn_2", {
			canContinue: false,
			supportsModelOverride: false,
		});
		const { target } = await mountSubject(detail);
		await flushUi();

		expect(queryRecoveryAction(target, "retry-failed-turn")?.textContent?.trim()).toBe(
			"Retry failed turn",
		);
		expect(target.querySelector('[data-field="recovery-model"]')).toBeNull();

		await clickRecoveryAction(target, "retry-failed-turn");
		expect(mockPostProcessRetry).toHaveBeenCalledWith("agt_1", undefined, undefined);
	});

	it("renders Retry for the current failed llm turn and reloads after retrying", async () => {
		mockPostProcessRetry.mockResolvedValue(undefined);
		const { target } = await mountSubject(createContinuableFailedDetail());
		await flushUi();

		expect(queryRecoveryAction(target, "retry-failed-turn")).toBeTruthy();

		await clickRecoveryAction(target, "retry-failed-turn");

		expect(mockPostProcessRetry).toHaveBeenCalledWith("agt_1", undefined, undefined);
		expect(mockFetchProcessDetail).toHaveBeenCalledTimes(2);
	});

	it("keeps failure-specific guidance visible when no saved progress can continue", async () => {
		const detail = createContinuableFailedDetail();
		const guidance = "Wait for provider capacity or switch to a different model before retrying.";
		detail.recovery = createFailedTurnRecovery("trn_2", { canContinue: false, guidance });
		const { target } = await mountSubject(detail);
		await flushUi();
		const recovery = target.querySelector('[data-section="current-turn-recovery"]');
		expect(recovery?.textContent).toContain(guidance);
		expect(recovery?.querySelector('[data-section="continue-unavailable"]')).toBeTruthy();
		expect(queryRecoveryAction(target, "continue-failed-turn")).toBeNull();
		expect(queryRecoveryAction(target, "retry-failed-turn")).toBeTruthy();
	});

	it("keeps five historical failures collapsed until selected and allows closing selected history", async () => {
		const detail = createContinuableFailedDetail();
		const failed = detail.turnRecords[1];
		const history = Array.from({ length: 5 }, (_, index) => ({
			...failed,
			id: `trn_retry_${index}`,
			parentTurnRecordId: index ? `trn_retry_${index - 1}` : null,
			attemptNumber: index + 1,
			startedAt: `2026-01-01T00:03:0${index}Z`,
			endedAt: `2026-01-01T00:03:0${index}Z`,
		}));
		detail.turnRecords = [
			detail.turnRecords[0],
			...history,
			{
				...failed,
				parentTurnRecordId: "trn_retry_4",
				attemptNumber: 6,
			},
		];
		const { target } = await mountSubject(detail);
		await flushUi();
		const disclosure = target.querySelector<HTMLDetailsElement>(
			"[data-section='chronicle-flow'] > details",
		);
		if (!disclosure) throw new Error("Expected retry history");
		expect(disclosure.querySelector("summary")?.textContent).toContain("5 earlier attempts");
		expect(disclosure.open).toBe(false);
		expect(disclosure.contains(queryRecoveryAction(target, "retry-failed-turn"))).toBe(false);
		expect(queryRecoveryAction(target, "retry-failed-turn")).toBeTruthy();
		const railToggle = target.querySelector<HTMLButtonElement>(
			"[data-section='repeated-turns'] button",
		);
		railToggle?.click();
		await flushUi();
		const historical = target.querySelector<HTMLButtonElement>(
			"[data-rail-kind='turn'][data-turn-record-id='trn_retry_2']",
		);
		if (!historical) throw new Error("Expected historical navigation item");
		historical.click();
		await flushUi();
		expect(disclosure.open).toBe(true);
		expect(historical.getAttribute("aria-current")).toBe("step");
		disclosure.open = false;
		disclosure.dispatchEvent(new Event("toggle"));
		await flushUi();
		expect(disclosure.open).toBe(false);
		historical.click();
		await flushUi();
		expect(disclosure.open).toBe(true);
	});

	it("shows one failed turn rail item with recovery details", async () => {
		const { target } = await mountSubject(createContinuableFailedDetail());
		await flushUi();

		const failedTurnButton = target.querySelector<HTMLButtonElement>(
			'[data-rail-kind="turn"][data-turn-record-id="trn_2"]',
		);
		const recoveryButton = target.querySelector<HTMLButtonElement>(
			'[data-section="action-required-indicator"][data-rail-tone="error_recovery"]',
		);
		expect(failedTurnButton).toBeTruthy();
		expect(recoveryButton).toBeNull();
		expect(failedTurnButton?.dataset.state).toBe("failed");
		expect(failedTurnButton?.querySelector(".rail-detail")?.textContent).toContain("Failed");
		expect(failedTurnButton?.querySelector(".rail-title")?.textContent).toContain("Implement Fix");
		expect(failedTurnButton?.querySelector(".rail-detail")?.textContent).toContain(
			"The turn failed and can be retried or continued.",
		);
	});

	it("renders recovery inside the latest failed turn even when an older leaf outcome exists", async () => {
		const { target } = await mountSubject(createContinuableFailedDetailWithHistoricalLeafOutcome());
		await flushUi();

		const leafOutcome = target.querySelector<HTMLElement>(
			'[data-section="leaf-outcome"][data-snapshot-id="los_patch"]',
		);
		const failedTurn = target.querySelector<HTMLElement>(
			'[data-section="chronicle-turn"][data-turn-record-id="trn_3"]',
		);
		const recoverySection = target.querySelector<HTMLElement>(
			'[data-section="current-turn-recovery"]',
		);
		expect(leafOutcome).toBeTruthy();
		expect(failedTurn).toBeTruthy();
		expect(recoverySection).toBeTruthy();
		if (!leafOutcome || !failedTurn || !recoverySection) {
			throw new Error("Expected leaf outcome, failed turn, and recovery section");
		}
		expect(leafOutcome.compareDocumentPosition(failedTurn)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
		expect(failedTurn.contains(recoverySection)).toBe(true);
	});

	it("keeps failure details, retry options, and continuation drafts in the failed card", async () => {
		const detail = createContinuableFailedDetail();
		detail.recovery = createFailedTurnRecovery("trn_2", {
			summary: "An internal error occurred — worker heartbeat stale for wkr_1 after 30000ms",
			technicalDetail: "Worker heartbeat stale for wkr_1 after 30000ms",
		});
		const { target } = await mountSubject(detail);
		await flushUi();
		const card = target.querySelector<HTMLElement>(
			'[data-section="chronicle-turn"][data-turn-record-id="trn_2"]',
		);
		if (!card) throw new Error("Expected failed turn card");
		expect(card.querySelectorAll('[data-section="failure-message"]')).toHaveLength(1);
		expect(card.querySelector('[data-section="failure-message"] p')?.textContent).toBe(
			"Worker stopped responding. No heartbeat was received for 30 seconds.",
		);
		expect(card.querySelector('[data-section="operator-decision"]')).toBeNull();
		expect(card.querySelector<HTMLDetailsElement>(".failure-detail")?.open).toBe(false);
		const options = card.querySelector<HTMLElement>(".retry-options");
		expect(options?.hidden).toBe(true);
		card.querySelector<HTMLButtonElement>('[data-action="toggle-retry-options"]')?.click();
		await flushUi();
		expect(options?.hidden).toBe(false);
		editContinuePrompt(target, "Resume with the existing notes.");
		const toggle = card.querySelector<HTMLButtonElement>('[data-action="toggle-failed-turn"]');
		toggle?.click();
		await flushUi();
		expect(card.querySelector<HTMLElement>(".turn-body")?.hidden).toBe(true);
		toggle?.click();
		await flushUi();
		expect(options?.hidden).toBe(false);
		expect(requireContinuePromptField(target).value).toBe("Resume with the existing notes.");
	});

	it("opens the latest failed-turn reasoning from the single failed-turn rail item", async () => {
		const { target, viewport } = await mountSubject(createContinuableFailedDetail());
		installViewportMetrics(viewport, { clientHeight: 900, scrollHeight: 2_400 });
		await flushUi();
		installAnchorLayoutMetrics(target, {
			"chronicle-prompt": { top: 0, height: 180 },
			"chronicle-turn-trn_1": { top: 500, height: 320 },
			"chronicle-turn-trn_2": { top: 1_500, height: 320 },
			"chronicle-action-section": { top: 2_250, height: 180 },
		});
		FakeResizeObserver.triggerAll();
		await flushUi();

		const recoveryButton = target.querySelector<HTMLButtonElement>(
			'[data-rail-kind="turn"][data-turn-record-id="trn_2"]',
		);
		expect(recoveryButton).toBeTruthy();
		expect(target.querySelector('[data-rail-tone="error_recovery"]')).toBeNull();
		recoveryButton?.click();
		await flushUi();

		window.dispatchEvent(new KeyboardEvent("keydown", { key: "r" }));
		await flushUi();

		expect(target.querySelector('[data-section="process-inspector"]')).toBeTruthy();
	});

	it("keeps the failed-turn rail item active while the viewport is focused on the failed turn", async () => {
		const { target, viewport } = await mountSubject(createContinuableFailedDetail());
		installViewportMetrics(viewport, { clientHeight: 900, scrollHeight: 4_000 });
		await flushUi();
		installAnchorLayoutMetrics(target, {
			"chronicle-prompt": { top: 0, height: 180 },
			"chronicle-turn-trn_1": { top: 500, height: 320 },
			"chronicle-turn-trn_2": { top: 1_500, height: 320 },
			"chronicle-action-section": { top: 3_000, height: 180 },
		});
		FakeResizeObserver.triggerAll();
		await flushUi();

		viewport.scrollTop = 900;
		viewport.dispatchEvent(new Event("scroll"));
		await flushUi();

		const failedTurnButton = target.querySelector<HTMLButtonElement>(
			'[data-rail-kind="turn"][data-turn-record-id="trn_2"]',
		);
		const recoveryButton = target.querySelector<HTMLButtonElement>(
			'[data-rail-tone="error_recovery"]',
		);
		const failedTurnSection = target.querySelector<HTMLElement>(
			'[data-section="chronicle-turn"][data-turn-record-id="trn_2"]',
		);
		const recoverySection = target.querySelector<HTMLElement>(
			'[data-section="current-turn-recovery"]',
		);
		expect(failedTurnButton).toBeTruthy();
		expect(recoveryButton).toBeNull();
		expect(failedTurnSection).toBeTruthy();
		expect(recoverySection).toBeTruthy();
		expect(failedTurnButton?.dataset.active).toBe("true");
		expect(failedTurnSection?.dataset.focused).toBe("true");
		expect(recoverySection?.dataset.focused).toBe("false");
	});

	it("does not steal focus when a question request arrives passively", async () => {
		const { target } = await mountSubject(createQuestionRequestDetail());
		await flushUi();

		const request = target.querySelector<HTMLElement>("[data-question-request-id='qst_1']");
		expect(request).toBeTruthy();
		expect(request?.closest('[data-section="thinking-preview"]')).toBeTruthy();
		expect(request?.contains(document.activeElement)).toBe(false);
	});

	it("shows waiting for answers header status when a question request is open", async () => {
		const { target } = await mountSubject(createQuestionRequestDetail());
		await flushUi();

		const status = target.querySelector<HTMLElement>(
			'[data-section="process-header-status"][data-process-status="waiting"]',
		);
		expect(status).toBeTruthy();
		expect(status?.textContent).toContain("Waiting for answers");
	});

	it.each([
		"recorded",
		"unavailable",
	])("opens a read-only question summary when the trace is %s", async (traceState) => {
		const detail = createQuestionRequestDetail();
		if (traceState === "unavailable") {
			const activeTurn = detail.primaryPath.turnState.activeTurn;
			if (!activeTurn) throw new Error("Expected an active turn");
			activeTurn.assistant.text = "";
			activeTurn.assistant.thinking = "";
			activeTurn.toolCalls = [];
			activeTurn.traceItems = [];
			activeTurn.eventWindowTruncated = true;
		}
		const { target } = await mountSubject(detail);
		await flushUi();

		target
			.querySelector<HTMLButtonElement>(
				'[data-section="live-tail"] [data-action="open-turn-details"]',
			)
			?.click();
		await flushUi();

		const overlay = target.querySelector<HTMLElement>('[data-section="process-inspector"]');
		expect(overlay).toBeTruthy();
		expect(overlay?.querySelector("[data-question-request-id='qst_1']")).toBeTruthy();
		expect(overlay?.querySelector("form")).toBeNull();
		expect(
			target.querySelector('[data-section="live-tail"] [data-question-request-id="qst_1"] form'),
		).toBeTruthy();
	});

	it("notifies about follow-up questions without interrupting history until the toast is opened", async () => {
		const initialDetail = createQuestionRequestDetail();
		const answeredRequest = {
			...initialDetail.questionRequests[0],
			status: "answered" as const,
			answers: ["Safe"],
			answeredAt: "2026-01-01T00:01:30Z",
		};
		const { target, viewport } = await mountSubject(initialDetail);
		const metrics = installViewportMetrics(viewport, { clientHeight: 900, scrollHeight: 2_400 });
		mockSubmitQuestionAnswers.mockResolvedValue(answeredRequest);
		await flushUi();

		const firstRequest = target.querySelector<HTMLElement>("[data-question-request-id='qst_1']");
		const firstOption = firstRequest?.querySelector<HTMLInputElement>("input[type='radio']");
		expect(firstOption).toBeTruthy();
		firstOption?.click();
		await flushUi();
		firstRequest?.querySelector<HTMLButtonElement>("button[type='submit']")?.click();
		await flushUi();
		expect(mockSubmitQuestionAnswers).toHaveBeenCalledOnce();

		viewport.scrollTop = 300;
		viewport.dispatchEvent(new Event("scroll"));
		target.querySelector<HTMLButtonElement>('[data-action="open-reasoning-details"]')?.click();
		await flushUi();
		const closeOverlay = target.querySelector<HTMLButtonElement>(
			'[data-action="return-to-process"]',
		);
		expect(closeOverlay).toBeTruthy();
		expect(document.activeElement).toBe(target.querySelector("#inspector-heading"));
		const previousScrollTop = metrics.getScrollTop();
		vi.mocked(HTMLElement.prototype.scrollIntoView).mockClear();

		mockFetchProcessDetail.mockResolvedValue(createReplacementQuestionRequestDetail());
		handleWsEvent(
			createDurableWsFrame({
				type: "process.event",
				instanceId: "agt_1",
				payload: {
					eventType: "question_requested",
					level: "info",
					message: "Operator answers requested",
				},
			}),
		);
		handleToastFrame({
			protocol: "leitwerk/ws/v1",
			type: "process.toast",
			durability: "ephemeral",
			sentAt: "2026-01-01T00:01:45Z",
			instanceId: "agt_1",
			payload: {
				instanceId: "agt_1",
				level: "warn",
				message: "The active turn is waiting for your answers.",
				eventType: "question_requested",
				dedupeKey: "question-request:qst_2",
				ttlMs: 10_000,
				focusTarget: { kind: "question_request", requestId: "qst_2" },
			},
		});
		await vi.advanceTimersByTimeAsync(120);
		await flushUi();

		const followUp = target.querySelector<HTMLElement>("[data-question-request-id='qst_2']");
		expect(followUp).toBeTruthy();
		const liveReasoning = target.querySelector<HTMLElement>(
			'[data-section="live-tail"] [data-section="reasoning-questions"]',
		);
		const answeredQuestion = liveReasoning?.querySelector<HTMLElement>(
			"[data-question-request-id='qst_1']",
		);
		expect(answeredQuestion?.textContent).toContain("Use the existing tracker");
		expect(answeredQuestion?.querySelector("form")).toBeNull();
		expect(liveReasoning?.querySelectorAll("form")).toHaveLength(1);
		expect(liveReasoning?.contains(followUp)).toBe(true);
		expect(document.activeElement).toBe(target.querySelector("#inspector-heading"));
		expect(metrics.getScrollTop()).toBe(previousScrollTop);
		expect(HTMLElement.prototype.scrollIntoView).not.toHaveBeenCalled();
		expect(target.querySelector('[data-section="process-inspector"]')).toBeTruthy();
		const notification = get(toastStore).find(
			(toast) => toast.dedupeKey === "question-request:qst_2",
		);
		expect(notification).toMatchObject({
			message: "The active turn is waiting for your answers.",
			focusTarget: { kind: "question_request", requestId: "qst_2" },
		});
		if (!notification) throw new Error("Expected follow-up question notification");
		openToast(notification.id);
		await flushUi();

		expect(target.querySelector('[data-section="process-inspector"]')).toBeNull();
		expect(
			target.querySelector("[data-question-request-id='qst_2']")?.contains(document.activeElement),
		).toBe(true);
		expect(get(toastStore)).toHaveLength(0);
	});

	it("reveals the requested question from a toast and returns to the first unanswered question with .", async () => {
		const detail = createQuestionRequestDetail();
		detail.questionRequests = [
			...detail.questionRequests,
			createTestQuestionRequest({ id: "qst_2", turnRecordId: "trn_live", toolCallId: "tool_2" }),
		];
		const { viewport } = await mountSubject(detail);
		installViewportMetrics(viewport, { clientHeight: 420, scrollHeight: 2_400 });
		await flushUi();
		const legends = viewport.querySelectorAll<HTMLLegendElement>("form legend");
		expect(legends).toHaveLength(2);
		const [first, second] = legends;
		installElementLayoutMetrics(first, { top: 500, height: 40, offsetParent: viewport });
		installElementLayoutMetrics(second, { top: 1_350, height: 40, offsetParent: viewport });
		const expectVisible = (legend: HTMLElement) => {
			expect(viewport.scrollTop).toBeLessThanOrEqual(legend.offsetTop);
			expect(viewport.scrollTop + viewport.clientHeight).toBeGreaterThanOrEqual(
				legend.offsetTop + legend.offsetHeight,
			);
		};

		queuePendingProcessToastFocus({
			instanceId: "agt_1",
			target: { kind: "question_request", requestId: "qst_2" },
			queuedAt: "2026-01-01T00:05:00Z",
		});
		await flushUi();
		FakeResizeObserver.triggerAll();
		await flushUi();
		expect(second.closest("form")?.contains(document.activeElement)).toBe(true);
		expectVisible(second);

		(document.activeElement as HTMLElement).blur();
		window.dispatchEvent(new KeyboardEvent("keydown", { key: "." }));
		await flushUi();
		expectVisible(first);
	});

	it("focuses the action section when opened from an action-required toast", async () => {
		queuePendingProcessToastFocus({
			instanceId: "agt_1",
			target: { kind: "action_required" },
			queuedAt: "2026-01-01T00:05:00Z",
		});
		const { target, viewport } = await mountSubject(createActionRequiredDetail());
		installViewportMetrics(viewport, { clientHeight: 900, scrollHeight: 2_400 });
		await flushUi();
		installAnchorLayoutMetrics(target, {
			"chronicle-prompt": { top: 0, height: 180 },
			"chronicle-turn-trn_1": { top: 500, height: 320 },
			"chronicle-turn-trn_2": { top: 1_500, height: 320 },
			"chronicle-action-section": { top: 2_300, height: 100 },
		});
		FakeResizeObserver.triggerAll();
		await flushUi();

		const actionButton = target.querySelector<HTMLButtonElement>(
			'[data-section="action-required-indicator"]',
		);
		const actionSection = target.querySelector<HTMLElement>(
			'[data-section="leaf-outcome-actions"]',
		);
		expect(actionButton).toBeTruthy();
		expect(actionSection).toBeTruthy();
		expect(actionButton?.dataset.active).toBe("true");
		expect(actionSection?.dataset.focused).toBe("true");
	});

	it("focuses the failed step when opened from a failure toast", async () => {
		queuePendingProcessToastFocus({
			instanceId: "agt_1",
			target: { kind: "turn_failed" },
			queuedAt: "2026-01-01T00:05:00Z",
		});
		const { target, viewport } = await mountSubject(createContinuableFailedDetail());
		installViewportMetrics(viewport, { clientHeight: 900, scrollHeight: 4_000 });
		await flushUi();
		installAnchorLayoutMetrics(target, {
			"chronicle-prompt": { top: 0, height: 180 },
			"chronicle-turn-trn_1": { top: 500, height: 320 },
			"chronicle-turn-trn_2": { top: 1_500, height: 320 },
			"chronicle-action-section": { top: 3_000, height: 180 },
		});
		FakeResizeObserver.triggerAll();
		await flushUi();

		const failedTurnButton = target.querySelector<HTMLButtonElement>(
			'[data-rail-kind="turn"][data-turn-record-id="trn_2"]',
		);
		const recoveryButton = target.querySelector<HTMLButtonElement>(
			'[data-rail-tone="error_recovery"]',
		);
		const failedTurnSection = target.querySelector<HTMLElement>(
			'[data-section="chronicle-turn"][data-turn-record-id="trn_2"]',
		);
		expect(failedTurnButton).toBeTruthy();
		expect(recoveryButton).toBeNull();
		expect(failedTurnSection).toBeTruthy();
		expect(failedTurnButton?.dataset.active).toBe("true");
		expect(failedTurnSection?.dataset.focused).toBe("true");
	});

	it("focuses the process error section when opened from a worker-failure toast", async () => {
		queuePendingProcessToastFocus({
			instanceId: "agt_1",
			target: { kind: "worker_failed" },
			queuedAt: "2026-01-01T00:05:00Z",
		});
		const { target, viewport } = await mountSubject(createWorkerFailedDetail());
		installViewportMetrics(viewport, { clientHeight: 900, scrollHeight: 3_000 });
		await flushUi();
		installAnchorLayoutMetrics(target, {
			"chronicle-prompt": { top: 0, height: 180 },
			"chronicle-turn-trn_1": { top: 500, height: 320 },
			"chronicle-turn-trn_2": { top: 1_500, height: 320 },
			"chronicle-process-error-section": { top: 2_300, height: 180 },
		});
		FakeResizeObserver.triggerAll();
		await flushUi();

		const processErrorButton = target.querySelector<HTMLButtonElement>(
			'[data-section="action-required-indicator"][data-rail-tone="error_recovery"]',
		);
		const processErrorSection = target.querySelector<HTMLElement>(
			'[data-section="current-process-error"]',
		);
		expect(processErrorButton).toBeTruthy();
		expect(processErrorSection).toBeTruthy();
		expect(processErrorButton?.dataset.active).toBe("true");
		expect(processErrorSection?.dataset.focused).toBe("true");
	});

	it("closes the process inspector before applying action-required toast focus", async () => {
		const { target, viewport } = await mountSubject(createActionRequiredDetail());
		installViewportMetrics(viewport, { clientHeight: 900, scrollHeight: 2_400 });
		await flushUi();
		installAnchorLayoutMetrics(target, {
			"chronicle-prompt": { top: 0, height: 180 },
			"chronicle-turn-trn_1": { top: 500, height: 320 },
			"chronicle-turn-trn_2": { top: 1_500, height: 320 },
			"chronicle-action-section": { top: 2_300, height: 100 },
		});
		FakeResizeObserver.triggerAll();
		await flushUi();

		const processInfoButton = Array.from(target.querySelectorAll("button")).find(
			(button) => button.textContent?.trim() === "Inspect process",
		) as HTMLButtonElement | undefined;
		expect(processInfoButton).toBeTruthy();
		processInfoButton?.click();
		await flushUi();
		expect(target.querySelector('[data-section="process-inspector"]')).toBeTruthy();

		queuePendingProcessToastFocus({
			instanceId: "agt_1",
			target: { kind: "action_required" },
			queuedAt: "2026-01-01T00:05:00Z",
		});
		await flushUi();

		const actionButton = target.querySelector<HTMLButtonElement>(
			'[data-section="action-required-indicator"]',
		);
		const actionSection = target.querySelector<HTMLElement>(
			'[data-section="leaf-outcome-actions"]',
		);
		expect(target.querySelector('[data-section="process-inspector"]')).toBeNull();
		expect(actionButton?.dataset.active).toBe("true");
		expect(actionSection?.dataset.focused).toBe("true");
	});

	it("closes the execution inspector before applying failed-step toast focus", async () => {
		const { target, viewport } = await mountSubject(createContinuableFailedDetail());
		installViewportMetrics(viewport, { clientHeight: 900, scrollHeight: 4_000 });
		await flushUi();
		installAnchorLayoutMetrics(target, {
			"chronicle-prompt": { top: 0, height: 180 },
			"chronicle-turn-trn_1": { top: 500, height: 320 },
			"chronicle-turn-trn_2": { top: 1_500, height: 320 },
			"chronicle-action-section": { top: 3_000, height: 180 },
		});
		FakeResizeObserver.triggerAll();
		await flushUi();

		const detailButtons = target.querySelectorAll<HTMLButtonElement>(
			'[data-action="open-reasoning-details"]',
		);
		expect(detailButtons.length).toBeGreaterThan(0);
		detailButtons[detailButtons.length - 1]?.click();
		await flushUi();
		expect(target.querySelector('[data-section="process-inspector"]')).toBeTruthy();

		queuePendingProcessToastFocus({
			instanceId: "agt_1",
			target: { kind: "turn_failed" },
			queuedAt: "2026-01-01T00:05:00Z",
		});
		await flushUi();

		const failedTurnButton = target.querySelector<HTMLButtonElement>(
			'[data-rail-kind="turn"][data-turn-record-id="trn_2"]',
		);
		const failedTurnSection = target.querySelector<HTMLElement>(
			'[data-section="chronicle-turn"][data-turn-record-id="trn_2"]',
		);
		expect(target.querySelector('[data-section="process-inspector"]')).toBeNull();
		expect(failedTurnButton?.dataset.active).toBe("true");
		expect(failedTurnSection?.dataset.focused).toBe("true");
	});

	it("lets arrow navigation move between the latest turn and the action-required rail item", async () => {
		const { target, viewport } = await mountSubject(createActionRequiredDetail());
		installViewportMetrics(viewport, { clientHeight: 900, scrollHeight: 2_400 });
		await flushUi();
		installAnchorLayoutMetrics(target, {
			"chronicle-prompt": { top: 0, height: 180 },
			"chronicle-turn-trn_1": { top: 500, height: 320 },
			"chronicle-turn-trn_2": { top: 1_500, height: 320 },
			"chronicle-action-section": { top: 2_300, height: 100 },
		});
		FakeResizeObserver.triggerAll();
		await flushUi();

		const lastTurnButton = target.querySelector<HTMLButtonElement>('[data-turn-record-id="trn_2"]');
		const actionButton = target.querySelector<HTMLButtonElement>(
			'[data-section="action-required-indicator"]',
		);
		const actionSection = target.querySelector<HTMLElement>(
			'[data-section="leaf-outcome-actions"]',
		);
		const lastTurnSection = target.querySelector<HTMLElement>(
			'[data-section="chronicle-turn"][data-turn-record-id="trn_2"]',
		);
		expect(lastTurnButton).toBeTruthy();
		expect(actionButton).toBeTruthy();
		expect(actionSection).toBeTruthy();
		expect(lastTurnSection).toBeTruthy();
		expect(actionButton?.dataset.active).toBe("true");
		expect(lastTurnButton?.dataset.active).toBe("false");
		expect(actionSection?.dataset.focused).toBe("true");
		expect(lastTurnSection?.dataset.focused).toBe("false");

		actionButton?.dispatchEvent(
			new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true }),
		);
		await flushUi();
		expect(lastTurnButton?.dataset.active).toBe("true");
		expect(actionButton?.dataset.active).toBe("false");
		expect(actionSection?.dataset.focused).toBe("false");
		expect(lastTurnSection?.dataset.focused).toBe("true");

		lastTurnButton?.dispatchEvent(
			new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }),
		);
		await flushUi();
		expect(actionButton?.dataset.active).toBe("true");
		expect(lastTurnButton?.dataset.active).toBe("false");
		expect(actionSection?.dataset.focused).toBe("true");
		expect(lastTurnSection?.dataset.focused).toBe("false");
	});

	it("renders scheduled-action detail in the turn rail", async () => {
		const { target } = await mountSubject(createScheduledActionRailDetail());
		await flushUi();

		const scheduledButton = target.querySelector<HTMLButtonElement>(
			'[data-section="action-required-indicator"][data-rail-tone="scheduled_action"]',
		);
		const detail = scheduledButton?.querySelector<HTMLElement>(".rail-detail");
		expect(scheduledButton).toBeTruthy();
		expect(detail).toBeTruthy();
		expect(detail?.textContent).toContain("Approve patch");
		expect(detail?.textContent).toContain("Implement the next revision");
	});

	it("shows the policy block and lock copy for a blocked scheduled action", async () => {
		const { target } = await mountSubject(createBlockedScheduledActionRailDetail());
		await flushUi();

		const section = target.querySelector('[data-section="scheduled-action"]');
		expect(section?.textContent).toContain("Blocked — The selected model is unavailable");
		expect(section?.textContent).toContain(
			"This process remains locked while the scheduled action is blocked or until it is canceled.",
		);
	});

	it("keeps the compact action composer beside the result until the detailed form is in view", async () => {
		const { target, viewport } = await mountSubject(createActionRequiredDetail());
		const metrics = await installActionChronicleLayout(target, viewport, 1_200);

		target.querySelector<HTMLButtonElement>('[aria-label="Options for Approve patch"]')?.click();
		await flushUi();

		const actionForm = target.querySelector<HTMLElement>(
			'form[data-action-form-id="approve_patch"]',
		);
		expect(actionForm).toBeTruthy();
		if (!actionForm) {
			throw new Error("Expected an open action form");
		}
		installElementLayoutMetrics(actionForm, { top: 2_300, height: 1_000, offsetParent: viewport });
		metrics.setScrollHeight(3_600);
		metrics.setScrollTop(1_500);
		viewport.dispatchEvent(new Event("scroll"));
		await flushUi();

		expect(target.querySelector('[data-section="compact-action-composer"]')).toBeNull();

		expect(await scrollToCompactActionComposer(target, viewport, metrics)).toBeTruthy();
	});

	it("preserves the canonical compact selection and primary prompt across scroll unmounts", async () => {
		const detail = createActionRequiredDetailWithMultipleActions();
		const approve = detail.actions[0];
		const revise = detail.actions[1];
		if (!approve || !revise) throw new Error("Expected two actions");
		setSingleTextareaActionForm(approve, "Approval notes", {
			formId: "approve",
			primaryPrompt: true,
		});
		setSingleTextareaActionForm(revise, "Revision notes", {
			formId: "revise",
			primaryPrompt: true,
		});

		const { target, viewport } = await mountSubject(detail);
		const metrics = await installActionChronicleLayout(target, viewport, 500);
		expect(await scrollToCompactActionComposer(target, viewport, metrics)).toBeTruthy();

		let choice = target.querySelector<HTMLSelectElement>("#compact-action-choice");
		expect(choice?.value).toBe("approve_patch");
		if (!choice) throw new Error("Expected compact action choice");
		choice.value = "request_revision";
		choice.dispatchEvent(new Event("change", { bubbles: true }));
		await flushUi();
		const textarea = target.querySelector<HTMLTextAreaElement>(
			'[data-section="compact-action-composer"] textarea',
		);
		if (!textarea) throw new Error("Expected compact primary prompt");
		textarea.value = "Keep the rollout smaller.";
		textarea.dispatchEvent(new Event("input", { bubbles: true }));
		await flushUi();

		metrics.setScrollTop(1_500);
		viewport.dispatchEvent(new Event("scroll"));
		await flushUi();
		expect(target.querySelector('[data-section="compact-action-composer"]')).toBeNull();

		expect(await scrollToCompactActionComposer(target, viewport, metrics)).toBeTruthy();
		choice = target.querySelector<HTMLSelectElement>("#compact-action-choice");
		expect(choice?.value).toBe("request_revision");
		expect(
			target.querySelector<HTMLTextAreaElement>('[data-section="compact-action-composer"] textarea')
				?.value,
		).toBe("Keep the rollout smaller.");
	});

	it("clears compact validation when a refresh reconciles to another action", async () => {
		const detail = createActionRequiredDetailWithMultipleActions();
		const approve = detail.actions[0];
		const revise = detail.actions[1];
		if (!approve || !revise) throw new Error("Expected two actions");
		setSingleTextareaActionForm(approve, "Approval notes", {
			formId: "approve",
			required: true,
		});
		setSingleTextareaActionForm(revise, "Revision notes", {
			formId: "revise",
			required: true,
		});

		const { target, viewport } = await mountSubject(detail);
		const metrics = await installActionChronicleLayout(target, viewport, 500);
		expect(await scrollToCompactActionComposer(target, viewport, metrics)).toBeTruthy();
		target
			.querySelector<HTMLFormElement>('[data-section="compact-action-composer"] form')
			?.dispatchEvent(new SubmitEvent("submit", { bubbles: true, cancelable: true }));
		await flushUi();
		expect(
			target.querySelector('[data-section="compact-action-composer"] [role="alert"]')?.textContent,
		).toContain("Approval notes is required.");

		const refreshedDetail = structuredClone(detail);
		refreshedDetail.actions = [structuredClone(revise)];
		refreshedDetail.process.title = "Refreshed action selection";
		mockFetchProcessDetail.mockResolvedValue(refreshedDetail);
		handleWsEvent(
			createDurableWsFrame({
				type: "process.updated",
				instanceId: "agt_1",
				payload: {
					process: { title: "Refreshed action selection" },
					changedFields: ["title"],
				},
			}),
		);
		await vi.advanceTimersByTimeAsync(121);
		await flushUi();

		expect(target.querySelector<HTMLSelectElement>("#compact-action-choice")?.value).toBe(
			"request_revision",
		);
		expect(
			target.querySelector('[data-section="compact-action-composer"] [role="alert"]'),
		).toBeNull();
		expect(
			target
				.querySelector<HTMLTextAreaElement>('[data-section="compact-action-composer"] textarea')
				?.getAttribute("aria-invalid"),
		).toBeNull();
	});

	it.each([
		["with input", '[data-action-id="approve_patch"]', { message: "" }],
		["with scheduling only", '[aria-label="Options for Approve patch"]', {}],
	] as const)("uses the shared scheduling controls for an action %s", async (kind, opener, input) => {
		vi.setSystemTime(new Date(2026, 3, 24, 18, 45, 0, 0));
		const pending = Promise.withResolvers<{ kind: "scheduled"; scheduledAction: null }>();
		mockPostProcessAction.mockReturnValueOnce(pending.promise);
		const detail = createActionRequiredDetail();
		const action = detail.actions[0];
		if (!action) throw new Error("Expected an action");
		if (kind === "with input") {
			setSingleTextareaActionForm(action, "Notes");
		} else {
			action.supportsNextTurnModelOverride = false;
		}
		const { target } = await mountSubject(detail);
		await flushUi();

		target.querySelector<HTMLButtonElement>(opener)?.click();
		await flushUi();
		const scheduleRadios = target.querySelectorAll<HTMLInputElement>(
			'input[name="schedule-approve_patch"]',
		);
		scheduleRadios[1]?.click();
		await flushUi();

		const picker = target.querySelector<HTMLElement>(
			'[data-section="action-schedule-once-picker"]',
		);
		const dateInput = target.querySelector<HTMLInputElement>(
			"#process-action-approve_patch-__schedule-run-at",
		);
		const hourSelect = target.querySelector<HTMLSelectElement>(
			"#process-action-approve_patch-__schedule-run-at-hour",
		);
		const minuteSelect = target.querySelector<HTMLSelectElement>(
			"#process-action-approve_patch-__schedule-run-at-minute",
		);

		expect(picker?.dataset.timeFormat).toBe("24-hour");
		expect(target.querySelector('input[type="datetime-local"]')).toBeNull();
		expect(hourSelect?.options[1]?.value).toBe("00");
		expect(hourSelect?.options[24]?.value).toBe("23");
		expect(dateInput?.value).toBe("2026-04-24");
		expect(hourSelect?.value).toBe("18");
		expect(minuteSelect?.value).toBe("45");

		if (!dateInput || !hourSelect || !minuteSelect) {
			throw new Error("Expected scheduled action picker controls");
		}
		dateInput.value = "2026-04-24";
		dateInput.dispatchEvent(new Event("input", { bubbles: true }));
		hourSelect.value = "18";
		hourSelect.dispatchEvent(new Event("change", { bubbles: true }));
		minuteSelect.value = "45";
		minuteSelect.dispatchEvent(new Event("change", { bubbles: true }));
		await flushUi();

		const submit = target.querySelector<HTMLButtonElement>(
			'form[data-action-form-id="approve_patch"] button[type="submit"]',
		);
		if (!submit) throw new Error("Expected schedule submit button");
		expect(submit.textContent?.trim()).toBe("Schedule action");
		submit.click();
		await flushUi();
		expect(submit.textContent?.trim()).toBe("Saving schedule…");
		expect(mockPostProcessAction).toHaveBeenCalledWith(
			"agt_1",
			"approve_patch",
			input,
			expect.objectContaining({
				schedule: {
					mode: "once",
					runAt: new Date(2026, 3, 24, 18, 45, 0, 0).toISOString(),
				},
			}),
		);
		pending.resolve({ kind: "scheduled", scheduledAction: null });
		await flushUi();
		expect(target.querySelector('[data-section="action-confirmation"]')).toBeNull();
	});

	it("does not replay composer Options when editing the saved schedule", async () => {
		const detail = createActionRequiredDetail();
		const action = detail.actions[0];
		if (!action) throw new Error("Expected an action");
		setSingleTextareaActionForm(action, "Notes", { primaryPrompt: true });
		const { target, viewport } = await mountSubject(detail);
		const metrics = await installActionChronicleLayout(target, viewport, 500);
		const composer = await scrollToCompactActionComposer(target, viewport, metrics);
		composer?.querySelector<HTMLButtonElement>(".options-button")?.click();
		await flushUi();
		expect(document.activeElement?.closest('[data-section="action-run-options"]')).toBeTruthy();

		const saved = createScheduledActionRailDetail();
		if (!saved.scheduledAction) throw new Error("Expected a schedule");
		saved.scheduledAction.action = action;
		mockFetchProcessDetail.mockResolvedValue(saved);
		mockPostProcessAction.mockResolvedValueOnce({
			kind: "scheduled",
			scheduledAction: saved.scheduledAction,
		});
		target.querySelectorAll<HTMLInputElement>('input[name="schedule-approve_patch"]')[1]?.click();
		await flushUi();
		target
			.querySelector<HTMLButtonElement>(
				'form[data-action-form-id="approve_patch"] button[type="submit"]',
			)
			?.click();
		await flushUi();
		const edit = Array.from(target.querySelectorAll("button")).find(
			(button) => button.textContent?.trim() === "Edit",
		);
		expect(edit).toBeTruthy();
		edit?.click();
		await flushUi();
		expect(document.activeElement).toBe(
			target.querySelector('form[data-action-form-id="approve_patch"] textarea'),
		);
		expect(
			target.querySelector('details[open] [data-section="action-schedule-once-picker"]'),
		).toBeTruthy();
	});

	it("reschedules with the saved model while the action preview is pending", async () => {
		const existingRunDate = new Date("2026-01-01T01:00:00Z");
		const detail = createScheduledActionRailDetail();
		if (!detail.scheduledAction) throw new Error("Expected a schedule");
		setSingleTextareaActionForm(detail.scheduledAction.action, "Message");
		const input = { message: "Saved instructions" };
		detail.scheduledAction.input = input;
		const { target } = await mountSubject(detail);
		mockFetchProcessActionModelPreview.mockReturnValueOnce(new Promise(() => {}));
		await flushUi();

		const editButton = Array.from(target.querySelectorAll<HTMLButtonElement>("button")).find(
			(button) => button.textContent?.trim() === "Edit",
		);
		expect(editButton).toBeTruthy();
		editButton?.click();
		await flushUi();

		const picker = target.querySelector<HTMLElement>(
			'[data-section="action-schedule-once-picker"]',
		);
		const dateInput = target.querySelector<HTMLInputElement>(
			"#process-action-approve_patch-__schedule-run-at",
		);
		const hourSelect = target.querySelector<HTMLSelectElement>(
			"#process-action-approve_patch-__schedule-run-at-hour",
		);
		const minuteSelect = target.querySelector<HTMLSelectElement>(
			"#process-action-approve_patch-__schedule-run-at-minute",
		);

		expect(mockFetchProcessActionModelPreview).toHaveBeenCalledWith(
			"agt_1",
			"approve_patch",
			input,
		);
		expect(picker?.dataset.timeFormat).toBe("24-hour");
		expect(target.querySelector('input[type="datetime-local"]')).toBeNull();
		const expectedExistingRunDate = `${existingRunDate.getFullYear()}-${String(
			existingRunDate.getMonth() + 1,
		).padStart(2, "0")}-${String(existingRunDate.getDate()).padStart(2, "0")}`;
		expect(dateInput?.value).toBe(expectedExistingRunDate);
		expect(hourSelect?.value).toBe(String(existingRunDate.getHours()).padStart(2, "0"));
		expect(minuteSelect?.value).toBe(String(existingRunDate.getMinutes()).padStart(2, "0"));

		if (!dateInput || !hourSelect || !minuteSelect) {
			throw new Error("Expected scheduled action picker controls");
		}
		dateInput.value = "2026-04-24";
		dateInput.dispatchEvent(new Event("input", { bubbles: true }));
		hourSelect.value = "18";
		hourSelect.dispatchEvent(new Event("change", { bubbles: true }));
		minuteSelect.value = "45";
		minuteSelect.dispatchEvent(new Event("change", { bubbles: true }));
		await flushUi();

		target
			.querySelector<HTMLButtonElement>(
				'form[data-action-form-id="approve_patch"] button[type="submit"]',
			)
			?.click();
		await flushUi();

		expect(mockUpdateScheduledAction).toHaveBeenCalledWith(
			"fut_1",
			input,
			expect.objectContaining({
				nextTurnModelProfileId: "gpt-5-mini",
				schedule: {
					mode: "once",
					runAt: new Date(2026, 3, 24, 18, 45, 0, 0).toISOString(),
				},
			}),
		);
	});

	it("discards a local Run now choice when another operator schedules the action", async () => {
		const { target } = await mountSubject(createActionRequiredDetail());
		await flushUi();
		target.querySelector<HTMLButtonElement>('[aria-label="Options for Approve patch"]')?.click();
		await flushUi();
		const modes = target.querySelectorAll<HTMLInputElement>('input[name="schedule-approve_patch"]');
		expect(modes).toHaveLength(2);
		modes[1]?.click();
		await flushUi();
		modes[0]?.click();
		await flushUi();

		mockFetchProcessDetail.mockResolvedValue(createScheduledActionRailDetail());
		mockWs.set({ status: "connected", serverVersion: null, reconnectCount: 1 });
		await flushUi();
		target.querySelector<HTMLButtonElement>('[data-section="scheduled-action"] button')?.click();
		await flushUi();
		expect(target.querySelector('[data-section="action-schedule-once-picker"]')).toBeTruthy();
	});

	it("runs now when a schedule edited locally is canceled elsewhere", async () => {
		const { target } = await mountSubject(createScheduledActionRailDetail());
		await flushUi();
		target.querySelector<HTMLButtonElement>('[data-section="scheduled-action"] button')?.click();
		await flushUi();
		const modes = target.querySelectorAll<HTMLInputElement>('input[name="schedule-approve_patch"]');
		for (const mode of modes) {
			mode.click();
			await flushUi();
		}
		const minute = target.querySelector<HTMLSelectElement>('select[aria-label="Minute"]');
		if (!minute) throw new Error("Expected the scheduled action editor");
		minute.value = "37";
		minute.dispatchEvent(new Event("change", { bubbles: true }));
		await flushUi();

		mockFetchProcessDetail.mockResolvedValue({
			...createActionRequiredDetail(),
			scheduledAction: null,
		});
		mockWs.set({ status: "connected", serverVersion: null, reconnectCount: 1 });
		await flushUi();
		target.querySelector<HTMLButtonElement>('[aria-label="Options for Approve patch"]')?.click();
		await flushUi();

		const form = target.querySelector('form[data-action-form-id="approve_patch"]');
		expect(form?.querySelector("input:checked")?.closest("label")?.textContent?.trim()).toBe(
			"Run now",
		);
		mockPostProcessAction.mockResolvedValue({ kind: "success" });
		form?.querySelector<HTMLButtonElement>('button[type="submit"]')?.click();
		await flushUi();
		expect(mockPostProcessAction).toHaveBeenCalledWith(
			"agt_1",
			"approve_patch",
			{},
			expect.objectContaining({ schedule: { mode: "now" } }),
		);
	});

	it("preserves scheduled editing while collapsing and re-expanding its projection", async () => {
		mockUpdateScheduledAction.mockReset();
		mockUpdateScheduledAction.mockResolvedValue({ kind: "success" });
		const { target } = await mountSubject(createScheduledActionRailDetail());
		await flushUi();

		Array.from(target.querySelectorAll<HTMLButtonElement>("button"))
			.find((button) => button.textContent?.trim() === "Edit")
			?.click();
		await flushUi();
		Array.from(target.querySelectorAll<HTMLButtonElement>("button"))
			.find((button) => button.textContent?.trim() === "Cancel")
			?.click();
		await flushUi();

		expect(target.querySelector('form[data-action-form-id="approve_patch"]')).toBeNull();
		const actionButton = target.querySelector<HTMLButtonElement>(
			'[data-action-id="approve_patch"]',
		);
		expect(actionButton).toBeTruthy();
		actionButton?.click();
		await flushUi();
		target
			.querySelector<HTMLButtonElement>(
				'form[data-action-form-id="approve_patch"] button[type="submit"]',
			)
			?.click();
		await flushUi();

		expect(mockUpdateScheduledAction).toHaveBeenCalledWith(
			"fut_1",
			{},
			expect.objectContaining({
				nextTurnModelProfileId: "gpt-5-mini",
				schedule: { mode: "once", runAt: new Date("2026-01-01T01:00:00Z").toISOString() },
			}),
		);
		expect(mockPostProcessAction).not.toHaveBeenCalled();
	});

	it("preserves scheduling and model configuration when compactly submitting an edited scheduled action", async () => {
		const existingRunAt = "2026-01-01T01:00:00Z";
		mockUpdateScheduledAction.mockReset();
		mockUpdateScheduledAction.mockResolvedValue({ kind: "success" });
		const { target, viewport } = await mountSubject(createScheduledActionRailDetail());
		const metrics = installViewportMetrics(viewport, { clientHeight: 900, scrollHeight: 2_400 });
		await flushUi();

		const editButton = Array.from(target.querySelectorAll<HTMLButtonElement>("button")).find(
			(button) => button.textContent?.trim() === "Edit",
		);
		expect(editButton).toBeTruthy();
		editButton?.click();
		await flushUi();

		const actionForm = target.querySelector<HTMLElement>(
			'form[data-action-form-id="approve_patch"]',
		);
		if (!actionForm) {
			throw new Error("Expected an open scheduled action form");
		}
		installElementLayoutMetrics(actionForm, {
			top: 2_300,
			height: 1_000,
			offsetParent: viewport,
		});
		metrics.setScrollHeight(3_600);
		expect(await scrollToCompactActionComposer(target, viewport, metrics)).toBeTruthy();

		const compactSubmit = target.querySelector<HTMLButtonElement>(
			'[data-section="compact-action-composer"] .submit-button',
		);
		expect(compactSubmit).toBeTruthy();
		compactSubmit?.click();
		await flushUi();

		expect(mockUpdateScheduledAction).toHaveBeenCalledWith(
			"fut_1",
			{},
			{
				nextTurnModelProfileId: "gpt-5-mini",
				schedule: { mode: "once", runAt: new Date(existingRunAt).toISOString() },
			},
		);
	});

	it("omits an override from compact submission when the current preview is not applicable", async () => {
		const detail = createActionRequiredDetail();
		const action = detail.actions[0];
		if (!action) throw new Error("Expected an action");
		setSingleTextareaActionForm(action, "Notes");
		mockFetchProcessActionModelPreview.mockReset();
		mockFetchProcessActionModelPreview.mockImplementation(
			(_instanceId: string, _actionId: string, input: Record<string, unknown>) =>
				Promise.resolve(
					input.message
						? { kind: "not_applicable", turnId: null, description: null }
						: createActionModelPreview(),
				),
		);
		const { target, viewport } = await mountSubject(detail, {
			preserveActionModelPreviewMock: true,
		});
		const metrics = await installActionChronicleLayout(target, viewport, 1_200);
		target.querySelector<HTMLButtonElement>('[data-action-id="approve_patch"]')?.click();
		await flushUi();

		const modelSelect = target.querySelector<HTMLSelectElement>(
			'select[id$="__next-turn-model-profile"]',
		);
		if (!modelSelect) throw new Error("Expected model override selector");
		modelSelect.value = "gpt-5-mini";
		modelSelect.dispatchEvent(new Event("change", { bubbles: true }));
		const prompt = target.querySelector<HTMLTextAreaElement>(
			"#process-action-approve_patch-message",
		);
		if (!prompt) throw new Error("Expected quick action prompt");
		prompt.value = "Finish without another turn.";
		prompt.dispatchEvent(new Event("input", { bubbles: true }));
		prompt.dispatchEvent(new Event("blur"));
		await flushUi();
		expect(target.querySelector('select[id$="__next-turn-model-profile"]')).toBeNull();
		const actionForm = target.querySelector<HTMLElement>(
			'form[data-action-form-id="approve_patch"]',
		);
		if (!actionForm) throw new Error("Expected open action form");
		installElementLayoutMetrics(actionForm, {
			top: 2_300,
			height: 1_000,
			offsetParent: viewport,
		});
		metrics.setScrollHeight(3_600);

		expect(await scrollToCompactActionComposer(target, viewport, metrics)).toBeTruthy();
		target
			.querySelector<HTMLButtonElement>('[data-section="compact-action-composer"] .submit-button')
			?.click();
		await flushUi();

		expect(mockPostProcessAction).toHaveBeenCalledWith(
			"agt_1",
			"approve_patch",
			{ message: "Finish without another turn." },
			expect.not.objectContaining({ nextTurnModelProfileId: expect.anything() }),
		);
	});

	it.each([
		undefined,
		{ id: "complete", fields: [] },
	])("completes a fieldless action immediately, with form %j", async (form) => {
		const detail = createActionRequiredDetail();
		detail.actions = [
			{
				id: "complete",
				label: "Complete process",
				description: null,
				preview: {
					kind: "terminal",
					turnId: null,
					turnKind: null,
					description: "Complete process",
				},
				supportsScheduling: false,
				supportsNextTurnModelOverride: false,
				form,
			},
		];
		mockPostProcessAction.mockResolvedValue({ kind: "success" });
		const { target } = await mountSubject(detail);
		await flushUi();
		target.querySelector<HTMLButtonElement>('[data-action-id="complete"]')?.click();
		await flushUi();
		expect(mockPostProcessAction.mock.calls).toEqual([["agt_1", "complete", {}, {}]]);
		expect(target.querySelector('form[data-action-form-id="complete"]')).toBeNull();
	});

	it("requires confirmation for a fieldless abort action even from the compact composer", async () => {
		const detail = createActionRequiredDetail();
		detail.actions = [
			{
				id: "abort",
				label: "Abort process",
				description: null,
				preview: { kind: "terminal", turnId: null, turnKind: null, description: "Abort process" },
				supportsScheduling: false,
				supportsNextTurnModelOverride: false,
				destructive: true,
			},
		];
		mockPostProcessAction.mockResolvedValue({ kind: "success" });
		const { target, viewport } = await mountSubject(detail);
		const metrics = await installActionChronicleLayout(target, viewport, 500);
		const composer = await scrollToCompactActionComposer(target, viewport, metrics);
		expect(composer?.querySelector('button[type="submit"]')).toBeNull();
		const openDetails = Array.from(composer?.querySelectorAll("button") ?? []).find(
			(button) => button.textContent?.trim() === "Open details",
		);
		openDetails?.click();
		await flushUi();
		const form = target.querySelector('form[data-action-form-id="abort"]');
		expect(form?.textContent).toContain("Can abort this process");
		expect(mockPostProcessAction).not.toHaveBeenCalled();
		form?.querySelector<HTMLButtonElement>('button[type="submit"]')?.click();
		await flushUi();
		expect(mockPostProcessAction.mock.calls).toEqual([["agt_1", "abort", {}, {}]]);
	});

	it("runs a fieldless action with defaults from the compact composer", async () => {
		const detail = createActionRequiredDetail();
		const action = detail.actions[0];
		if (!action) throw new Error("Expected an action");
		action.supportsNextTurnModelOverride = false;
		mockPostProcessAction.mockResolvedValue({ kind: "success" });
		const { target, viewport } = await mountSubject(detail);
		const metrics = await installActionChronicleLayout(target, viewport, 500);
		const composer = await scrollToCompactActionComposer(target, viewport, metrics);
		composer?.querySelector<HTMLButtonElement>('button[type="submit"]')?.click();
		await flushUi();
		expect(mockPostProcessAction.mock.calls).toEqual([
			["agt_1", "approve_patch", {}, { schedule: { mode: "now" } }],
		]);
		expect(target.querySelector('[data-section="action-announcement"]')?.textContent).toContain(
			"Action submitted with default settings.",
		);
	});

	it("distinguishes same-name repositories beside the approval button without exposing credentials or local directories", async () => {
		const detail = createSplitApprovalDetail();
		const repo = {
			repoLocatorKind: "remote_url" as const,
			baseBranch: "main",
			workBranch: null,
			externalId: null,
			externalUrl: null,
			pipelineStatus: null,
		};
		detail.launchConfiguration = {
			...emptyLaunchConfiguration(),
			projects: [
				{
					...repo,
					key: "checkout",
					repoLocator: "https://user:example@git.example.test/store/api.git?ref=ignored",
				},
				{ ...repo, key: "billing", repoLocator: "git@git.example.test:billing/api.git" },
				{ ...repo, key: "east", repoLocatorKind: "local_path", repoLocator: "/private/east/notes" },
				{ ...repo, key: "west", repoLocatorKind: "local_path", repoLocator: "/private/west/notes" },
			],
		};

		const { target } = await mountSubject(detail);
		await flushUi();
		const scope = target.querySelector('[data-section="leaf-outcome-actions"]')?.textContent;
		expect(scope).toContain("store/api → main");
		expect(scope).toContain("billing/api → main");
		expect(scope).toContain("east · notes → main");
		expect(scope).toContain("west · notes → main");
		expect(scope).not.toMatch(/user:example|git@|ref=ignored|\/private\//);
	});

	it("approves immediately with defaults, locks conflicting actions, and confirms after refresh", async () => {
		const detail = createSplitApprovalDetail();
		const pending = Promise.withResolvers<{ kind: "success"; warning: string }>();
		mockPostProcessAction.mockReturnValueOnce(pending.promise);
		const { target } = await mountSubject(detail);
		await flushUi();
		const approve = target.querySelector<HTMLButtonElement>('[data-action-id="approve_patch"]');
		const revise = target.querySelector<HTMLButtonElement>('[data-action-id="request_revision"]');
		const caret = target.querySelector<HTMLButtonElement>(
			'[aria-label="Options for Approve patch"]',
		);
		if (!approve || !revise || !caret) throw new Error("Expected the decision controls");
		expect(target.querySelector("form[data-action-form-id]")).toBeNull();
		approve.click();
		await flushUi();
		expect(approve.textContent?.trim()).toBe("Running action…");
		for (const button of [approve, revise, caret]) {
			expect(button.disabled).toBe(true);
			button.click();
		}
		expect(mockPostProcessAction.mock.calls).toEqual([
			["agt_1", "approve_patch", {}, { schedule: { mode: "now" } }],
		]);
		pending.resolve({ kind: "success", warning: "The action was saved, but dispatch failed." });
		await flushUi();
		expect(mockFetchProcessDetail.mock.calls.length).toBeGreaterThan(1);
		expect(target.querySelector('[data-action-id="approve_patch"]')).toBeNull();
		const result = target.querySelector('[data-section="action-announcement"][role="status"]');
		expect(result?.textContent).toContain("Action submitted with default settings.");
		expect(result?.textContent).toContain("The action was saved, but dispatch failed.");

		mockFetchProcessDetail.mockResolvedValue({
			...detail,
			process: { ...detail.process, planRevision: detail.process.planRevision + 1 },
		});
		mockWs.set({ status: "disconnected", serverVersion: null, reconnectCount: 1 });
		await flushUi();
		expect(target.querySelector('[data-section="action-confirmation"]')).toBeNull();
		expect(target.querySelector('[data-action-id="approve_patch"]')).not.toBeNull();
	});

	it("toggles and cancels approval options without applying them, then submits defaults even with a draft open", async () => {
		mockPostProcessAction.mockResolvedValue({ kind: "success" });
		const { target } = await mountSubject(createSplitApprovalDetail());
		await flushUi();
		const caret = target.querySelector<HTMLButtonElement>(
			'[aria-label="Options for Approve patch"]',
		);
		if (!caret) throw new Error("Expected the options toggle");
		const panel = document.getElementById(caret.getAttribute("aria-controls") ?? "");
		const modelSelect = () => panel?.querySelector<HTMLSelectElement>("select");
		const selectOverride = () => {
			const model = modelSelect();
			if (!model) throw new Error("Expected the model selector");
			model.value = "gpt-5-mini";
			model.dispatchEvent(new Event("change", { bubbles: true }));
		};
		expect(caret.getAttribute("aria-expanded")).toBe("false");
		caret.click();
		await flushUi();
		expect(caret.getAttribute("aria-expanded")).toBe("true");
		expect(modelSelect()?.textContent).toContain("claude-sonnet-4");
		selectOverride();
		caret.click();
		await flushUi();
		expect(panel?.hidden).toBe(true);
		caret.click();
		await flushUi();
		expect(modelSelect()?.value).toBe("");
		selectOverride();
		const cancel = Array.from(panel?.querySelectorAll("button") ?? []).find(
			(button) => button.textContent?.trim() === "Cancel",
		);
		cancel?.click();
		await flushUi();
		expect(caret.getAttribute("aria-expanded")).toBe("false");
		expect(document.activeElement).toBe(caret);
		expect(mockPostProcessAction).not.toHaveBeenCalled();
		caret.click();
		await flushUi();
		expect(modelSelect()?.value).toBe("");
		selectOverride();
		target.querySelector<HTMLButtonElement>('[data-action-id="approve_patch"]')?.click();
		await flushUi();
		expect(mockPostProcessAction.mock.calls).toEqual([
			["agt_1", "approve_patch", {}, { schedule: { mode: "now" } }],
		]);
	});

	it("waits for model preview, then preserves the advanced override after rejection", async () => {
		const preview = Promise.withResolvers<ProcessActionModelPreview>();
		mockFetchProcessActionModelPreview.mockReset().mockReturnValue(preview.promise);
		mockPostProcessAction.mockRejectedValueOnce(new Error("The model is temporarily unavailable"));
		mockPostProcessAction.mockResolvedValueOnce({ kind: "success" });
		const detail = createActionRequiredDetail();
		const action = detail.actions[0];
		if (!action) throw new Error("Expected an action");
		action.id = "retry_repair";
		action.label = "Retry repair";
		action.supportsScheduling = false;
		const { target } = await mountSubject(detail, { preserveActionModelPreviewMock: true });
		await flushUi();
		target.querySelector<HTMLButtonElement>('[aria-label="Options for Retry repair"]')?.click();
		await flushUi();
		const form = target.querySelector<HTMLFormElement>('form[data-action-form-id="retry_repair"]');
		const model = form?.querySelector("select");
		const submit = form?.querySelector<HTMLButtonElement>('button[type="submit"]');
		if (!model || !submit || !form) throw new Error("Expected action options");
		expect(submit.textContent?.trim()).toBe("Run with settings");
		model.value = "gpt-5-mini";
		model.dispatchEvent(new Event("change", { bubbles: true }));
		await flushUi();
		expect(submit.disabled).toBe(true);
		form.dispatchEvent(new Event("submit", { cancelable: true }));
		await flushUi();
		expect(mockPostProcessAction).not.toHaveBeenCalled();
		preview.resolve(createActionModelPreview());
		await flushUi();
		submit.click();
		await flushUi();
		expect(target.querySelector('[role="alert"]')?.textContent).toContain(
			"temporarily unavailable",
		);
		expect(model.value).toBe("gpt-5-mini");
		expect(submit.disabled).toBe(false);
		submit.click();
		await flushUi();
		expect(mockPostProcessAction).toHaveBeenCalledTimes(2);
		for (const call of mockPostProcessAction.mock.calls) {
			expect(call).toEqual(["agt_1", "retry_repair", {}, { nextTurnModelProfileId: "gpt-5-mini" }]);
		}
		expect(target.querySelector('[data-section="action-confirmation"]')?.textContent).toContain(
			"Action submitted with settings.",
		);
	});

	it("keeps required revision notes and submits the revision instead of approving", async () => {
		mockPostProcessAction.mockResolvedValue({ kind: "success" });
		const { target } = await mountSubject(createSplitApprovalDetail());
		await flushUi();
		target.querySelector<HTMLButtonElement>('[data-action-id="request_revision"]')?.click();
		await flushUi();
		const form = target.querySelector('form[data-action-form-id="request_revision"]');
		const notes = form?.querySelector("textarea");
		const submit = form?.querySelector<HTMLButtonElement>('button[type="submit"]');
		if (!notes || !submit) throw new Error("Expected revision controls");
		submit.click();
		await flushUi();
		expect(form?.textContent).toContain("Revision notes is required.");
		expect(mockPostProcessAction).not.toHaveBeenCalled();
		notes.value = "Add a rollback plan.";
		notes.dispatchEvent(new Event("input", { bubbles: true }));
		submit.click();
		await flushUi();
		expect(mockPostProcessAction.mock.calls).toEqual([
			["agt_1", "request_revision", { message: "Add a rollback plan." }, {}],
		]);
	});

	it("shows the resolved next-turn model in the live action form", async () => {
		const { target } = await mountSubject(createActionRequiredDetail());
		await flushUi();

		const openButton = target.querySelector<HTMLButtonElement>(
			'[aria-label="Options for Approve patch"]',
		);
		expect(openButton).toBeTruthy();

		openButton?.click();
		await flushUi();

		expect(mockFetchProcessActionModelPreview).toHaveBeenCalledWith("agt_1", "approve_patch", {});

		const select = target.querySelector<HTMLSelectElement>(
			'select[id$="__next-turn-model-profile"]',
		);
		const helper = target.querySelector<HTMLElement>('[data-section="action-model-helper"]');
		expect(select?.options[0]?.textContent).toContain("claude-sonnet-4");
		expect(helper?.textContent).toContain("claude-sonnet-4");
	});

	it("shares only the declared primary prompt and retains action-specific drafts", async () => {
		const { target } = await mountSubject(createActionRequiredDetailWithPromptForms());
		await flushUi();

		target.querySelector<HTMLButtonElement>('[data-action-id="approve_patch"]')?.click();
		await flushUi();
		const approvalPrompt = target.querySelector<HTMLTextAreaElement>(
			"#process-action-approve_patch-approvalPrompt",
		);
		const approvalNote = target.querySelector<HTMLInputElement>(
			"#process-action-approve_patch-approvalNote",
		);
		if (!approvalPrompt || !approvalNote) throw new Error("expected approval fields");
		approvalPrompt.value = "Use this shared prompt";
		approvalPrompt.dispatchEvent(new Event("input", { bubbles: true }));
		approvalNote.value = "Keep this approval-only note";
		approvalNote.dispatchEvent(new Event("input", { bubbles: true }));

		target.querySelector<HTMLButtonElement>('[data-action-id="request_revision"]')?.click();
		await flushUi();
		expect(
			target.querySelector<HTMLTextAreaElement>("#process-action-request_revision-revisionPrompt")
				?.value,
		).toBe("Use this shared prompt");
		expect(
			target.querySelector<HTMLInputElement>("#process-action-request_revision-revisionNote")
				?.value,
		).toBe("");

		const revisionNote = target.querySelector<HTMLInputElement>(
			"#process-action-request_revision-revisionNote",
		);
		if (!revisionNote) throw new Error("expected revision note");
		revisionNote.value = "Keep this revision-only note";
		revisionNote.dispatchEvent(new Event("input", { bubbles: true }));
		target.querySelector<HTMLButtonElement>('[data-action-id="approve_patch"]')?.click();
		await flushUi();

		expect(
			target.querySelector<HTMLInputElement>("#process-action-approve_patch-approvalNote")?.value,
		).toBe("Keep this approval-only note");
	});

	it("defers action-model preview refresh while a text field is being edited", async () => {
		const { target } = await mountSubject(createActionRequiredDetailWithPromptForms());
		await flushUi();
		target.querySelector<HTMLButtonElement>('[data-action-id="approve_patch"]')?.click();
		await flushUi();
		expect(mockFetchProcessActionModelPreview).toHaveBeenCalledTimes(1);

		const prompt = target.querySelector<HTMLTextAreaElement>(
			"#process-action-approve_patch-approvalPrompt",
		);
		if (!prompt) throw new Error("expected approval prompt");
		for (const value of ["U", "Us", "Use the latest prompt"]) {
			prompt.value = value;
			prompt.dispatchEvent(new Event("input", { bubbles: true }));
			await flushUi();
		}
		expect(mockFetchProcessActionModelPreview).toHaveBeenCalledTimes(1);

		prompt.dispatchEvent(new Event("blur"));
		await flushUi();
		expect(mockFetchProcessActionModelPreview).toHaveBeenLastCalledWith("agt_1", "approve_patch", {
			approvalPrompt: "Use the latest prompt",
			approvalNote: "",
		});
	});

	it("hides a stale action-model preview while a different preview request is in flight", async () => {
		let resolveSecondPreview: ((value: ProcessActionModelPreview) => void) | null = null;
		mockFetchProcessActionModelPreview.mockReset();
		mockFetchProcessActionModelPreview.mockImplementation((_instanceId, actionId) => {
			if (actionId === "approve_patch") {
				return Promise.resolve(createActionModelPreview());
			}
			return new Promise<ProcessActionModelPreview>((resolve) => {
				resolveSecondPreview = resolve;
			});
		});

		const { target } = await mountSubject(createActionRequiredDetailWithMultipleActions(), {
			preserveActionModelPreviewMock: true,
		});
		await flushUi();

		target.querySelector<HTMLButtonElement>('[aria-label="Options for Approve patch"]')?.click();
		await flushUi();
		expect(target.querySelector('[data-section="action-model-loading"]')).toBeNull();
		expect(
			target.querySelector<HTMLSelectElement>('select[id$="__next-turn-model-profile"]')?.options[0]
				?.textContent,
		).toContain("claude-sonnet-4");

		target.querySelector<HTMLButtonElement>('[aria-label="Options for Request revision"]')?.click();
		await flushUi();

		expect(mockFetchProcessActionModelPreview).toHaveBeenCalledWith(
			"agt_1",
			"request_revision",
			{},
		);
		expect(target.querySelector('[data-section="action-model-helper"]')).toBeNull();
		expect(target.querySelector('[data-section="action-model-loading"]')).toBeTruthy();

		resolveSecondPreview?.(
			createActionModelPreview({
				turnId: "review_from_fallback",
				description: "Review from fallback",
				resolvedModel: {
					status: "resolved",
					modelProfileId: "gpt-5-mini",
					source: "catalog_default",
					error: null,
				},
			}),
		);
		await flushUi();

		expect(target.querySelector('[data-section="action-model-loading"]')).toBeNull();
		expect(
			target.querySelector<HTMLSelectElement>('select[id$="__next-turn-model-profile"]')?.options[0]
				?.textContent,
		).toContain("gpt-5-mini");
	});

	it("shows the model-switch cost warning when editing a scheduled action", async () => {
		const { target } = await mountSubject(createScheduledActionRailDetail());
		await flushUi();

		const editButton = Array.from(target.querySelectorAll<HTMLButtonElement>("button")).find(
			(button) => button.textContent?.trim() === "Edit",
		);
		expect(editButton).toBeTruthy();

		editButton?.click();
		await flushUi();

		const warning = target.querySelector<HTMLElement>(
			'[data-section="action-model-switch-warning"]',
		);
		expect(warning).toBeTruthy();
		expect(warning?.textContent).toContain("costs may increase");
	});

	it("renders external-trigger detail in the turn rail", async () => {
		const { target } = await mountSubject(createExternalTriggerRailDetail());
		await flushUi();

		const triggerButton = target.querySelector<HTMLButtonElement>(
			'[data-section="action-required-indicator"][data-rail-tone="external_trigger"]',
		);
		const detail = triggerButton?.querySelector<HTMLElement>(".rail-detail");
		expect(triggerButton).toBeTruthy();
		expect(detail).toBeTruthy();
		expect(detail?.textContent).toContain("Watch the configured review file");
	});

	it("keeps committed reasoning and usage on the llm turn instead of the preceding operator decision", async () => {
		const { target } = await mountSubject(createOperatorDecisionTraceIsolationDetail());
		await flushUi();

		const operatorDecision = target.querySelector<HTMLElement>(
			'[data-section="chronicle-turn"][data-turn-record-id="trn_decision"]',
		);
		const latestLlmTurn = target.querySelector<HTMLElement>(
			'[data-section="chronicle-turn"][data-turn-record-id="trn_impl"]',
		);
		expect(operatorDecision).toBeTruthy();
		expect(latestLlmTurn).toBeTruthy();
		if (!operatorDecision || !latestLlmTurn) {
			throw new Error("Expected operator decision and latest LLM turn sections");
		}

		const decision = operatorDecision.querySelector('[data-section="operator-decision"]');
		expect(decision?.textContent).toContain("Tighten the implementation.");
		expect(decision?.querySelector(".decision-action")).toBeNull();
		expect(operatorDecision.querySelector('[data-action="open-reasoning-details"]')).toBeNull();
		expect(operatorDecision.querySelector(".entry-metadata")).toBeNull();
		expect(latestLlmTurn.querySelector('[data-action="open-reasoning-details"]')).toBeTruthy();
		expect(latestLlmTurn.querySelector(".entry-metadata")?.textContent).toContain("$0.00");
	});

	it("does not render a duplicate operator-input card for app actions already represented by an operator decision", async () => {
		const { target } = await mountSubject(createOperatorDecisionTraceIsolationDetail());
		await flushUi();

		expect(
			target.querySelector('[data-section="chronicle-turn"][data-turn-record-id="trn_decision"]'),
		).toBeTruthy();
		expect(
			target.querySelectorAll('[data-section="operator-input"][data-input-source="action_prompt"]'),
		).toHaveLength(0);
	});

	it("uses the current scroll anchor for reasoning shortcuts instead of a prior rail click", async () => {
		const { target, viewport } = await mountSubject(createInspectionDetail());
		installViewportMetrics(viewport, { clientHeight: 900, scrollHeight: 2_200 });
		await flushUi();
		installAnchorLayoutMetrics(target, {
			"chronicle-prompt": { top: 0, height: 180 },
			"chronicle-turn-trn_1": { top: 500, height: 320 },
			"chronicle-turn-trn_2": { top: 1_500, height: 320 },
		});

		const firstTurnButton = target.querySelector<HTMLButtonElement>(
			'[data-turn-record-id="trn_1"]',
		);
		const lastTurnButton = target.querySelector<HTMLButtonElement>('[data-turn-record-id="trn_2"]');
		expect(firstTurnButton).toBeTruthy();
		expect(lastTurnButton).toBeTruthy();

		lastTurnButton?.click();
		await flushUi();
		expect(lastTurnButton?.dataset.active).toBe("true");

		viewport.scrollTop = 100;
		viewport.dispatchEvent(new Event("scroll"));
		await flushUi();

		expect(firstTurnButton?.dataset.active).toBe("true");
		expect(lastTurnButton?.dataset.active).toBe("false");

		window.dispatchEvent(new KeyboardEvent("keydown", { key: "r" }));
		await flushUi();
		const reasoningDialog = target.querySelector<HTMLElement>('[data-section="process-inspector"]');
		expect(reasoningDialog).toBeTruthy();
	});

	it("jumps immediately to the clicked rail anchor near the top of the chronicle", async () => {
		const { target, viewport } = await mountSubject(createInspectionDetail());
		const metrics = installViewportMetrics(viewport, { clientHeight: 900, scrollHeight: 2_200 });
		await flushUi();
		installAnchorLayoutMetrics(target, {
			"chronicle-prompt": { top: 0, height: 180 },
			"chronicle-turn-trn_1": { top: 500, height: 320 },
			"chronicle-turn-trn_2": { top: 1_500, height: 320 },
		});

		const lastTurnButton = target.querySelector<HTMLButtonElement>('[data-turn-record-id="trn_2"]');
		expect(lastTurnButton).toBeTruthy();

		lastTurnButton?.click();
		await flushUi();

		expect(metrics.getScrollTop()).toBe(1_300);
		expect(lastTurnButton?.dataset.active).toBe("true");
	});

	it("focuses the turn result when clicking a turn rail item", async () => {
		const { target, viewport } = await mountSubject(createInspectionDetail());
		const metrics = installViewportMetrics(viewport, { clientHeight: 900, scrollHeight: 3_600 });
		await flushUi();
		installAnchorLayoutMetrics(target, {
			"chronicle-prompt": { top: 0, height: 180 },
			"chronicle-turn-trn_1": { top: 500, height: 320 },
			"chronicle-turn-trn_2": { top: 1_500, height: 1_800 },
		});

		const lastTurnButton = target.querySelector<HTMLButtonElement>('[data-turn-record-id="trn_2"]');
		const lastTurnSection = target.querySelector<HTMLElement>(
			'[data-section="chronicle-turn"][data-turn-record-id="trn_2"]',
		);
		const lastTurnResult = target.querySelector<HTMLElement>(
			'[data-section="chronicle-turn"][data-turn-record-id="trn_2"] [data-section="turn-result"]',
		);
		expect(lastTurnButton).toBeTruthy();
		expect(lastTurnSection).toBeTruthy();
		expect(lastTurnResult).toBeTruthy();
		if (!lastTurnSection || !lastTurnResult) {
			throw new Error("Expected last turn section and result section");
		}
		installElementLayoutMetrics(lastTurnResult, {
			top: 760,
			height: 220,
			offsetParent: lastTurnSection,
		});

		lastTurnButton?.click();
		await flushUi();

		expect(metrics.getScrollTop()).toBe(2_232);
		expect(lastTurnButton?.dataset.active).toBe("true");
	});

	it("launches ticket creation from a compact issue description dialog", async () => {
		mockLaunchTicketCreation.mockResolvedValue({
			childInstanceId: "agt_ticket",
			relation: { id: "rel_1" },
		});
		const { target } = await mountSubject(createInspectionDetail());
		await flushUi();

		const createIssueButton = target.querySelector<HTMLButtonElement>(
			'[data-section="chronicle-turn"][data-turn-record-id="trn_2"] .create-issue-button',
		);
		expect(createIssueButton?.textContent).toContain("Create issue");
		createIssueButton?.click();
		await flushUi();

		const dialog = target.querySelector<HTMLElement>('[data-section="ticket-composer"]');
		const description = dialog?.querySelector<HTMLTextAreaElement>("textarea");
		const submit = [...(dialog?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find(
			(button) => button.textContent?.trim() === "Draft issue",
		);
		expect(dialog?.querySelector("pre")).toBeNull();
		expect(description?.getAttribute("placeholder")).toContain("Describe the problem");
		expect(submit?.disabled).toBe(true);

		if (!description) throw new Error("Expected issue description field");
		description.value = "Fix the issue creation flow on narrow mobile screens.";
		description.dispatchEvent(new Event("input", { bubbles: true }));
		await flushUi();
		expect(submit?.disabled).toBe(false);
		submit?.click();
		await flushUi();

		expect(mockLaunchTicketCreation).toHaveBeenCalledWith(
			"agt_1",
			{
				artifact: { kind: "turn_result", turnRecordId: "trn_2" },
				focus: { kind: "whole_result" },
				additionalInstructions: "Fix the issue creation flow on narrow mobile screens.",
				toolName: "tracker_create_issue",
			},
			expect.any(String),
		);
	});

	it("keeps historical turn results compressed until the user explicitly expands them", async () => {
		const { target, viewport } = await mountSubject(createInspectionDetail());
		installViewportMetrics(viewport, { clientHeight: 900, scrollHeight: 2_200 });
		await flushUi();
		installAnchorLayoutMetrics(target, {
			"chronicle-prompt": { top: 0, height: 180 },
			"chronicle-turn-trn_1": { top: 500, height: 320 },
			"chronicle-turn-trn_2": { top: 1_500, height: 320 },
		});

		const firstTurnButton = target.querySelector<HTMLButtonElement>(
			'[data-section="turn-rail-list"] [data-turn-record-id="trn_1"]',
		);
		const firstTurnSection = target.querySelector<HTMLElement>(
			'[data-section="chronicle-turn"][data-turn-record-id="trn_1"]',
		);
		const firstTurnResult = target.querySelector<HTMLElement>(
			'[data-section="chronicle-turn"][data-turn-record-id="trn_1"] [data-section="turn-result"]',
		);
		expect(firstTurnButton).toBeTruthy();
		expect(firstTurnSection).toBeTruthy();
		expect(firstTurnResult).toBeTruthy();

		firstTurnButton?.click();
		await flushUi();

		expect(firstTurnButton?.dataset.active).toBe("true");
		expect(firstTurnSection?.dataset.focused).toBe("true");
		expect(firstTurnResult?.dataset.compressed).toBe("true");

		viewport.scrollTop = 100;
		viewport.dispatchEvent(new Event("scroll"));
		await flushUi();

		expect(firstTurnButton?.dataset.active).toBe("true");
		expect(firstTurnSection?.dataset.focused).toBe("true");
		expect(firstTurnResult?.dataset.compressed).toBe("true");

		const expandButton = firstTurnResult?.querySelector<HTMLButtonElement>(
			".chronicle-expand-button",
		);
		expect(expandButton).toBeTruthy();
		expandButton?.click();
		await flushUi();

		expect(firstTurnResult?.dataset.compressed).toBeUndefined();
		expect(firstTurnResult?.querySelector(".result-summary")).toBeNull();
		expect(firstTurnResult?.textContent).toContain("Inspect the repo");
	});

	it("keeps leaf outcomes out of the rail and highlights the parent turn when a result scrolls into view", async () => {
		const { target, viewport } = await mountSubject(createActionRequiredDetailWithLeafOutcome());
		installViewportMetrics(viewport, { clientHeight: 900, scrollHeight: 3_000 });
		await flushUi();
		installAnchorLayoutMetrics(target, {
			"chronicle-prompt": { top: 0, height: 180 },
			"chronicle-turn-trn_1": { top: 420, height: 320 },
			"chronicle-turn-trn_2": { top: 1_120, height: 320 },
			"chronicle-leaf-outcome-los_patch": { top: 1_820, height: 300 },
			"chronicle-action-section": { top: 2_520, height: 220 },
		});
		FakeResizeObserver.triggerAll();
		await flushUi();

		const parentTurnButton = target.querySelector<HTMLButtonElement>(
			'[data-turn-record-id="trn_2"][data-rail-kind="turn"]',
		);
		const leafButton = target.querySelector<HTMLButtonElement>(
			'[data-section="leaf-outcome-indicator"]',
		);
		const leafSection = target.querySelector<HTMLElement>(
			'[data-section="leaf-outcome"][data-snapshot-id="los_patch"]',
		);
		// The result still renders in the chronicle, but it is no longer a rail waypoint.
		expect(parentTurnButton).toBeTruthy();
		expect(leafSection).toBeTruthy();
		expect(leafButton).toBeNull();
		expect(target.querySelector('[data-rail-tone="leaf_outcome"]')).toBeNull();

		// Scrolling the result into the focus line highlights its parent turn in the rail.
		viewport.scrollTop = 1_200;
		viewport.dispatchEvent(new Event("scroll"));
		await flushUi();

		const parentTurnSection = target.querySelector<HTMLElement>(
			'[data-section="chronicle-turn"][data-turn-record-id="trn_2"]',
		);
		expect(parentTurnButton?.dataset.active).toBe("true");
		expect(parentTurnSection?.dataset.focused).toBe("true");
	});

	it("keeps the clicked last turn active when the viewport clamps at the bottom", async () => {
		const { target, viewport } = await mountSubject(createInspectionDetail());
		const metrics = installViewportMetrics(viewport, { clientHeight: 900, scrollHeight: 1_500 });
		await flushUi();
		installAnchorLayoutMetrics(target, {
			"chronicle-prompt": { top: 0, height: 180 },
			"chronicle-turn-trn_1": { top: 500, height: 320 },
			"chronicle-turn-trn_2": { top: 1_300, height: 160 },
		});

		const firstTurnButton = target.querySelector<HTMLButtonElement>(
			'[data-turn-record-id="trn_1"]',
		);
		const lastTurnButton = target.querySelector<HTMLButtonElement>('[data-turn-record-id="trn_2"]');
		const lastTurnSection = target.querySelector<HTMLElement>(
			'[data-section="chronicle-turn"][data-turn-record-id="trn_2"]',
		);
		expect(firstTurnButton).toBeTruthy();
		expect(lastTurnButton).toBeTruthy();
		expect(lastTurnSection).toBeTruthy();

		lastTurnButton?.click();
		await flushUi();

		expect(metrics.getScrollTop()).toBe(600);
		expect(firstTurnButton?.dataset.active).toBe("false");
		expect(lastTurnButton?.dataset.active).toBe("true");
		expect(lastTurnSection?.dataset.focused).toBe("true");
	});

	it("coalesces chronicle mutation and resize layout work into one animation frame", async () => {
		const { target, viewport } = await mountSubject(createInspectionDetail());
		installViewportMetrics(viewport, { clientHeight: 900, scrollHeight: 2_200 });
		await flushUi();
		const layouts = {
			"chronicle-prompt": { top: 0, height: 180 },
			"chronicle-turn-trn_1": { top: 500, height: 320 },
			"chronicle-turn-trn_2": { top: 1_500, height: 320 },
			"chronicle-terminal-completed": { top: 2_050, height: 160 },
		};
		installAnchorLayoutMetrics(target, layouts);

		const firstTurnButton = target.querySelector<HTMLButtonElement>(
			'[data-turn-record-id="trn_1"]',
		);
		const secondTurnButton = target.querySelector<HTMLButtonElement>(
			'[data-turn-record-id="trn_2"]',
		);
		expect(firstTurnButton).toBeTruthy();
		expect(secondTurnButton).toBeTruthy();

		viewport.scrollTop = 500;
		viewport.dispatchEvent(new Event("scroll"));
		await flushUi();
		expect(firstTurnButton?.dataset.active).toBe("true");
		expect(secondTurnButton?.dataset.active).toBe("false");

		layouts["chronicle-turn-trn_2"].top = 1_000;
		const querySelectorAllSpy = vi.spyOn(viewport, "querySelectorAll");
		querySelectorAllSpy.mockClear();

		FakeMutationObserver.triggerAll();
		FakeMutationObserver.triggerAll();
		FakeResizeObserver.triggerAll();
		FakeResizeObserver.triggerAll();

		expect(FakeMutationObserver.observedOptions().some((options) => options.subtree)).toBe(false);
		expect(querySelectorAllSpy).not.toHaveBeenCalled();

		await flushUi();
		expect(querySelectorAllSpy).toHaveBeenCalledTimes(1);
		expect(firstTurnButton?.dataset.active).toBe("false");
		expect(secondTurnButton?.dataset.active).toBe("true");
	});

	it("updates the active rail state when the chronicle container resizes without another scroll event", async () => {
		const { target, viewport } = await mountSubject(createInspectionDetail());
		installViewportMetrics(viewport, { clientHeight: 900, scrollHeight: 2_200 });
		await flushUi();
		const layouts = {
			"chronicle-prompt": { top: 0, height: 180 },
			"chronicle-turn-trn_1": { top: 500, height: 320 },
			"chronicle-turn-trn_2": { top: 1_500, height: 320 },
			"chronicle-terminal-completed": { top: 2_050, height: 160 },
		};
		installAnchorLayoutMetrics(target, layouts);

		const firstTurnButton = target.querySelector<HTMLButtonElement>(
			'[data-turn-record-id="trn_1"]',
		);
		const secondTurnButton = target.querySelector<HTMLButtonElement>(
			'[data-turn-record-id="trn_2"]',
		);
		const chronicleContainer = viewport.parentElement;
		expect(firstTurnButton).toBeTruthy();
		expect(secondTurnButton).toBeTruthy();
		expect(chronicleContainer).toBeInstanceOf(HTMLElement);
		if (!(chronicleContainer instanceof HTMLElement)) {
			throw new Error("Expected chronicle container to be present");
		}

		viewport.scrollTop = 500;
		viewport.dispatchEvent(new Event("scroll"));
		await flushUi();
		expect(firstTurnButton?.dataset.active).toBe("true");
		expect(secondTurnButton?.dataset.active).toBe("false");

		layouts["chronicle-turn-trn_2"].top = 1_000;
		FakeResizeObserver.triggerFor(chronicleContainer);
		await flushUi();
		await flushUi();
		expect(firstTurnButton?.dataset.active).toBe("false");
		expect(secondTurnButton?.dataset.active).toBe("true");
	});

	it("moves the active rail state to the action section when a followed live tail commits", async () => {
		const { target, viewport } = await mountSubject(createLiveReasoningTransitionDetail());
		installViewportMetrics(viewport, { clientHeight: 900, scrollHeight: 2_200 });
		await flushUi();

		const liveTurnButton = target.querySelector<HTMLButtonElement>(
			'[data-turn-record-id="trn_live"]',
		);
		expect(liveTurnButton).toBeTruthy();
		expect(liveTurnButton?.dataset.active).toBe("true");

		detailState.set({
			data: compactTestDetail(createCommittedActionRequiredTransitionDetail()),
			loading: false,
			error: null,
			loadedAtMs: Date.now(),
		});
		await flushUi();

		const committedTurnButton = target.querySelector<HTMLButtonElement>(
			'[data-turn-record-id="trn_live"]',
		);
		const actionButton = target.querySelector<HTMLButtonElement>(
			'[data-section="action-required-indicator"]',
		);
		const committedTurnSection = target.querySelector<HTMLElement>(
			'[data-section="chronicle-turn"][data-turn-record-id="trn_live"]',
		);
		const actionSection = target.querySelector<HTMLElement>(
			'[data-section="leaf-outcome-actions"]',
		);
		expect(committedTurnButton).toBeTruthy();
		expect(actionButton).toBeTruthy();
		expect(committedTurnSection).toBeTruthy();
		expect(actionSection).toBeTruthy();
		expect(committedTurnButton?.dataset.active).toBe("false");
		expect(actionButton?.dataset.active).toBe("true");
		expect(committedTurnSection?.dataset.focused).toBe("false");
		expect(actionSection?.dataset.focused).toBe("true");
	});

	it("highlights the action rail item at the bottom even when the action section is short", async () => {
		const { target, viewport } = await mountSubject(createActionRequiredDetail());
		installViewportMetrics(viewport, { clientHeight: 900, scrollHeight: 2_400 });
		await flushUi();
		installAnchorLayoutMetrics(target, {
			"chronicle-prompt": { top: 0, height: 180 },
			"chronicle-turn-trn_1": { top: 500, height: 320 },
			"chronicle-turn-trn_2": { top: 1_500, height: 320 },
			"chronicle-action-section": { top: 2_300, height: 100 },
		});

		const lastTurnButton = target.querySelector<HTMLButtonElement>('[data-turn-record-id="trn_2"]');
		const actionButton = target.querySelector<HTMLButtonElement>(
			'[data-section="action-required-indicator"]',
		);
		expect(lastTurnButton).toBeTruthy();
		expect(actionButton).toBeTruthy();

		lastTurnButton?.click();
		await flushUi();
		expect(lastTurnButton?.dataset.active).toBe("true");
		expect(actionButton?.dataset.active).toBe("false");

		viewport.scrollTop = 1_500;
		viewport.dispatchEvent(new Event("scroll"));
		await flushUi();

		expect(lastTurnButton?.dataset.active).toBe("false");
		expect(actionButton?.dataset.active).toBe("true");
	});

	it("shows completed processes as a final Turn Rail stop", async () => {
		vi.setSystemTime(new Date("2026-01-01T00:11:00Z"));
		const { target, viewport } = await mountSubject(createProcessDetail());
		installViewportMetrics(viewport, { clientHeight: 900, scrollHeight: 1_800 });
		await flushUi();
		installAnchorLayoutMetrics(target, {
			"chronicle-prompt": { top: 0, height: 180 },
			"chronicle-turn-trn_1": { top: 500, height: 320 },
			"chronicle-terminal-completed": { top: 1_500, height: 160 },
		});
		FakeResizeObserver.triggerAll();
		await flushUi();

		const turnButton = target.querySelector<HTMLButtonElement>('[data-turn-record-id="trn_1"]');
		const terminalButton = target.querySelector<HTMLButtonElement>(
			'[data-section="terminal-state-indicator"][data-terminal-status="completed"]',
		);
		const terminalCard = target.querySelector<HTMLElement>(
			'[data-section="chronicle-terminal-state"][data-terminal-status="completed"]',
		);
		const headerStatus = target.querySelector<HTMLElement>(
			'[data-section="process-header-status"][data-process-status="completed"]',
		);
		expect(headerStatus?.textContent).toContain("Completed");
		expect(terminalButton).toBeTruthy();
		expect(terminalButton?.textContent).toContain("Completed");
		expect(terminalCard).toBeTruthy();
		expect(terminalCard?.id).toBe("chronicle-terminal-completed");
		expect(terminalCard?.textContent).toContain("All planned work for this process is finished.");
		expect(terminalCard?.textContent).toContain("Completed · 1m ago");
		expect(turnButton?.dataset.active).toBe("false");
		expect(terminalButton?.dataset.active).toBe("true");
	});

	it("highlights the aborted terminal node at the bottom and still lets arrow navigation reach it", async () => {
		vi.setSystemTime(new Date("2026-01-01T00:11:00Z"));
		const { target, viewport } = await mountSubject(createAbortedDetail());
		const metrics = installViewportMetrics(viewport, { clientHeight: 900, scrollHeight: 2_400 });
		await flushUi();
		installAnchorLayoutMetrics(target, {
			"chronicle-prompt": { top: 0, height: 180 },
			"chronicle-turn-trn_1": { top: 500, height: 320 },
			"chronicle-turn-trn_2": { top: 1_500, height: 320 },
			"chronicle-terminal-aborted": { top: 2_300, height: 140 },
		});
		FakeResizeObserver.triggerAll();
		await flushUi();

		const lastTurnButton = target.querySelector<HTMLButtonElement>('[data-turn-record-id="trn_2"]');
		const terminalButton = target.querySelector<HTMLButtonElement>(
			'[data-section="terminal-state-indicator"][data-terminal-status="aborted"]',
		);
		const terminalCard = target.querySelector<HTMLElement>(
			'[data-section="chronicle-terminal-state"][data-terminal-status="aborted"]',
		);
		const headerStatus = target.querySelector<HTMLElement>(
			'[data-section="process-header-status"][data-process-status="aborted"]',
		);
		expect(headerStatus?.textContent).toContain("Aborted");
		expect(terminalButton).toBeTruthy();
		expect(terminalButton?.textContent).toContain("Aborted");
		expect(terminalCard).toBeTruthy();
		expect(terminalCard?.textContent).toContain("Aborted · 1m ago");
		expect(target.querySelector('[data-section="action-required-indicator"]')).toBeNull();
		expect(target.querySelector('[data-section="leaf-outcome-actions"]')).toBeNull();
		expect(metrics.getScrollTop()).toBe(1_500);
		expect(lastTurnButton?.dataset.active).toBe("false");
		expect(terminalButton?.dataset.active).toBe("true");

		viewport.scrollTop = 1_400;
		viewport.dispatchEvent(new Event("scroll"));
		await flushUi();
		expect(lastTurnButton?.dataset.active).toBe("true");
		expect(terminalButton?.dataset.active).toBe("false");

		viewport.scrollTop = 1_500;
		viewport.dispatchEvent(new Event("scroll"));
		await flushUi();
		expect(lastTurnButton?.dataset.active).toBe("false");
		expect(terminalButton?.dataset.active).toBe("true");

		terminalButton?.dispatchEvent(
			new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true }),
		);
		await flushUi();
		expect(lastTurnButton?.dataset.active).toBe("true");
		expect(terminalButton?.dataset.active).toBe("false");

		lastTurnButton?.dispatchEvent(
			new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }),
		);
		await flushUi();
		expect(terminalButton?.dataset.active).toBe("true");
		expect(lastTurnButton?.dataset.active).toBe("false");
	});

	it("replaces a synthetic in-progress turn when a live turn starts", async () => {
		const detail = compactTestDetail(createProcessDetail());
		const priorTurn = detail.timeline.turns[0];
		if (!priorTurn) {
			throw new Error("Expected timeline turn fixture");
		}
		detail.process.lifecycleStatus = "active";
		detail.process.selectedTurnId = "implement_fix";
		detail.process.currentExecution = null;
		detail.timeline.turns = [
			{
				...priorTurn,
				id: "current:implement_fix",
				turnId: "implement_fix",
				displayTurn: "implement_fix",
				outcome: "in_progress",
				summary: "Current step: Implement fix",
				output: "",
				turnResultMarkdown: "",
				createdAt: "2026-01-01T00:03:00Z",
				presentation: "llm_turn",
				status: "in_progress",
				startedAt: "2026-01-01T00:03:00Z",
				endedAt: null,
			},
		];
		detail.primaryPath.turnState.activeTurn = null;
		detail.primaryPath.turnState.currentTurnRecordId = null;
		detail.primaryPath.turnState.isStreaming = false;

		const { target } = await mountSubject(detail);
		await flushUi();
		expect(target.querySelector('[data-turn-record-id="current:implement_fix"]')).toBeTruthy();

		handleWsEvent(
			createDurableWsFrame({
				type: "primary_path.turn_started",
				instanceId: "agt_1",
				sentAt: "2026-01-01T00:03:01Z",
				payload: {
					turnRecord: {
						id: "trn_live_2",
						turnId: "implement_fix",
						turnType: "llm",
						pathType: "primary",
						startedAt: "2026-01-01T00:03:01Z",
					},
				},
			}),
		);
		await flushUi();

		const inProgressTurns = [
			...target.querySelectorAll<HTMLElement>('[data-turn-status="in_progress"]'),
		];
		expect(inProgressTurns).toHaveLength(1);
		expect(inProgressTurns[0]?.dataset.turnRecordId).toBe("trn_live_2");
		expect(target.querySelector('[data-turn-record-id="current:implement_fix"]')).toBeNull();
	});

	it("waits for an explicit retry after reasoning detail loading fails", async () => {
		const { target } = await mountSubject(createInspectionDetail());
		await flushUi();
		mockFetchInspectionTrace.mockReset();
		mockFetchInspectionTrace.mockRejectedValue(new Error("Temporary reasoning failure"));

		target.querySelector<HTMLButtonElement>('[data-action="open-reasoning-details"]')?.click();
		await flushUi();
		await flushUi();

		expect(mockFetchInspectionTrace).toHaveBeenCalledTimes(1);
		expect(target.querySelector('[data-section="inspection-load-error"]')?.textContent).toContain(
			"Temporary reasoning failure",
		);

		mockFetchInspectionTrace.mockImplementation(
			async (requestInstanceId: string, turnRecordId: string) =>
				buildMockReasoningResponse(requestInstanceId, turnRecordId),
		);
		target
			.querySelector<HTMLButtonElement>('[data-section="inspection-load-error"] button')
			?.click();
		await flushUi();

		expect(mockFetchInspectionTrace).toHaveBeenCalledTimes(2);
		expect(target.querySelector('[data-section="inspection-load-error"]')).toBeNull();
	});

	it("does not apply a reasoning response from an older session signature", async () => {
		const { target } = await mountSubject(createInspectionDetail());
		await flushUi();
		const staleResponse = buildMockReasoningResponse("agt_1", "trn_1");
		staleResponse.reasoning = {
			...staleResponse.reasoning,
			assistant: {
				...staleResponse.reasoning.assistant,
				thinking: "Stale response must not win.",
			},
			traceItems: [{ kind: "thinking", text: "Stale response must not win." }],
		};
		const pendingStaleResponse = Promise.withResolvers<typeof staleResponse>();
		let reasoningCallCount = 0;
		mockFetchInspectionTrace.mockReset();
		mockFetchInspectionTrace.mockImplementation(
			async (requestInstanceId: string, turnRecordId: string) => {
				reasoningCallCount += 1;
				return reasoningCallCount === 1
					? await pendingStaleResponse.promise
					: buildMockReasoningResponse(requestInstanceId, turnRecordId);
			},
		);

		target.querySelector<HTMLButtonElement>('[data-action="open-reasoning-details"]')?.click();
		await flushUi();

		const freshDetail = createInspectionDetail();
		const freshAssistant = freshDetail.piSessionEntries.find(
			(entry) => entry.id === "assistant-plan",
		);
		if (!freshAssistant?.message) {
			throw new Error("Expected assistant fixture");
		}
		freshAssistant.message.content = [
			{ type: "thinking", thinking: "Fresh session reasoning wins." },
			{ type: "text", text: "Fresh answer" },
		];
		detailState.set({
			data: compactTestDetail(freshDetail),
			loading: false,
			error: null,
			loadedAtMs: Date.now(),
		});
		await flushUi();

		expect(mockFetchInspectionTrace).toHaveBeenCalledTimes(2);
		expect(target.textContent).toContain("Fresh session reasoning wins.");

		pendingStaleResponse.resolve(staleResponse);
		await flushUi();

		expect(target.textContent).toContain("Fresh session reasoning wins.");
		expect(target.textContent).not.toContain("Stale response must not win.");
	});

	it("keeps compact tool-only and truncated reasoning previews inspectable", async () => {
		const detail = compactTestDetail(createInspectionDetail());
		detail.timeline.tracePreviewsByTurnRecordId = {
			trn_1: {
				turnRecordId: "trn_1",
				assistantTextPreview: "",
				assistantTextTruncated: false,
				thinkingPreview: "",
				thinkingPreviewTruncated: false,
				toolCallCount: 2,
				traceItemCount: 2,
				hasReasoningDetails: true,
				usage: null,
				piInput: null,
			},
			trn_2: {
				turnRecordId: "trn_2",
				assistantTextPreview: "",
				assistantTextTruncated: false,
				thinkingPreview: "… line 18\nline 19\nline 20",
				thinkingPreviewTruncated: true,
				toolCallCount: 0,
				traceItemCount: 20,
				hasReasoningDetails: true,
				usage: null,
				piInput: null,
			},
		};

		const { target } = await mountSubject(detail);
		await flushUi();

		const detailButtons = target.querySelectorAll<HTMLButtonElement>(
			'[data-action="open-reasoning-details"]',
		);
		expect(detailButtons).toHaveLength(2);
		expect(target.querySelector('[data-section="thinking-preview"]')).toBeNull();
		for (const button of detailButtons) {
			expect(button.closest(".footer-actions")).toBeTruthy();
			expect(button.nextElementSibling?.getAttribute("data-action")).toBe("open-turn-details");
		}
		detailButtons[1]?.click();
		await flushUi();
		expect(mockFetchInspectionTrace).toHaveBeenCalledWith(
			"agt_1",
			"trn_2",
			"trace",
			expect.objectContaining({ itemId: "reasoning" }),
			expect.any(AbortSignal),
		);
	});

	it("expands built-in tool calls with session-tree details and highlights truncated results", async () => {
		const detail = createInspectionDetail();
		const toolResultEntry = detail.piSessionEntries.find((entry) => entry.id === "tool-result-1");
		if (!toolResultEntry?.message) {
			throw new Error("Expected tool result fixture entry");
		}
		toolResultEntry.message.content = [
			{ type: "text", text: "README contents\n\n[output truncated after 50KB]" },
		];
		toolResultEntry.message.details = {
			ok: true,
			truncation: { reason: "response_too_large" },
			fullOutputPath: "/tmp/leitwerk/read-output.txt",
		};

		const { target } = await mountSubject(detail);
		await flushUi();

		const detailButtons = target.querySelectorAll<HTMLButtonElement>(
			'[data-action="open-reasoning-details"]',
		);
		detailButtons[0]?.click();
		await flushUi();

		const toolDetails = target.querySelector<HTMLDetailsElement>(
			'[data-section="reasoning-tool-marker"][data-tool-name="read"]',
		);
		expect(toolDetails).toBeTruthy();
		expect(toolDetails?.tagName).toBe("DETAILS");
		expect(toolDetails?.dataset.toolKind).toBe("internal");
		expect(toolDetails?.dataset.toolTruncated).toBe("true");
		expect(toolDetails?.open).toBe(false);

		toolDetails?.querySelector<HTMLElement>("summary")?.click();
		await flushUi();

		expect(toolDetails?.open).toBe(true);
		const warning = toolDetails?.querySelector<HTMLElement>(
			'[data-section="tool-truncation-warning"]',
		);
		expect(warning?.textContent).toContain("Tool result truncated");
		expect(warning?.textContent).not.toContain("/tmp/leitwerk/read-output.txt");
		const runMeta = toolDetails?.querySelector<HTMLElement>('[data-section="tool-run-meta"]');
		expect(runMeta?.textContent).toContain("Completed");
		expect(runMeta?.textContent).toContain("Started 2026-01-01T00:01:05Z");
		expect(runMeta?.textContent).toContain("Duration 4s");
		const sessionDetails = toolDetails?.querySelector<HTMLElement>(
			'[data-section="tool-session-details"]',
		);
		expect(sessionDetails?.textContent).toContain('"path": "README.md"');
		expect(sessionDetails?.textContent).toContain("README contents");
		expect(toolDetails?.textContent).not.toContain("tool_1");
		expect(toolDetails?.textContent).not.toContain("assistant-plan");
		expect(toolDetails?.textContent).not.toContain("tool-result-1");
		expect(toolDetails?.textContent).not.toContain("response_too_large");
	});
});

describe("inspector return and direct routes", () => {
	it.each([
		"button",
		"breadcrumb",
		"escape",
	])("returns to the saved process position after inspecting another execution via %s", async (exit) => {
		const { target, viewport } = await mountSubject(createContinuableFailedDetail());
		const metrics = installViewportMetrics(viewport, { clientHeight: 900, scrollHeight: 4000 });
		await flushUi();
		editContinuePrompt(target, "Keep this draft while investigating another execution.");
		metrics.setScrollTop(650);
		const trigger = target.querySelector<HTMLButtonElement>('[data-action="open-turn-details"]');
		expect(trigger).toBeTruthy();
		trigger?.focus();
		trigger?.click();
		await flushUi();
		expect(window.location.search).toContain("turnRecordId=trn_1");
		target.querySelector<HTMLButtonElement>('[aria-label="Next execution"]')?.click();
		await flushUi();
		expect(window.location.search).toContain("turnRecordId=trn_2");
		if (exit === "button") {
			target.querySelector<HTMLButtonElement>('[data-action="return-to-process"]')?.click();
		} else if (exit === "breadcrumb") {
			target.querySelector<HTMLButtonElement>(".breadcrumbs button")?.click();
			await flushUi();
			expect(window.location.search).toBe("?inspect=process&section=overview");
			target.querySelector<HTMLButtonElement>(".breadcrumbs button")?.click();
		} else {
			window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
		}
		await flushUi();
		expect(window.location.search).toBe("");
		expect(target.querySelector('[data-section="process-inspector"]')).toBeNull();
		expect(requireContinuePromptField(target).value).toBe(
			"Keep this draft while investigating another execution.",
		);
		expect(metrics.getScrollTop()).toBe(650);
		expect(document.activeElement).toBe(trigger);
		expect(trigger?.tabIndex).toBe(0);
		expect(window.history.state.inspection.reveal).toBeUndefined();
	});
	it("reveals the explicitly selected execution even when inspection started there", async () => {
		const { target } = await mountSubject(createInspectionDetail());
		await flushUi();
		target.querySelector<HTMLButtonElement>('[data-action="open-turn-details"]')?.click();
		await flushUi();
		expect(window.location.search).toContain("turnRecordId=trn_1");
		expect(target.querySelector('.inspector-header [data-action="show-in-chronicle"]')).toBeNull();
		const reveal = target.querySelector<HTMLButtonElement>(
			'.execution-details [data-action="show-in-chronicle"]',
		);
		expect(reveal).toBeTruthy();
		reveal?.click();
		await flushUi();
		expect(window.location.search).toBe("");
		expect(window.history.state.inspection.reveal).toEqual({ turnRecordId: "trn_1" });
	});
	it("keeps recovery drafts, scroll and focus while inspecting a process", async () => {
		const { target, viewport } = await mountSubject(createContinuableFailedDetail());
		const metrics = installViewportMetrics(viewport, { clientHeight: 900, scrollHeight: 4000 });
		await flushUi();
		const field = editContinuePrompt(target, "Keep the saved recovery draft.");
		metrics.setScrollTop(650);
		field.focus();
		field.dispatchEvent(new KeyboardEvent("keydown", { key: "i", bubbles: true }));
		await flushUi();
		expect(target.querySelector('[data-section="process-inspector"]')).toBeNull();
		const inspect = [...target.querySelectorAll<HTMLButtonElement>("button")].find(
			(button) => button.textContent?.trim() === "Inspect process",
		);
		inspect?.focus();
		inspect?.click();
		await flushUi();
		expect(target.querySelector<HTMLElement>(".page-shell")?.hidden).toBe(true);
		expect(target.querySelector<HTMLElement>(".page-shell")?.inert).toBe(true);
		target.querySelector<HTMLButtonElement>('[data-action="return-to-process"]')?.click();
		await flushUi();
		expect(requireContinuePromptField(target).value).toBe("Keep the saved recovery draft.");
		expect(metrics.getScrollTop()).toBe(650);
		expect(document.activeElement).toBe(inspect);
	});
	it.each([
		"?inspect=process&section=overview",
		"?inspect=process&section=workflow",
		"?inspect=process&section=inputs",
		"?inspect=process&section=context-map",
		"?inspect=step&turnId=generate_plan",
		"?inspect=execution&turnRecordId=trn_1&section=trace",
		"?inspect=execution&turnRecordId=trn_1&section=context",
		"?inspect=execution&turnRecordId=trn_1&section=configuration",
		"?inspect=execution&turnRecordId=missing&section=trace",
		"?inspect=execution",
	])("returns from a directly addressed shell: %s", async (query) => {
		if (query.includes("section=context") || query.includes("section=configuration")) {
			mockFetchInspectionTrace.mockRejectedValue(new Error("Recorded evidence unavailable"));
		}
		window.history.replaceState(null, "", `/processes/agt_1${query}`);
		window.dispatchEvent(new PopStateEvent("popstate"));
		const { target } = await mountSubject(createInspectionDetail());
		await flushUi();
		expect(target.querySelector('[data-section="process-inspector"]')).toBeTruthy();
		expect(
			target.querySelector<HTMLButtonElement>('[data-action="return-to-process"]')?.disabled,
		).toBe(false);
		const header = target.querySelector(".inspector-header");
		expect(header?.textContent).not.toContain("Show in chronicle");
		expect(
			[...target.querySelectorAll(".inspector-header button")].some(
				(button) => button.textContent === "Back",
			),
		).toBe(false);
		target.querySelector<HTMLButtonElement>('[data-action="return-to-process"]')?.click();
		await flushUi();
		expect(window.location.pathname).toBe("/processes/agt_1");
		expect(window.location.search).toBe("");
		expect(target.querySelector('[data-section="process-inspector"]')).toBeNull();
		expect(document.activeElement).toBe(target.querySelector(".page-shell h1"));
	});
	it("copies the full recorded input without current system settings", async () => {
		const writeText = vi.fn().mockResolvedValue(undefined);
		vi.stubGlobal("navigator", { clipboard: { writeText } });
		const { target } = await mountSubject(createInspectionDetail());
		await flushUi();
		target.querySelectorAll<HTMLButtonElement>('[data-action="open-turn-details"]')[1]?.click();
		await flushUi();
		target.querySelector<HTMLButtonElement>('[aria-label="Copy input message"]')?.click();
		await flushUi();
		expect(writeText).toHaveBeenCalledWith(secondReasoningFullPrompt);
	});
});

describe("browser-local process summary", () => {
	const preferenceKey = "leitwerk:process-summary:hidden:agt_1";
	function summaryDetail() {
		const detail = compactTestDetail(createInspectionDetail());
		const turn = detail.timeline.turns[0];
		detail.process.lifecycleStatus = "waiting";
		detail.process.selectedTurnId = turn.turnId;
		turn.progress = {
			title: "Delivery",
			summary: "Waiting for review. Delivery continues after approval.",
			steps: [],
		};
		turn.progressRecordedAt = "2026-01-01T00:02:00Z";
		return detail;
	}
	beforeEach(() => window.localStorage.removeItem(preferenceKey));
	afterEach(() => window.localStorage.removeItem(preferenceKey));

	it("shows progress evidence separately and links to the reporting execution", async () => {
		const detail = summaryDetail();
		const turn = detail.timeline.turns[0];
		const branch = { id: "branch", label: "Work branch", url: "https://example.test/branch" };
		const mergeRequest = { id: "mr", label: "Review change", url: "https://example.test/merge/2" };
		turn.resources = [branch];
		turn.progress = { title: "Delivery", steps: [], links: [branch, mergeRequest] };
		const { target } = await mountSubject(detail);
		await flushUi();
		target.querySelector<HTMLButtonElement>(".process-info-trigger")?.click();
		await flushUi();
		const inspector = target.querySelector('[data-section="process-inspector"]');
		expect(inspector?.querySelectorAll(`a[href="${branch.url}"]`)).toHaveLength(1);
		const progress = inspector?.querySelector(`a[href="${mergeRequest.url}"]`)?.closest("ul");
		expect(inspector?.textContent).toContain("Reported in progress");
		expect(progress?.querySelector(`a[href="${branch.url}"]`)).toBeNull();
		progress?.querySelector("button")?.click();
		await flushUi();
		expect(window.location.search).toContain(`turnRecordId=${turn.id}`);
		expect(window.location.search).toContain("section=trace");
	});

	it("dismisses through reload and restores from Process info", async () => {
		const detail = summaryDetail();
		let { target } = await mountSubject(detail);
		await flushUi();
		expect(target.querySelector('[data-section="process-summary"] p')?.textContent).toContain(
			"Delivery continues after approval.",
		);
		expect(target.querySelector('[data-section="process-summary"] details')).toBeNull();
		target.querySelector<HTMLButtonElement>('[aria-label="Dismiss process summary"]')?.click();
		await flushUi();
		expect(target.querySelector('[data-section="process-summary"]')).toBeNull();
		expect(document.activeElement?.id).toBe("process-detail-title");
		for (const app of mountedApps.splice(0)) await unmount(app);
		target.remove();
		({ target } = await mountSubject(detail));
		await flushUi();
		expect(target.querySelector('[data-section="process-summary"]')).toBeNull();
		target.querySelector<HTMLButtonElement>(".process-info-trigger")?.click();
		await flushUi();
		const restore = [...target.querySelectorAll<HTMLButtonElement>("button")].find(
			(button) => button.textContent?.trim() === "Show process summary",
		);
		expect(restore).toBeTruthy();
		restore?.click();
		await flushUi();
		expect(target.querySelector('[data-section="process-summary"]')).toBeTruthy();
		expect(window.localStorage.getItem(preferenceKey)).toBe("false");
	});

	it("keeps other processes independent and responds to preference changes from another tab", async () => {
		const otherKey = "leitwerk:process-summary:hidden:another-process";
		window.localStorage.setItem(otherKey, "true");
		try {
			const { target } = await mountSubject(summaryDetail());
			await flushUi();
			expect(target.querySelector('[data-section="process-summary"]')).toBeTruthy();
			window.localStorage.setItem(preferenceKey, "true");
			window.dispatchEvent(new StorageEvent("storage", { key: preferenceKey, newValue: "true" }));
			await flushUi();
			expect(target.querySelector('[data-section="process-summary"]')).toBeNull();
		} finally {
			window.localStorage.removeItem(otherKey);
		}
	});

	it("still dismisses when the browser rejects preference writes", async () => {
		const { target } = await mountSubject(summaryDetail());
		await flushUi();
		const write = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
			throw new Error("Storage unavailable");
		});
		try {
			target.querySelector<HTMLButtonElement>('[aria-label="Dismiss process summary"]')?.click();
			await flushUi();
			expect(target.querySelector('[data-section="process-summary"]')).toBeNull();
		} finally {
			write.mockRestore();
		}
	});
});
