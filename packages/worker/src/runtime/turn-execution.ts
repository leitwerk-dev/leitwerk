import { randomUUID } from "node:crypto";
import type { TurnProgressReport } from "@leitwerk-dev/domain";
import type { WorkerProcessContext } from "@leitwerk-dev/process-sdk";
import {
	applyOutcomeContract,
	isTurnPreparationSupersededError,
	resolveOutcomeContract,
} from "@leitwerk-dev/process-sdk";
import type { WorkerOperationEmitter } from "../diagnostics.js";
import type { PiTreeHandle } from "../pi-adapter.js";
import type {
	AppliedTargetedInputMetadata,
	PreTurnTargetedInput,
} from "../pre-turn-targeted-inputs.js";
import type { WorkerQuestionRequest } from "../question-tool.js";
import { classifyRuntimeError, TurnExecutionError } from "../turn-execution-error.js";
import { resolveRootEntryIdFromHandle } from "../turn-tree-planning.js";
import type { TurnTerminal } from "../worker-ipc-reporter.js";
import { readProcessSemanticEntryRefs } from "../worker-payloads.js";
import type { ResultImageToolFactory, WorkerRuntimeScheduler } from "./adapters.js";
import type { PreparedWorkerSession } from "./bootstrap-session.js";
import { executeLlmTurn } from "./llm-turn-execution.js";

export interface AppliedTargetedInput {
	inputId: string;
	sequence: number;
	meta?: AppliedTargetedInputMetadata;
}

export interface SelectedTurnExecutionResult {
	terminal: TurnTerminal;
	appliedTargetedInputs: readonly AppliedTargetedInput[];
}

export interface SelectedTurnExecutionInput {
	session: PreparedWorkerSession;
	piHandle: PiTreeHandle | null;
	turnRecordId: string;
	targetedInputs: readonly PreTurnTargetedInput[];
	scheduler: WorkerRuntimeScheduler;
	resultImageTools: ResultImageToolFactory;
	requestQuestions?: (request: WorkerQuestionRequest) => Promise<string[]>;
	integrationTools?: readonly import("@leitwerk-dev/process-sdk").PiCustomTool[];
	signal: AbortSignal;
	emit: WorkerOperationEmitter;
}

function normalizePreparedData(value: unknown): unknown {
	if (value === undefined) {
		throw new Error("LLM turn preparation must return JSON-serializable data");
	}
	let serialized: string;
	try {
		serialized = JSON.stringify(value);
	} catch {
		throw new Error("LLM turn preparation must return JSON-serializable data");
	}
	if (Buffer.byteLength(serialized, "utf8") > 65_536) {
		throw new Error("LLM turn preparation data exceeds 65536 bytes");
	}
	return JSON.parse(serialized) as unknown;
}

/** Execute one accepted selected turn and return its single terminal fact. */
export async function executeSelectedTurn(
	input: SelectedTurnExecutionInput,
): Promise<SelectedTurnExecutionResult> {
	const { session, piHandle, turnRecordId } = input;
	const { processSnapshot, projectSnapshots, selectedTurnId: turnId } = session;
	const supplyId = randomUUID();
	input.emit({
		kind: "inspection",
		turnRecordId,
		capture: {
			id: supplyId,
			version: 1,
			timestamp: input.scheduler.now().toISOString(),
			fact: {
				kind: "supplied_context",
				origin: session.kind === "llm" ? session.preparedTurnStart : null,
				products: session.inspectionProducts ?? [],
			},
		},
	});
	const products = session.turnResultMarkdownByProduct;
	const observedProducts = products
		? Object.fromEntries(Object.keys(products).map((name) => [name, products[name]]))
		: undefined;
	const consumedProducts = new Set<string>();
	for (const name of Object.keys(observedProducts ?? {})) {
		Object.defineProperty(observedProducts, name, {
			enumerable: true,
			get() {
				if (consumedProducts.has(name)) return products?.[name];
				consumedProducts.add(name);
				input.emit({
					kind: "inspection",
					turnRecordId,
					capture: {
						id: `${supplyId}:product:${name}`,
						version: 1,
						timestamp: input.scheduler.now().toISOString(),
						fact: { kind: "product_consumed", supplyId, name },
					},
				});
				return products?.[name];
			},
		});
	}
	let automaticIntegrationCallIndex = 0;
	const progress: { latest?: TurnProgressReport } = {};
	const reportProgress = (report: TurnProgressReport) => {
		progress.latest = report;
		input.emit({ kind: "progress", turnRecordId, report });
	};
	const callIntegrationTool = async (name: string, args: Record<string, unknown>) => {
		const tool = input.integrationTools?.find((candidate) => candidate.name === name);
		if (!tool) {
			throw new Error(`Integration tool '${name}' is not authorized for turn '${turnId}'`);
		}
		automaticIntegrationCallIndex += 1;
		return tool.execute(args, {
			toolCallId:
				session.kind === "automatic"
					? `${turnRecordId}:${automaticIntegrationCallIndex}:${name}`
					: `${turnRecordId}:prepare:${automaticIntegrationCallIndex}:${name}`,
			signal: input.signal,
		});
	};

	const ctx: WorkerProcessContext = {
		reportDiagnostic(report) {
			input.emit({
				kind: "trace",
				payload: {
					...report,
					turnRecordId,
					turnId,
					timestamp: input.scheduler.now().toISOString(),
				},
			});
		},
		scopedSettings: session.scopedSettings,
		process: processSnapshot,
		projects: projectSnapshots,
		params: session.params,
		state: session.state,
		turnResultMarkdownBySemanticRef: session.turnResultMarkdownBySemanticRef,
		turnResultMarkdownByProduct: observedProducts,
		workspaceRoot: session.workspaceRoot,
		...(session.iteration ? { iteration: session.iteration } : {}),
	};
	const appliedTargetedInputs: AppliedTargetedInput[] = [];
	const execution = {
		turnId,
		turnRecordId,
		turnType: session.kind,
		forkPiEntryId: null,
		resultPiEntryId: null,
	};
	const run = async (): Promise<TurnTerminal> => {
		if (session.kind === "automatic") {
			const correlation = { ...execution, pathType: "primary" as const };
			try {
				const completed = await session.definition.run({
					...ctx,
					reportProgress,
					callIntegrationTool,
				});
				if (!completed || typeof completed.outcome !== "string")
					throw new TurnExecutionError(
						turnId,
						"protocol_error",
						`Automatic turn '${turnId}' returned without an outcome`,
					);
				return {
					kind: "protocol",
					type: "worker.turn_outcome",
					payload: {
						...correlation,
						outcome: completed.outcome,
						params: completed.params ?? {},
						turnResultMarkdown: completed.markdown ?? null,
						resultSummary: completed.resultSummary,
						rootEntryId: piHandle
							? resolveRootEntryIdFromHandle(piHandle)
							: (readProcessSemanticEntryRefs(session.state)?.rootEntry?.entryId ?? null),
					},
				};
			} catch (error) {
				const { errorClass, message } = classifyRuntimeError(error);
				return {
					kind: "protocol",
					type: "worker.turn_failed",
					payload: { ...correlation, errorClass, errorSummary: message },
				};
			}
		}
		if (!piHandle)
			throw new TurnExecutionError(
				turnId,
				"infrastructure",
				`Turn '${turnId}' requires a Pi handle`,
			);
		const turnDef = applyOutcomeContract(
			session.definition,
			session.outcomeContract ??
				resolveOutcomeContract(
					session.definition,
					{ params: ctx.params, state: ctx.state },
					session.iteration,
				),
		);
		let prepared = session.llmPreparation?.data;
		if (turnDef.prepare && !session.llmPreparation) {
			try {
				prepared = normalizePreparedData(
					await turnDef.prepare({
						...ctx,
						reportProgress,
						callIntegrationTool,
					}),
				);
				input.emit({ kind: "prepared", turnRecordId, data: prepared });
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				const superseded = isTurnPreparationSupersededError(error);
				return {
					kind: "protocol",
					type: "worker.turn_failed",
					payload: {
						...execution,
						pathType: turnDef.branchType,
						errorClass: "infrastructure",
						errorSummary: `Turn '${turnId}' preparation failed: ${message}`,
						...(superseded
							? {
									failureCode: "preparation_superseded",
									...(error.details ? { failureDetails: error.details } : {}),
								}
							: {}),
					},
				};
			}
		}
		return executeLlmTurn({
			ctx,
			prepared,
			piHandle,
			turnDef,
			turnId,
			turnRecordId,
			turnStartRecordId: session.startRecordId,
			replacement: session.startAccepted,
			continuation: session.continuation,
			preparedTurnStart: session.preparedTurnStart,
			preTurnTargetedInputs: input.targetedInputs,
			scheduler: input.scheduler,
			resultImageTools: input.resultImageTools,
			turnMaxDurationMs: session.settings.turnMaxDurationMs,
			turnInactivityTimeoutMs: session.settings.turnInactivityTimeoutMs,
			turnAbortGracePeriodMs: session.settings.turnAbortGracePeriodMs,
			operatorAbortSignal: input.signal,
			callbacks: {
				requestQuestions: input.requestQuestions,
				integrationTools: input.integrationTools,
				callIntegrationTool,
				reportProgress,
				onPreTurnTargetedInputApplied(inputId, sequence, meta) {
					appliedTargetedInputs.push({ inputId, sequence, ...(meta ? { meta } : {}) });
				},
				emit: input.emit,
			},
		});
	};

	function reportFailure(message: string) {
		if (!progress.latest) return;
		const steps = progress.latest.steps.map((step) =>
			step.status === "in_progress"
				? { ...step, status: "failed" as const, detail: message }
				: step,
		);
		reportProgress({ ...progress.latest, steps });
	}

	try {
		const terminal = await run();
		if (terminal.type === "worker.turn_failed") reportFailure(terminal.payload.errorSummary);
		return { terminal, appliedTargetedInputs };
	} catch (error) {
		reportFailure(error instanceof Error ? error.message : String(error));
		throw error;
	}
}
