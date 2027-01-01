import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import {
	isTransientWorkerStartupCode,
	isWorkerErrorClass,
	type KubernetesConditionDiagnostic,
	type KubernetesContainerStateDiagnostic,
	type KubernetesEventDiagnostic,
	type WorkerLease,
	type WorkerStartupDiagnostic,
	type WorkerStartupFailurePhase,
} from "@leitwerk-dev/domain";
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
import {
	boundedKubernetesDiagnostic,
	KUBERNETES_FIELD_MAX_LENGTH,
	KUBERNETES_MAX_CONDITIONS,
	KUBERNETES_MAX_CONTAINER_STATES,
	KUBERNETES_MAX_EVENTS,
	redactKubernetesDiagnostic,
	sanitizeExceptionClass,
} from "../worker-runners/kubernetes-manifests.js";
import type { Broadcaster } from "../ws/broadcast.js";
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
	startupObservations?: RepositoryBundle["startupObservations"];
	executionInspections?: RepositoryBundle["executionInspections"];
	getLaunchCoordinator?: () => LaunchCoordinator | undefined;
	processQuestions?: ProcessQuestionService;
	broadcaster: Broadcaster;
	commands: ProcessEngine;
	workerEventLogger?: (entry: WorkerEventLogEntry) => void;
	appendDiagnosticTrace?: (instanceId: string, text: string) => void;
	logger?: {
		warn?: (obj: Record<string, unknown>, msg: string) => void;
	};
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
	diagnostic?: WorkerStartupDiagnostic;
}): Extract<WorkerToServerMessage, { type: "worker.failed" }> {
	const d = input.diagnostic;
	return createIpcMessage({
		type: "worker.failed",
		instanceId: input.instanceId,
		workerId: input.workerId,
		messageId: d?.correlationId ?? randomUUID(),
		payload: {
			state: input.state ?? "absent",
			errorCode: input.errorCode,
			message: input.message,
			errorClass: input.errorClass ?? "infrastructure",
			selectedTurnId: input.selectedTurnId ?? null,
			...(d
				? {
						phase: d.phase,
						exceptionClass: d.exceptionClass,
						providerReason: d.providerReason,
						retryable: d.retryable,
						correlationId: d.correlationId,
						failedAt: d.failedAt,
						...(d.podPhase ? { podPhase: d.podPhase } : {}),
						...(d.podConditions ? { podConditions: d.podConditions } : {}),
						...(d.containerStates ? { containerStates: d.containerStates } : {}),
						...(d.pvcPhase ? { pvcPhase: d.pvcPhase } : {}),
						...(d.kubernetesEvents ? { kubernetesEvents: d.kubernetesEvents } : {}),
					}
				: {}),
		},
	});
}

function inferStartupFailurePhaseFromLease(lease: WorkerLease): WorkerStartupFailurePhase {
	if (lease.workspacePreparationStartedAt) return "workspace_preparation";
	if (lease.connectedAt) return "bootstrap";
	return "worker_connect";
}

const VALID_STARTUP_FAILURE_PHASES = new Set<WorkerStartupFailurePhase>([
	"runtime_profile_selection",
	"storage_configuration",
	"namespace_setup",
	"image_pull_secret_sync",
	"server_ca_sync",
	"service_account_setup",
	"volume_provisioning",
	"pod_creation",
	"scheduling",
	"volume_attachment",
	"image_pull",
	"container_start",
	"worker_connect",
	"workspace_preparation",
	"bootstrap",
	"unknown",
]);

function boundedDiagnosticField(
	value: unknown,
	maxLength = KUBERNETES_FIELD_MAX_LENGTH,
): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	if (!trimmed) return undefined;
	const redacted = redactKubernetesDiagnostic(trimmed);
	return redacted.length <= maxLength ? redacted : `${redacted.slice(0, maxLength - 1)}…`;
}

function sanitizePodConditions(
	conditions: readonly KubernetesConditionDiagnostic[] | undefined,
): KubernetesConditionDiagnostic[] | undefined {
	if (!Array.isArray(conditions) || conditions.length === 0) return undefined;
	const result: KubernetesConditionDiagnostic[] = [];
	for (const condition of conditions) {
		const type = boundedDiagnosticField(condition?.type);
		const status = boundedDiagnosticField(condition?.status);
		if (!type || !status) continue;
		const reason = boundedDiagnosticField(condition.reason);
		const message = boundedDiagnosticField(condition.message);
		const lastTransitionTime = boundedDiagnosticField(condition.lastTransitionTime, 64);
		result.push({
			type,
			status,
			...(reason ? { reason } : {}),
			...(message ? { message } : {}),
			...(lastTransitionTime ? { lastTransitionTime } : {}),
		});
		if (result.length >= KUBERNETES_MAX_CONDITIONS) break;
	}
	return result.length > 0 ? result : undefined;
}

function sanitizeContainerStates(
	states: readonly KubernetesContainerStateDiagnostic[] | undefined,
): KubernetesContainerStateDiagnostic[] | undefined {
	if (!Array.isArray(states) || states.length === 0) return undefined;
	const result: KubernetesContainerStateDiagnostic[] = [];
	for (const state of states) {
		if (!state || (state.state !== "waiting" && state.state !== "terminated")) continue;
		const containerName = boundedDiagnosticField(state.containerName) ?? "container";
		const reason = boundedDiagnosticField(state.reason);
		const message = boundedDiagnosticField(state.message);
		const exitCode =
			typeof state.exitCode === "number" && Number.isFinite(state.exitCode)
				? state.exitCode
				: state.exitCode === null
					? null
					: undefined;
		result.push({
			containerName,
			state: state.state,
			...(reason ? { reason } : {}),
			...(message ? { message } : {}),
			...(exitCode !== undefined ? { exitCode } : {}),
		});
		if (result.length >= KUBERNETES_MAX_CONTAINER_STATES) break;
	}
	return result.length > 0 ? result : undefined;
}

function sanitizeKubernetesEvents(
	events: readonly KubernetesEventDiagnostic[] | undefined,
): KubernetesEventDiagnostic[] | undefined {
	if (!Array.isArray(events) || events.length === 0) return undefined;
	const result: KubernetesEventDiagnostic[] = [];
	for (const event of events) {
		const reason = boundedDiagnosticField(event?.reason);
		if (!reason) continue;
		const type = boundedDiagnosticField(event.type, 64);
		const message = boundedDiagnosticField(event.message);
		const count =
			typeof event.count === "number" && Number.isFinite(event.count) && event.count > 0
				? event.count
				: undefined;
		const involvedKind =
			event.involvedKind === "Pod" || event.involvedKind === "PersistentVolumeClaim"
				? event.involvedKind
				: undefined;
		const lastObservedAt = boundedDiagnosticField(event.lastObservedAt, 64);
		result.push({
			...(type ? { type } : {}),
			reason,
			...(message ? { message } : {}),
			...(count !== undefined ? { count } : {}),
			...(involvedKind ? { involvedKind } : {}),
			...(lastObservedAt ? { lastObservedAt } : {}),
		});
		if (result.length >= KUBERNETES_MAX_EVENTS) break;
	}
	return result.length > 0 ? result : undefined;
}

function sanitizeStartupExceptionClass(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const sanitized = value.replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 80);
	return sanitized.length > 0 ? sanitized : null;
}

function normalizeWorkerStartupDiagnosticFromMessage(
	msg: Extract<WorkerToServerMessage, { type: "worker.failed" }>,
	activeLease: WorkerLease,
	startRecordId: string | null,
): WorkerStartupDiagnostic | undefined {
	const p = msg.payload;
	const hasAnyDiagnosticField =
		p.phase !== undefined ||
		p.exceptionClass !== undefined ||
		p.providerReason !== undefined ||
		p.retryable !== undefined ||
		p.correlationId !== undefined ||
		p.podPhase !== undefined ||
		p.podConditions !== undefined ||
		p.containerStates !== undefined ||
		p.pvcPhase !== undefined ||
		p.kubernetesEvents !== undefined;
	if (!startRecordId && !hasAnyDiagnosticField) {
		return undefined;
	}
	const phase =
		typeof p.phase === "string" &&
		VALID_STARTUP_FAILURE_PHASES.has(p.phase as WorkerStartupFailurePhase)
			? (p.phase as WorkerStartupFailurePhase)
			: inferStartupFailurePhaseFromLease(activeLease);
	const exceptionClass = sanitizeStartupExceptionClass(p.exceptionClass);
	const providerReason =
		boundedDiagnosticField(p.providerReason, 128) ??
		boundedDiagnosticField(p.errorCode, 128) ??
		null;
	const retryable =
		typeof p.retryable === "boolean" ? p.retryable : isTransientWorkerStartupCode(p.errorCode);
	const correlationId = boundedDiagnosticField(p.correlationId, 128) ?? msg.messageId;
	const failedAt = boundedDiagnosticField(p.failedAt, 64) ?? msg.sentAt;
	const summary = boundedKubernetesDiagnostic(typeof p.message === "string" ? p.message : "");
	const podPhase = boundedDiagnosticField(p.podPhase, 64);
	const podConditions = sanitizePodConditions(p.podConditions);
	const containerStates = sanitizeContainerStates(p.containerStates);
	const pvcPhase = boundedDiagnosticField(p.pvcPhase, 64);
	const kubernetesEvents = sanitizeKubernetesEvents(p.kubernetesEvents);
	return {
		phase,
		exceptionClass,
		providerReason,
		retryable,
		workerId: msg.workerId,
		workerLeaseId: activeLease.id,
		startRecordId: startRecordId ?? "",
		correlationId,
		failedAt,
		summary,
		...(podPhase ? { podPhase } : {}),
		...(podConditions ? { podConditions } : {}),
		...(containerStates ? { containerStates } : {}),
		...(pvcPhase ? { pvcPhase } : {}),
		...(kubernetesEvents ? { kubernetesEvents } : {}),
	};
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

	async function handleWorkerFailedMessage(
		msg: Extract<WorkerToServerMessage, { type: "worker.failed" }>,
		activeLease: WorkerLease,
		options?: { skipWorkerStop?: boolean; awaitDurableOnly?: boolean },
	): Promise<void> {
		const instanceId = msg.instanceId;
		const workerId = msg.workerId;
		const launchCoordinator = deps.getLaunchCoordinator?.();
		eventIngestor.clearLiveTurnState(instanceId);
		const result = applyWorkerLeaseObservation(
			{ leases: deps.leases, broadcaster: deps.broadcaster },
			{ instanceId, workerId, observation: "failure_reported", reason: msg.payload.errorCode },
		);
		if (result.kind !== "applied") {
			return;
		}
		const process = deps.processes.getById(instanceId);
		const safeMessage = boundedKubernetesDiagnostic(
			typeof msg.payload.message === "string" ? msg.payload.message : "",
		);
		let diagnostic: WorkerStartupDiagnostic | undefined;
		let recordPromise: Promise<unknown> | undefined;
		let resolveDurableRecorded: (() => void) | undefined;
		const durableRecorded = new Promise<void>((resolve) => {
			resolveDurableRecorded = resolve;
		});
		if (process) {
			const startRecordId =
				process.currentExecution?.kind === "worker_start"
					? process.currentExecution.id
					: (activeLease.turnStartRecordId ?? null);
			diagnostic = normalizeWorkerStartupDiagnosticFromMessage(msg, activeLease, startRecordId);
			try {
				recordWorkerLifecycleEvent(deps, {
					instanceId,
					eventType: "worker_failed",
					level: "error",
					message: `Worker failed: ${safeMessage}`,
					data: {
						message: safeMessage,
						errorCode: msg.payload.errorCode,
						errorClass: msg.payload.errorClass,
						selectedTurnId: msg.payload.selectedTurnId,
						workerId,
						...(diagnostic
							? {
									correlationId: diagnostic.correlationId,
									phase: diagnostic.phase,
									providerReason: diagnostic.providerReason,
									exceptionClass: diagnostic.exceptionClass,
									retryable: diagnostic.retryable,
								}
							: {}),
					},
				});
			} catch (error) {
				deps.logger?.warn?.(
					{
						instanceId,
						workerId,
						errorCode: msg.payload.errorCode,
						...(diagnostic ? { correlationId: diagnostic.correlationId } : {}),
						exceptionClass: sanitizeExceptionClass(error),
						message: boundedKubernetesDiagnostic(
							error instanceof Error ? error.message : String(error),
						),
					},
					"Failed to record worker_failed lifecycle event",
				);
			}

			const workerFailureErrorClass = isWorkerErrorClass(msg.payload.errorClass)
				? msg.payload.errorClass
				: "infrastructure";
			try {
				recordPromise = deps.commands.recordWorkerFailure(
					instanceId,
					{
						errorCode: msg.payload.errorCode,
						retryAt: msg.payload.retryAt,
						message: safeMessage,
						errorClass: workerFailureErrorClass,
						workerLeaseId: activeLease.id,
						...(diagnostic ? { diagnostic } : {}),
						...(options?.skipWorkerStop ? { skipWorkerStop: true } : {}),
					},
					{
						onRecorded: () => {
							resolveDurableRecorded?.();
						},
					},
				);
			} catch (error) {
				recordPromise = Promise.reject(error);
			}
		}
		callbacks.onWorkerFailed?.(instanceId, workerId, msg.payload.message);
		if (recordPromise) {
			const settledPromise = recordPromise.then(
				(recordResult) => {
					if (
						recordResult &&
						typeof recordResult === "object" &&
						"ok" in recordResult &&
						recordResult.ok === false
					) {
						const failedResult = recordResult as {
							ok: false;
							code?: unknown;
							stage?: unknown;
						};
						deps.logger?.warn?.(
							{
								instanceId,
								workerId,
								errorCode: msg.payload.errorCode,
								...(diagnostic ? { correlationId: diagnostic.correlationId } : {}),
								code: failedResult.code,
								stage: failedResult.stage,
							},
							"Worker failure recording returned error result",
						);
					}
					// Worker-failure state must be durable before launch projection.
					launchCoordinator?.refresh(instanceId);
				},
				(error) => {
					deps.logger?.warn?.(
						{
							instanceId,
							workerId,
							errorCode: msg.payload.errorCode,
							...(diagnostic ? { correlationId: diagnostic.correlationId } : {}),
							exceptionClass: sanitizeExceptionClass(error),
							message: boundedKubernetesDiagnostic(
								error instanceof Error ? error.message : String(error),
							),
						},
						"Failed to record worker failure",
					);
				},
			);
			if (options?.awaitDurableOnly) {
				await Promise.race([durableRecorded, settledPromise]);
			} else {
				await settledPromise;
			}
		}
	}

	return {
		/** Persists a server-observed worker.failed message and resolves once recorded. @internal */
		async handleWorkerFailed(
			msg: Extract<WorkerToServerMessage, { type: "worker.failed" }>,
			options?: { skipWorkerStop?: boolean; awaitDurableOnly?: boolean },
		): Promise<void> {
			const activeLease = resolveActiveWorkerLease(deps.leases, msg.instanceId, msg.workerId);
			if (!activeLease) return;
			await handleWorkerFailedMessage(msg, activeLease, options);
		},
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
				case "worker.turn_outcome": {
					turnRecorder.recordTurnOutcome(instanceId, workerId, activeLease.id, msg.payload);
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
					void handleWorkerFailedMessage(msg, activeLease).catch((error) => {
						deps.logger?.warn?.(
							{
								instanceId,
								workerId,
								errorCode: msg.payload.errorCode,
								exceptionClass: sanitizeExceptionClass(error),
								message: boundedKubernetesDiagnostic(
									error instanceof Error ? error.message : String(error),
								),
							},
							"Unhandled error while handling worker.failed message",
						);
					});
					break;
				}
			}
		},
	};
}

/** @internal */
export type IpcHandler = ReturnType<typeof createIpcHandler>;
