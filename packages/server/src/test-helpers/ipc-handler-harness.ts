import { getDefaultConfig } from "../config/config-loader.js";
import type { RepositoryBundle } from "../db/repositories.js";
import { buildProcessActionRegistry } from "../process-action-registry.js";
import { createProcessEngine } from "../process-engine/engine.js";
import { createServerProcessModelPolicy } from "../process-model-policy/index.js";
import { createProcessOperationCoordinator } from "../process-operation-coordinator.js";
import { createProcessQuestionService } from "../process-question-service.js";
import { createIpcHandler } from "../supervisor/ipc-handler.js";
import type { WorkerWebSocketIpcManager } from "../supervisor/worker-websocket-ipc.js";
import type { createBroadcaster } from "../ws/broadcast.js";
import { createProcessGraphRegistry, createTicketFixture } from "./process-fixtures.js";

export interface TestIpcHandlerDeps
	extends Pick<
		RepositoryBundle,
		| "processes"
		| "launchRuns"
		| "projects"
		| "questionRequests"
		| "inputs"
		| "events"
		| "futureExecutions"
		| "pendingExternalSourceFires"
		| "leafOutcomeSnapshots"
		| "turnRecords"
		| "turnStarts"
		| "turnAnnotations"
		| "leases"
		| "transaction"
	> {
	broadcaster: ReturnType<typeof createBroadcaster>;
}

const ticket = createTicketFixture();
const reviewTurn = ticket.turns.run_llm_review;
if (reviewTurn.kind !== "llm") throw new Error("Review turn must be an LLM turn");
const testProcessGraphs = createProcessGraphRegistry([
	{
		...ticket,
		turns: {
			...ticket.turns,
			run_llm_review: {
				...reviewTurn,
				branchType: "root_branch",
				startFrom: { kind: "session_root" },
			},
		},
		server: {
			turnOutcomeHandlers: {
				generate_plan(event, ctx) {
					if (event.outcome !== "plan_saved") return;
					const planRevision = ctx.process.planRevision + 1;
					const summary = typeof event.params.summary === "string" ? event.params.summary : "";
					ctx.applyLifecycleEffects?.({
						processPatch: { planRevision },
						broadcasts: [
							{
								type: "plan.updated",
								payload: {
									planRevision,
									reviewState: "awaiting_approval",
									approved: false,
									summary,
								},
							},
						],
					});
					ctx.emitEvent("plan_saved", {
						planRevision,
						summary,
						planMarkdown: event.turnResultMarkdown ?? String(event.params.planMarkdown),
						acceptanceCriteria: Array.isArray(event.params.acceptanceCriteria)
							? event.params.acceptanceCriteria.filter(
									(value): value is string => typeof value === "string",
								)
							: [],
					});
				},
				run_llm_review(event, ctx) {
					const hasIssues = event.outcome === "issues_found";
					const reviewCompleted = {
						hasIssues,
						issueCount: hasIssues
							? typeof event.params.issueCount === "number"
								? event.params.issueCount
								: 1
							: 0,
						...(hasIssues
							? { reviewMarkdown: event.turnResultMarkdown ?? String(event.params.reviewMarkdown) }
							: {}),
					};
					ctx.applyLifecycleEffects?.({
						broadcasts: [
							{ type: "review.updated", payload: { ...reviewCompleted, nextTurnId: null } },
						],
					});
					ctx.emitEvent("review_completed", reviewCompleted);
				},
			},
		},
	},
]);

const testProcessActionRegistry = buildProcessActionRegistry({
	processes: testProcessGraphs,
});

export function createTestIpcHandler(
	deps: TestIpcHandlerDeps,
	callbacks: Parameters<typeof createIpcHandler>[1] & {
		onQuestionResponse?: Parameters<typeof createProcessQuestionService>[0]["sendQuestionResponse"];
		onQuestionRequested?: (
			instanceId: string,
			request: import("@leitwerk-dev/domain").ProcessQuestionRequest,
		) => void | Promise<void>;
	} = {},
	opts: {
		toastTtlMs?: number;
		workerEventLogger?: Parameters<typeof createIpcHandler>[0]["workerEventLogger"];
		appendDiagnosticTrace?: Parameters<typeof createIpcHandler>[0]["appendDiagnosticTrace"];
		getLaunchCoordinator?: Parameters<typeof createIpcHandler>[0]["getLaunchCoordinator"];
		handleIntegrationToolCancel?: Parameters<
			typeof createIpcHandler
		>[0]["handleIntegrationToolCancel"];
		webSocketIpc?: Pick<WorkerWebSocketIpcManager, "send">;
	} = {},
) {
	const processOperations = createProcessOperationCoordinator();
	const processModelPolicy = createServerProcessModelPolicy({
		config: getDefaultConfig(),
		processGraphs: testProcessGraphs,
		processActionRegistry: testProcessActionRegistry,
	});
	const getModelAvailabilitySnapshot = () => ({
		revision: 1,
		capturedAt: new Date().toISOString(),
		availabilityTransitions: [],
		profiles: getDefaultConfig().pi.model_profiles.map((profile) => ({
			profileId: profile.id,
			providerId: profile.provider,
			modelId: profile.model_id,
			availability: "available" as const,
			checkedAt: new Date().toISOString(),
			expiresAt: new Date(Date.now() + 60_000).toISOString(),
		})),
	});
	const commands = createProcessEngine({
		processes: deps.processes,
		events: deps.events,
		futureExecutions: deps.futureExecutions,
		pendingExternalSourceFires: deps.pendingExternalSourceFires,
		projects: deps.projects,
		inputs: deps.inputs,
		leafOutcomeSnapshots: deps.leafOutcomeSnapshots,
		questionRequests: deps.questionRequests,
		turnRecords: deps.turnRecords,
		turnStarts: deps.turnStarts,
		leases: deps.leases,
		turnAnnotations: deps.turnAnnotations,
		transaction: deps.transaction,
		broadcaster: deps.broadcaster,
		toastTtlMs: opts.toastTtlMs ?? 6_000,
		processOperations,
		getSupervisor: () => undefined,
		processGraphs: testProcessGraphs,
		getProcessActionRegistry: () => testProcessActionRegistry,
		processModelPolicy,
		getModelAvailabilitySnapshot,
	});

	const processQuestions = createProcessQuestionService({
		repos: deps,
		processOperations,
		broadcaster: deps.broadcaster,
		getWorkerId: () => null,
		sendQuestionResponse: (instanceId, workerId, payload) =>
			callbacks.onQuestionResponse?.(instanceId, workerId, payload),
		emitQuestionRequested: (request) =>
			callbacks.onQuestionRequested?.(request.instanceId, request),
	});
	return createIpcHandler(
		{
			processes: deps.processes,
			projects: deps.projects,
			inputs: deps.inputs,
			events: deps.events,
			leases: deps.leases,
			turnRecords: deps.turnRecords,
			getLaunchCoordinator: opts.getLaunchCoordinator,
			handleIntegrationToolCancel: opts.handleIntegrationToolCancel,
			processQuestions,
			broadcaster: deps.broadcaster,
			commands,
			workerEventLogger: opts.workerEventLogger,
			appendDiagnosticTrace: opts.appendDiagnosticTrace,
			webSocketIpc: opts.webSocketIpc ?? { send() {} },
		},
		callbacks,
	);
}
