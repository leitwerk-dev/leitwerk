import { randomUUID } from "node:crypto";
import type { TurnProgressReport } from "@leitwerk-dev/domain";
import type {
	LlmTurnDefinition,
	TurnOptions,
	TurnResult,
	WorkerProcessContext,
	WorkerRunHandle,
} from "@leitwerk-dev/process-sdk";
import {
	applyOutcomeContract,
	assertValidLlmTurnDefinition,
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
import { TurnExecutionFailure, type TurnExecutionMeta } from "../turn-execution-result.js";
import { resolveRootEntryIdFromHandle } from "../turn-tree-planning.js";
import { readProcessSemanticEntryRefs } from "../worker-payloads.js";
import type { ResultImageToolFactory, WorkerRuntimeScheduler } from "./adapters.js";
import type { PreparedWorkerSession } from "./bootstrap-session.js";
import { executeLlmTurn } from "./llm-turn-execution.js";
import { readRecordedOutcome, recordOutcome } from "./recorded-outcome.js";
import type { RequestRecovery } from "./turn-recovery.js";

export interface AppliedTargetedInput {
	inputId: string;
	sequence: number;
	meta?: AppliedTargetedInputMetadata;
}

export type SelectedTurnExecutionResult =
	| {
			kind: "outcome";
			turnId: string;
			outcome: string;
			params: Record<string, unknown>;
			meta: TurnExecutionMeta;
			appliedTargetedInputs: readonly AppliedTargetedInput[];
	  }
	| {
			kind: "failed";
			failure: TurnExecutionFailure;
			appliedTargetedInputs: readonly AppliedTargetedInput[];
	  }
	| { kind: "parked"; reason?: string; appliedTargetedInputs: readonly AppliedTargetedInput[] };

export interface SelectedTurnExecutionInput {
	requestRecovery?: RequestRecovery;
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

function failedResult(
	failure: TurnExecutionFailure,
	appliedTargetedInputs: readonly AppliedTargetedInput[],
): SelectedTurnExecutionResult {
	return { kind: "failed", failure, appliedTargetedInputs };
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
	const { resolvedWorkerProcess, processSnapshot, projectSnapshots } = input.session;
	const { piHandle, turnRecordId } = input;
	const currentTurnId = input.session.selectedTurnId;
	const selectedTurnType = input.session.kind;
	if (input.session.kind === "llm" && input.session.recordedOutcome) {
		if (input.session.recordedOutcome.meta.turnRecordId !== turnRecordId)
			throw new Error("Recovery turn changed");
		return input.session.recordedOutcome;
	}
	if (selectedTurnType === "llm" && !piHandle) {
		throw new TurnExecutionError(
			currentTurnId,
			"infrastructure",
			`Turn '${currentTurnId}' requires a Pi handle`,
		);
	}
	if (input.session.recoveryVersion && piHandle && input.session.startAccepted) {
		const recorded = readRecordedOutcome(piHandle, input.session, turnRecordId);
		if (recorded) return recorded;
		if (!input.requestRecovery) throw new Error("Recovery authority unavailable");
		await input.requestRecovery({ operation: "inference", turnRecordId });
	}
	const handler = resolvedWorkerProcess.workerTurns.get(currentTurnId);
	if (!handler) throw new Error(`Validated turn handler '${currentTurnId}' is unavailable`);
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
				origin: input.session.kind === "llm" ? input.session.preparedTurnStart : null,
				products: input.session.inspectionProducts ?? [],
			},
		},
	});
	const products = input.session.turnResultMarkdownByProduct;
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
	let latestProgressReport: TurnProgressReport | null = null;
	const reportProgress = (report: TurnProgressReport) => {
		latestProgressReport = report;
		input.emit({ kind: "progress", turnRecordId, report });
	};
	const callIntegrationTool = async (name: string, args: Record<string, unknown>) => {
		const tool = input.integrationTools?.find((candidate) => candidate.name === name);
		if (!tool) {
			throw new Error(`Integration tool '${name}' is not authorized for turn '${currentTurnId}'`);
		}
		automaticIntegrationCallIndex += 1;
		return tool.execute(args, {
			toolCallId:
				selectedTurnType === "automatic"
					? `${turnRecordId}:${automaticIntegrationCallIndex}:${name}`
					: `${turnRecordId}:prepare:${automaticIntegrationCallIndex}:${name}`,
			signal: input.signal,
		});
	};

	const ctx = {
		reportDiagnostic(report) {
			input.emit({
				kind: "trace",
				payload: {
					...report,
					turnRecordId,
					turnId: currentTurnId,
					timestamp: input.scheduler.now().toISOString(),
				},
			});
		},
		scopedSettings: input.session.scopedSettings,
		process: processSnapshot,
		projects: projectSnapshots,
		params: resolvedWorkerProcess.params,
		state: resolvedWorkerProcess.state,
		turnResultMarkdownBySemanticRef: input.session.turnResultMarkdownBySemanticRef,
		turnResultMarkdownByProduct: observedProducts,
		workspaceRoot: input.session.workspaceRoot,
		...(input.session.iteration ? { iteration: input.session.iteration } : {}),
		...(selectedTurnType === "automatic"
			? {
					reportProgress,
					callIntegrationTool,
				}
			: {}),
	} as WorkerProcessContext;
	let terminal: SelectedTurnExecutionResult | null = null;
	const appliedTargetedInputs: AppliedTargetedInput[] = [];
	let parked = false;
	let parkReason: string | undefined;
	const run: WorkerRunHandle = {
		ctx,
		async turn<TOutcome extends string>(
			turnDef: LlmTurnDefinition<TOutcome, unknown, unknown>,
			_options?: TurnOptions,
		): Promise<TurnResult<TOutcome>> {
			if (input.session.kind !== "llm") {
				throw new TurnExecutionError(
					currentTurnId,
					"protocol_error",
					`Selected turn '${currentTurnId}' of type '${selectedTurnType}' cannot call run.turn()`,
				);
			}
			// Custom worker handlers may supply a different definition from the compiled turn.
			const custom = turnDef !== resolvedWorkerProcess.turns.get(currentTurnId)?.definition;
			const llmSession = input.session;
			turnDef = applyOutcomeContract(
				turnDef,
				llmSession.outcomeContract ??
					resolveOutcomeContract(
						turnDef,
						{ params: ctx.params, state: ctx.state },
						llmSession.iteration,
					),
			);
			if (custom) assertValidLlmTurnDefinition(currentTurnId, turnDef);
			if (!piHandle) {
				throw new TurnExecutionError(
					currentTurnId,
					"infrastructure",
					`Turn '${currentTurnId}' requires a Pi handle`,
				);
			}
			let prepared = llmSession.llmPreparation?.data;
			if (turnDef.prepare && !llmSession.llmPreparation) {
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
					throw new TurnExecutionFailure({
						turnRecordId,
						turnId: currentTurnId,
						turnType: "llm",
						pathType: turnDef.branchType,
						failure: new TurnExecutionError(
							currentTurnId,
							"infrastructure",
							`Turn '${currentTurnId}' preparation failed: ${message}`,
							superseded
								? {
										failureCode: "preparation_superseded",
										failureDetails: error.details ?? null,
									}
								: {},
						),
					});
				}
			}
			const completed = await executeLlmTurn({
				recoveryInputs: input.session.recoveryVersion ? appliedTargetedInputs : undefined,
				ctx,
				...(turnDef.prepare ? { prepared } : {}),
				piHandle,
				turnDef,
				turnId: currentTurnId,
				turnRecordId,
				turnStartRecordId: llmSession.startRecordId,
				preparedTurnStart: llmSession.preparedTurnStart,
				preTurnTargetedInputs: input.targetedInputs,
				scheduler: input.scheduler,
				resultImageTools: input.resultImageTools,
				turnMaxDurationMs: llmSession.settings.turnMaxDurationMs,
				turnInactivityTimeoutMs: llmSession.settings.turnInactivityTimeoutMs,
				turnAbortGracePeriodMs: llmSession.settings.turnAbortGracePeriodMs,
				operatorAbortSignal: input.signal,
				callbacks: {
					requestInference: input.requestRecovery
						? async (status) => {
								await input.requestRecovery?.({ operation: "inference", turnRecordId, status });
							}
						: undefined,
					requestCorrection: input.requestRecovery
						? async () => {
								await input.requestRecovery?.({ operation: "correction", turnRecordId });
							}
						: undefined,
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
			terminal = {
				kind: "outcome",
				turnId: currentTurnId,
				outcome: completed.turnResult.outcome,
				params: completed.turnResult.params,
				meta: completed.meta,
				appliedTargetedInputs,
			};
			return completed.turnResult;
		},
		async complete({ outcome, params, markdown, resultSummary }) {
			if (selectedTurnType !== "automatic") {
				throw new TurnExecutionError(
					currentTurnId,
					"protocol_error",
					`Selected turn '${currentTurnId}' cannot call run.complete()`,
				);
			}
			if (terminal)
				throw new TurnExecutionError(
					currentTurnId,
					"protocol_error",
					`Automatic turn '${currentTurnId}' completed more than once`,
				);
			terminal = {
				kind: "outcome",
				turnId: currentTurnId,
				outcome,
				params: params ?? {},
				appliedTargetedInputs,
				meta: {
					turnRecordId,
					turnType: "automatic",
					pathType: "primary",
					forkPiEntryId: null,
					resultPiEntryId: null,
					turnResultMarkdown: markdown ?? null,
					resultSummary,
					rootEntryId: piHandle
						? resolveRootEntryIdFromHandle(piHandle)
						: (readProcessSemanticEntryRefs(resolvedWorkerProcess.state)?.rootEntry?.entryId ??
							null),
				},
			};
		},
		park(reason?: string) {
			parked = true;
			parkReason = reason;
		},
	};

	try {
		await handler(run);
		if (parked) return { kind: "parked", reason: parkReason, appliedTargetedInputs };
		if (!terminal) {
			throw new TurnExecutionError(
				currentTurnId,
				"protocol_error",
				selectedTurnType === "automatic"
					? `Automatic turn '${currentTurnId}' returned without calling run.complete()`
					: `Selected turn '${currentTurnId}' returned without an outcome or park`,
			);
		}
		if (input.session.recoveryVersion && piHandle) recordOutcome(piHandle, input.session, terminal);
		return terminal;
	} catch (error) {
		const failedProgressReport = latestProgressReport as TurnProgressReport | null;
		if (failedProgressReport) {
			const message = error instanceof Error ? error.message : String(error);
			const steps = failedProgressReport.steps.map((step) =>
				step.status === "in_progress"
					? { ...step, status: "failed" as const, detail: message }
					: step,
			);
			const report: TurnProgressReport = { ...failedProgressReport, steps };
			latestProgressReport = report;
			input.emit({
				kind: "progress",
				turnRecordId,
				report,
			});
		}
		if (error instanceof TurnExecutionFailure) return failedResult(error, appliedTargetedInputs);
		if (selectedTurnType !== "automatic") throw error;
		const { errorClass, message } = classifyRuntimeError(error);
		return failedResult(
			new TurnExecutionFailure({
				turnRecordId,
				turnId: currentTurnId,
				turnType: "automatic",
				pathType: "primary",
				failure:
					error instanceof TurnExecutionError
						? error
						: new TurnExecutionError(currentTurnId, errorClass, message),
			}),
			appliedTargetedInputs,
		);
	}
}
