import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { isWorkerErrorClass } from "@leitwerk-dev/domain";
import { createDurableWsFrame } from "@leitwerk-dev/protocol";
import {
	createIpcMessage,
	decodeWorkerToServerMessage,
	type IpcEnvelope,
	type WorkerInputConsumedPayload,
	type WorkerIntegrationToolCancelPayload,
	type WorkerIntegrationToolRequestPayload,
	type WorkerIntegrationToolResultPayload,
	type WorkerToServerMessage,
} from "@leitwerk-dev/worker-protocol";
import type { RepositoryBundle } from "../db/repositories.js";
import type { WorkerLeaseObservation } from "../domain-logic/worker-lease-lifecycle.js";
import type { LaunchCoordinator } from "../launch-coordinator.js";
import type { ProcessEngine } from "../process-engine/types.js";
import type { ProcessQuestionService } from "../process-question-service.js";
import { deriveInputConsumedProductRefPatch } from "../product-ref-state.js";
import { deriveInputConsumedSemanticEntryRefPatch } from "../semantic-entry-ref-state.js";
import type { Broadcaster } from "../ws/broadcast.js";
import { decideRecovery } from "./turn-recovery.js";
import { createWorkerEventIngestor, type WorkerEventLogEntry } from "./worker-event-ingestor.js";
import {
	applyWorkerLeaseObservation,
	recordWorkerLifecycleEvent,
	resolveActiveWorkerLease,
} from "./worker-lease-observer.js";
import {
	createWorkerTurnIpcRecorder,
	type WorkerTurnIpcRecorderCallbacks,
} from "./worker-turn-ipc-recorder.js";
import {
	createWorkerMessage,
	type ServerToWorkerMessageBody,
	type WorkerWebSocketIpcManager,
} from "./worker-websocket-ipc.js";

export type { WorkerEventLogEntry } from "./worker-event-ingestor.js";
export type { IpcEnvelope };

function mapWorkerStateToObservation(value: string): WorkerLeaseObservation | null {
	switch (value) {
		case "busy":
			return "busy_reported";
		case "idle":
			return "idle_reported";
		case "draining":
			return "stop_requested";
		default:
			return null;
	}
}

/** @internal */
export interface IpcHandlerDeps
	extends Pick<
		RepositoryBundle,
		"processes" | "projects" | "inputs" | "events" | "leases" | "turnRecords"
	> {
	deferRecovery?: (id: string, turnRecordId: string, workerId: string) => boolean;
	piRetriesEnabled?: boolean;
	processOperations?: import("../process-operation-coordinator.js").ProcessOperationCoordinator;
	checkRecovery?: (process: import("@leitwerk-dev/domain").ProcessInstance) => Promise<boolean>;
	startupObservations?: RepositoryBundle["startupObservations"];
	executionInspections?: RepositoryBundle["executionInspections"];
	getLaunchCoordinator?: () => LaunchCoordinator | undefined;
	processQuestions?: ProcessQuestionService;
	broadcaster: Broadcaster;
	commands: ProcessEngine;
	workerEventLogger?: (entry: WorkerEventLogEntry) => void;
	appendDiagnosticTrace?: (instanceId: string, text: string) => void;
	updateCredential?: (input: {
		/** @internal */
		providerId: string;
		/** @internal */
		expectedRevision: number;
		/** @internal */
		values: Record<string, string>;
	}) => {
		/** @internal */
		accepted: boolean;
		/** @internal */
		currentRevision: number | null;
		/** @internal */
		safeReason?: string;
	};
	handleIntegrationToolRequest?: (
		instanceId: string,
		payload: WorkerIntegrationToolRequestPayload,
	) => Promise<WorkerIntegrationToolResultPayload>;
	handleIntegrationToolCancel?: (
		instanceId: string,
		payload: WorkerIntegrationToolCancelPayload,
	) => void;
	webSocketIpc: Pick<WorkerWebSocketIpcManager, "send">;
}

/** @internal */
export interface IpcHandlerCallbacks
	extends Pick<
		WorkerTurnIpcRecorderCallbacks,
		"onTurnFailedRecorded" | "onTurnTerminalRecordingFailed"
	> {
	onWorkerFailed?: (instanceId: string, workerId: string, error: string) => void;
}

/** @internal */
export function createDiagnosticTraceWriter(directory: string) {
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	return (instanceId: string, text: string) =>
		appendFileSync(path.join(directory, `${instanceId}.log`), text, {
			encoding: "utf8",
			mode: 0o600,
		});
}

// Normalizes server-side worker failure observations (startup timeout, stale heartbeat,
// invalid WebSocket IPC, unexpected exit) into the same `worker.failed` IPC shape the
// handler already understands.
/** @internal */
export function createServerObservedWorkerFailedMessage(input: {
	instanceId: string;
	workerId: string;
	state?: string;
	errorCode: string;
	message: string;
	errorClass?: string;
	selectedTurnId?: string | null;
}): Extract<WorkerToServerMessage, { type: "worker.failed" }> {
	return createIpcMessage({
		type: "worker.failed",
		instanceId: input.instanceId,
		workerId: input.workerId,
		messageId: randomUUID(),
		payload: {
			state: input.state ?? "absent",
			errorCode: input.errorCode,
			message: input.message,
			errorClass: input.errorClass ?? "infrastructure",
			selectedTurnId: input.selectedTurnId ?? null,
		},
	});
}

function handleWorkerInputConsumed(
	deps: IpcHandlerDeps,
	instanceId: string,
	payload: WorkerInputConsumedPayload,
): void {
	if (payload.inputId) {
		deps.inputs.markConsumed(payload.inputId);
		const input = deps.inputs
			.listByInstance(instanceId)
			.find((candidate) => candidate.id === payload.inputId);
		if (input) {
			deps.broadcaster.broadcast(
				createDurableWsFrame({
					type: "process.input.acknowledged",
					payload: {
						instanceId,
						inputId: input.id,
						sequence: input.sequence,
					},
					instanceId,
				}),
			);
		}
	}
	const semanticEntryRefPatch = deriveInputConsumedSemanticEntryRefPatch(payload);
	if (Object.keys(semanticEntryRefPatch).length > 0) {
		void deps.commands.updateSemanticEntryRefs(instanceId, semanticEntryRefPatch).catch(() => {});
	}
	const productRefPatch = deriveInputConsumedProductRefPatch(payload);
	if (Object.keys(productRefPatch).length > 0) {
		void deps.commands.updateProductRefs(instanceId, productRefPatch).catch(() => {});
	}
}

/** @internal */
export function createIpcHandler(deps: IpcHandlerDeps, callbacks: IpcHandlerCallbacks) {
	const sendToWorker = (
		instanceId: string,
		workerId: string,
		message: ServerToWorkerMessageBody,
	): void => {
		deps.webSocketIpc.send(
			instanceId,
			workerId,
			createWorkerMessage(instanceId, workerId, message),
		);
	};
	const eventIngestor = createWorkerEventIngestor(deps);
	const turnRecorder = createWorkerTurnIpcRecorder(
		{ ...deps, eventIngestor },
		{
			onTurnTerminalRecorded: (instanceId, workerId, turnRecordId) => {
				sendToWorker(instanceId, workerId, {
					type: "worker.turn_terminal_recorded",
					payload: { turnRecordId },
				});
			},
			onTurnTerminalRejected: (instanceId, workerId, turnRecordId) => {
				sendToWorker(instanceId, workerId, {
					type: "worker.turn_terminal_rejected",
					payload: { turnRecordId },
				});
			},
			onTurnFailedRecorded: callbacks.onTurnFailedRecorded,
			onTurnTerminalRecordingFailed: callbacks.onTurnTerminalRecordingFailed,
		},
	);

	return {
		/** @internal */
		handleMessage(envelope: IpcEnvelope): void {
			const decoded = decodeWorkerToServerMessage(envelope);
			if (!decoded.ok) {
				return;
			}
			const msg = decoded.message;
			const instanceId = msg.instanceId;
			const workerId = msg.workerId;
			const activeLease = resolveActiveWorkerLease(deps.leases, instanceId, workerId);
			if (!activeLease) {
				return;
			}
			const launchCoordinator = deps.getLaunchCoordinator?.();
			const observeWorkerLease = (observation: WorkerLeaseObservation, reason?: string) =>
				applyWorkerLeaseObservation(
					{ leases: deps.leases, broadcaster: deps.broadcaster },
					{ instanceId, workerId, observation, reason },
				);

			switch (msg.type) {
				case "worker.integration_tool_cancel": {
					deps.handleIntegrationToolCancel?.(instanceId, msg.payload);
					break;
				}
				case "worker.integration_tool_request": {
					if (!deps.handleIntegrationToolRequest) break;
					void deps
						.handleIntegrationToolRequest(instanceId, msg.payload)
						.then((payload) =>
							sendToWorker(instanceId, workerId, {
								type: "worker.integration_tool_result",
								payload,
							}),
						)
						.catch(() =>
							sendToWorker(instanceId, workerId, {
								type: "worker.integration_tool_result",
								payload: {
									turnRecordId: msg.payload.turnRecordId,
									toolCallId: msg.payload.toolCallId,
									ok: false,
									error: "Integration tool execution failed",
								},
							}),
						);
					break;
				}
				case "worker.credential_update": {
					const result = deps.updateCredential?.(msg.payload) ?? {
						accepted: false,
						currentRevision: null,
						safeReason: "Credential updates are unavailable",
					};
					sendToWorker(instanceId, workerId, {
						type: "worker.credential_update_accepted",
						payload: {
							providerId: msg.payload.providerId,
							accepted: result.accepted,
							currentRevision: result.currentRevision,
							...(result.safeReason ? { safeReason: result.safeReason } : {}),
						},
					});
					break;
				}
				case "worker.hello": {
					observeWorkerLease("handshake_received", "worker.hello");
					deps.leases.observeTimestamp(activeLease.id, "connectedAt");
					launchCoordinator?.refresh(instanceId);
					break;
				}
				case "worker.diagnostic_trace": {
					deps.appendDiagnosticTrace?.(instanceId, msg.payload.text);
					break;
				}
				case "worker.bootstrap_progress": {
					if (
						msg.payload.phase === "preparing_workspace" ||
						msg.payload.phase === "loading_resources"
					) {
						deps.leases.observeTimestamp(activeLease.id, "workspacePreparationStartedAt");
					}
					launchCoordinator?.refresh(instanceId);
					break;
				}
				case "worker.ready": {
					if (!msg.payload.receipt) {
						callbacks.onWorkerFailed?.(instanceId, workerId, "Worker bootstrap receipt is missing");
						break;
					}
					if (
						msg.payload.receipt.workerLeaseId !== activeLease.id ||
						msg.payload.receipt.startRecordId !==
							(deps.processes.getById(instanceId)?.currentExecution?.kind === "worker_start"
								? deps.processes.getById(instanceId)?.currentExecution?.id
								: null)
					) {
						callbacks.onWorkerFailed?.(instanceId, workerId, "Worker bootstrap receipt is stale");
						break;
					}
					const receiptWrite = deps.leases.compareAndSetBootstrapReceipt(
						activeLease.id,
						msg.payload.receipt,
					);
					if (receiptWrite === "changed") {
						callbacks.onWorkerFailed?.(instanceId, workerId, "Worker bootstrap receipt changed");
						break;
					}
					const result = observeWorkerLease("bootstrap_completed", "worker.ready");
					if (result.kind === "applied") {
						deps.leases.observeTimestamp(activeLease.id, "readyAt");
						launchCoordinator?.refresh(instanceId);
						deps.leases.updateHeartbeat(activeLease.workerId);
						void deps.commands
							.updateSemanticEntryRefs(instanceId, {
								rootEntry:
									msg.payload.rootEntryId !== undefined
										? msg.payload.rootEntryId
											? { entryId: msg.payload.rootEntryId, turnRecordId: null }
											: null
										: undefined,
							})
							.catch(() => {});
					}
					break;
				}
				case "worker.heartbeat": {
					deps.leases.updateHeartbeat(activeLease.workerId);
					break;
				}
				case "worker.state": {
					const observation = mapWorkerStateToObservation(msg.payload.to);
					if (observation) {
						observeWorkerLease(observation, msg.payload.reason);
					}
					break;
				}
				case "worker.input_consumed": {
					handleWorkerInputConsumed(deps, instanceId, msg.payload);
					break;
				}
				case "worker.event": {
					// Recovery reservations and commit receipts are exclusively server facts.
					if (
						msg.payload.eventType.startsWith("recovery.") ||
						[
							"turn.recovery_enabled",
							"turn.completion_recorded",
							"turn.snapshot_committed",
						].includes(msg.payload.eventType)
					)
						break;
					eventIngestor.ingestWorkerEvent({ instanceId, workerId, payload: msg.payload });
					break;
				}
				case "worker.question_requested": {
					void deps.processQuestions
						?.handleWorkerRequest(instanceId, activeLease.id, workerId, msg.payload)
						.catch(() =>
							callbacks.onWorkerFailed?.(
								instanceId,
								workerId,
								"Worker question request could not be persisted",
							),
						);
					break;
				}
				case "worker.turn_started": {
					let accepted = false;
					const onRecorded = (turnRecordId: string) => {
						accepted = true;
						eventIngestor.noteTurnStarted(instanceId, turnRecordId);
						sendToWorker(instanceId, workerId, {
							type: "worker.turn_start_accepted",
							payload: {
								startRecordId: msg.payload.startRecordId,
								turnRecordId,
							},
						});
					};
					void deps.commands
						.acceptWorkerTurnStart(
							instanceId,
							{
								workerLeaseId: activeLease.id,
								startRecordId: msg.payload.startRecordId,
								proposedTurnRecordId: msg.payload.proposedTurnRecordId,
							},
							{ onRecorded },
						)
						.then(() => {
							if (!accepted) {
								callbacks.onWorkerFailed?.(instanceId, workerId, "Worker turn start was rejected");
								return;
							}
							launchCoordinator?.refresh(instanceId);
						})
						.catch(() => {
							// Delivery/projection failures do not undo durable acceptance; replay is safe.
							if (!accepted)
								callbacks.onWorkerFailed?.(instanceId, workerId, "Worker turn start failed");
						});
					break;
				}
				case "worker.recovery_request": {
					const request = msg.payload;
					const decide = (eligible: boolean) => {
						if (resolveActiveWorkerLease(deps.leases, instanceId, workerId)?.id !== activeLease.id)
							return;
						const decision = eligible
							? decideRecovery(
									deps,
									instanceId,
									request,
									Date.now(),
									Math.random,
									deps.piRetriesEnabled,
								)
							: {
									turnRecordId: request.turnRecordId,
									requestId: request.requestId,
									decision: "park" as const,
									reason: "input_not_eligible",
								};
						sendToWorker(instanceId, workerId, {
							type: "worker.recovery_decision",
							payload: decision,
						});
						if (decision.decision === "wait" && (decision.delayMs ?? 0) >= 20000)
							deps.deferRecovery?.(instanceId, request.turnRecordId, workerId);
						if (request.operation !== "completion" && process)
							deps.broadcaster.broadcast(
								createDurableWsFrame({
									type: "process.updated",
									instanceId,
									payload: {
										process: { currentExecution: process.currentExecution },
										changedFields: ["currentExecution"],
									},
								}),
							);
					};
					const process = deps.processes.getById(instanceId);
					const answer = (eligible: boolean) => {
						if (!deps.processOperations) return decide(eligible);
						void deps.processOperations
							.runExclusive(instanceId, () => {
								const latest = deps.processes.getById(instanceId);
								decide(
									eligible &&
										latest?.planRevision === process?.planRevision &&
										latest?.paramsJson === process?.paramsJson,
								);
							})
							.catch(() =>
								callbacks.onWorkerFailed?.(
									instanceId,
									workerId,
									"Recovery decision could not be recorded",
								),
							);
					};
					if (
						process &&
						deps.checkRecovery &&
						(request.operation === "correction" || request.operation === "inference")
					)
						void deps.checkRecovery(process).then(answer, () => answer(false));
					else answer(true);
					break;
				}
				case "worker.turn_outcome": {
					const { turnRecordId, resultPiEntryId } = msg.payload;
					const milestone = deps.events.latestByTurnRecordEventType(
						instanceId,
						turnRecordId,
						"turn.completion_recorded",
					);
					if (
						milestone &&
						(milestone.data.resultPiEntryId !== resultPiEntryId ||
							deps.events.latestByTurnRecordEventType(
								instanceId,
								turnRecordId,
								"turn.snapshot_committed",
							)?.data.digest !== milestone.data.digest)
					) {
						sendToWorker(instanceId, workerId, {
							type: "worker.turn_terminal_rejected",
							payload: { turnRecordId },
						});
						break;
					}
					const commit = () => {
						if (resolveActiveWorkerLease(deps.leases, instanceId, workerId)?.id === activeLease.id)
							turnRecorder.recordTurnOutcome(instanceId, workerId, activeLease.id, msg.payload);
					};
					const process = deps.processes.getById(instanceId);
					const recovering =
						milestone &&
						deps.events.listByInstanceTurnRecordEventTypes(instanceId, turnRecordId, [
							"recovery.started",
							"recovery.resumed",
							"recovery.replacing_worker",
						]).length > 0;
					if (
						recovering &&
						process &&
						deps.checkRecovery &&
						deps.turnRecords.getById(turnRecordId)?.status === "running"
					) {
						const park = () => {
							if (
								resolveActiveWorkerLease(deps.leases, instanceId, workerId)?.id !== activeLease.id
							)
								return;
							turnRecorder.recordTurnFailed(instanceId, workerId, activeLease.id, {
								turnRecordId,
								turnId: msg.payload.turnId,
								turnType: "llm",
								pathType: msg.payload.pathType ?? "primary",
								resultPiEntryId,
								errorClass: "infrastructure",
								errorSummary:
									"Completed work retained. Input is no longer eligible or could not be verified.",
							});
						};
						void deps.checkRecovery(process).then((ok) => (ok ? commit() : park()), park);
					} else commit();
					break;
				}
				case "worker.turn_failed": {
					turnRecorder.recordTurnFailed(instanceId, workerId, activeLease.id, msg.payload);
					break;
				}
				case "worker.lifecycle_parked": {
					const { errorClass, ...payload } = msg.payload;
					if (errorClass !== undefined && !isWorkerErrorClass(errorClass)) {
						break;
					}
					void deps.commands
						.parkProcessLifecycle(instanceId, {
							errorClass,
							...payload,
						})
						.catch(() => {});
					break;
				}
				case "worker.cleanup_started": {
					const process = deps.processes.getById(instanceId);
					if (!process) {
						break;
					}
					recordWorkerLifecycleEvent(deps, {
						instanceId,
						eventType: "cleanup_started",
						data: { reason: msg.payload.reason },
						level: "info",
						message: `Worker cleanup started: ${msg.payload.reason || "normal shutdown"}`,
					});
					break;
				}
				case "worker.cleanup_completed": {
					eventIngestor.clearLiveTurnState(instanceId);
					const result = observeWorkerLease("cleanup_completed", "worker.cleanup_completed");
					if (result.kind !== "applied") {
						break;
					}
					const process = deps.processes.getById(instanceId);
					if (process) {
						recordWorkerLifecycleEvent(deps, {
							instanceId,
							eventType: "cleanup_completed",
							data: {
								releasedLocks: msg.payload.releasedLocks,
								removedTransientPaths: msg.payload.removedTransientPaths,
							},
							level: "info",
							message: "Worker cleanup completed",
						});
					}
					break;
				}
				case "worker.failed": {
					eventIngestor.clearLiveTurnState(instanceId);
					const result = observeWorkerLease("failure_reported", msg.payload.errorCode);
					if (result.kind !== "applied") {
						break;
					}
					const process = deps.processes.getById(instanceId);
					if (process) {
						recordWorkerLifecycleEvent(deps, {
							instanceId,
							eventType: "worker_failed",
							level: "error",
							message: `Worker failed: ${msg.payload.message}`,
							data: {
								message: msg.payload.message,
								errorCode: msg.payload.errorCode,
								errorClass: msg.payload.errorClass,
								selectedTurnId: msg.payload.selectedTurnId,
								workerId,
							},
						});

						const workerFailureErrorClass = isWorkerErrorClass(msg.payload.errorClass)
							? msg.payload.errorClass
							: "infrastructure";
						void deps.commands
							.recordWorkerFailure(instanceId, {
								errorCode: msg.payload.errorCode,
								retryAt: msg.payload.retryAt,
								message: msg.payload.message,
								errorClass: workerFailureErrorClass,
								workerLeaseId: activeLease.id,
							})
							.then(() => {
								// Worker-failure state must be durable before launch projection.
								launchCoordinator?.refresh(instanceId);
							})
							.catch(() => {});
					}
					callbacks.onWorkerFailed?.(instanceId, workerId, msg.payload.message);
					break;
				}
			}
		},
	};
}

/** @internal */
export type IpcHandler = ReturnType<typeof createIpcHandler>;
