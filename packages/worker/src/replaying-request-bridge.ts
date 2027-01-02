import type { PiCustomTool } from "@leitwerk-dev/process-sdk";
import type {
	IntegrationToolDeclaration,
	ServerToWorkerMessage,
	WorkerIntegrationToolRequestPayload,
	WorkerIntegrationToolResultPayload,
	WorkerQuestionRequestedPayload,
} from "@leitwerk-dev/worker-protocol";
import type { WorkerQuestionRequest } from "./question-tool.js";
import type { WorkerIpcReporter } from "./worker-ipc-reporter.js";

interface CorrelatedPayload {
	turnRecordId: string;
	toolCallId: string;
}

interface PendingRequest<TRequest> {
	payload: TRequest;
	resolve(value: unknown): void;
	reject(error: Error): void;
	removeAbort(): void;
}

export class ReplayingRequestBridge<
	TRequest extends CorrelatedPayload,
	TResponse extends CorrelatedPayload,
	TResult,
> {
	private readonly pending = new Map<string, PendingRequest<TRequest>>();

	constructor(
		private readonly emit: (payload: TRequest) => void,
		private readonly resolveResponse: (payload: TResponse) => TResult,
		private readonly cancel?: (payload: TRequest) => void,
	) {}

	request(payload: TRequest, signal: AbortSignal, cancellationError: string): Promise<TResult> {
		if (signal.aborted) {
			return Promise.reject(new Error(cancellationError));
		}
		if (this.pending.has(payload.toolCallId)) {
			return Promise.reject(new Error(`Duplicate in-flight request '${payload.toolCallId}'`));
		}
		return new Promise<TResult>((resolve, reject) => {
			const onAbort = () => {
				this.pending.delete(payload.toolCallId);
				try {
					this.cancel?.(payload);
				} catch {
					// Cancellation reporting is best effort; local teardown must still complete.
				}
				reject(new Error(cancellationError));
			};
			signal.addEventListener("abort", onAbort, { once: true });
			const removeAbort = () => signal.removeEventListener("abort", onAbort);
			this.pending.set(payload.toolCallId, {
				payload,
				resolve,
				reject,
				removeAbort,
			});
			try {
				this.emit(payload);
			} catch (error) {
				this.pending.delete(payload.toolCallId);
				removeAbort();
				reject(error instanceof Error ? error : new Error(String(error)));
			}
		});
	}

	handle(payload: TResponse): boolean {
		const pending = this.pending.get(payload.toolCallId);
		if (!pending || pending.payload.turnRecordId !== payload.turnRecordId) return false;
		this.pending.delete(payload.toolCallId);
		pending.removeAbort();
		try {
			pending.resolve(this.resolveResponse(payload));
		} catch (error) {
			pending.reject(error instanceof Error ? error : new Error(String(error)));
		}
		return true;
	}

	replay(): void {
		for (const pending of this.pending.values()) this.emit(pending.payload);
	}

	cancelAll(reason: string): void {
		for (const pending of this.pending.values()) {
			pending.removeAbort();
			try {
				this.cancel?.(pending.payload);
			} catch {
				// Cancellation reporting is best effort; local teardown must still complete.
			}
			pending.reject(new Error(reason));
		}
		this.pending.clear();
	}
}

type QuestionResponse = Extract<
	ServerToWorkerMessage,
	{ type: "worker.question_response" }
>["payload"];

/** @internal */
export class WorkerQuestionBridge {
	private readonly bridge: ReplayingRequestBridge<
		WorkerQuestionRequestedPayload,
		QuestionResponse,
		string[]
	>;

	constructor(reporter: WorkerIpcReporter) {
		this.bridge = new ReplayingRequestBridge(
			(payload) =>
				reporter.project({ kind: "protocol", type: "worker.question_requested", payload }),
			(payload) => [...payload.answers],
		);
	}

	request(request: WorkerQuestionRequest): Promise<string[]> {
		return this.bridge.request(
			{
				turnRecordId: request.turnRecordId,
				toolCallId: request.toolCallId,
				questions: request.questions,
			},
			request.signal,
			"Question request cancelled because the turn stopped",
		);
	}

	handle(message: Extract<ServerToWorkerMessage, { type: "worker.question_response" }>): boolean {
		return this.bridge.handle(message.payload);
	}

	replay(): void {
		this.bridge.replay();
	}

	cancelAll(reason: string): void {
		this.bridge.cancelAll(reason);
	}
}

/** @internal */
export class WorkerIntegrationToolBridge {
	private readonly bridge: ReplayingRequestBridge<
		WorkerIntegrationToolRequestPayload,
		WorkerIntegrationToolResultPayload,
		unknown
	>;

	constructor(reporter: WorkerIpcReporter) {
		this.bridge = new ReplayingRequestBridge(
			(payload) =>
				reporter.project({ kind: "protocol", type: "worker.integration_tool_request", payload }),
			(payload) => {
				if (!payload.ok) {
					throw new Error(payload.error ?? "Integration tool execution failed");
				}
				return payload.result;
			},
			(payload) =>
				reporter.project({
					kind: "protocol",
					type: "worker.integration_tool_cancel",
					payload: {
						turnRecordId: payload.turnRecordId,
						toolCallId: payload.toolCallId,
						toolName: payload.toolName,
					},
				}),
		);
	}

	createTools(
		declarations: readonly IntegrationToolDeclaration[],
		turnRecordId: string,
	): PiCustomTool[] {
		return declarations.map((declaration) => ({
			...declaration,
			// Expose JSON results directly to Pi Code Mode while direct model calls stay bounded.
			outputSchema: {},
			executionMode: declaration.executionMode ?? "sequential",
			execute: async (args, context) => {
				if (!context?.toolCallId) {
					throw new Error("Integration tool call is missing its Pi identity");
				}
				const resumeGuards = context.suspendPromptGuards?.();
				try {
					return await this.bridge.request(
						{
							turnRecordId,
							toolCallId: context.toolCallId,
							toolName: declaration.name,
							args,
						},
						context.signal,
						"Integration tool call cancelled because the turn stopped",
					);
				} finally {
					resumeGuards?.();
				}
			},
		}));
	}

	handle(
		message: Extract<ServerToWorkerMessage, { type: "worker.integration_tool_result" }>,
	): boolean {
		return this.bridge.handle(message.payload);
	}

	replay(): void {
		this.bridge.replay();
	}

	cancelAll(reason: string): void {
		this.bridge.cancelAll(reason);
	}
}
