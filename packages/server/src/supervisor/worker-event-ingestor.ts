import type { ExecutionInspectionCapture } from "@leitwerk-dev/domain";
import {
	asWsEventPayloadRecord,
	createDurableWsFrame,
	createEphemeralWsFrame,
	createLiveTurnProjection,
	type LiveTurnProjection,
	mapWorkerEventToWsType,
	readWsEventNonEmptyString,
	readWsEventPiTurnId,
	readWsEventStreamText,
	readWsEventTimestamp,
	readWsEventToolArguments,
	readWsEventToolName,
	WS_PRIMARY_PATH_TYPES,
} from "@leitwerk-dev/protocol";
import type { WorkerEventPayload } from "@leitwerk-dev/worker-protocol";
import type { RepositoryBundle } from "../db/repositories.js";
import { recordTurnPreparation } from "../turn-preparation.js";
import { recordTurnProgress } from "../turn-progress.js";
import type { Broadcaster } from "../ws/broadcast.js";
import { recordInitialTurnObservation } from "./startup-observer.js";

/** Accepted execution ownership is checked before retaining any expanded evidence. @internal */
export function ingestExecutionInspection(
	deps: Pick<RepositoryBundle, "executionInspections" | "turnRecords" | "leases">,
	input: { instanceId: string; workerId: string; turnRecordId: string; capture: unknown },
): boolean {
	const record = deps.turnRecords.getById(input.turnRecordId);
	const lease = deps.leases.getByInstance(input.instanceId);
	if (
		!record ||
		record.instanceId !== input.instanceId ||
		record.status !== "running" ||
		!record.turnStartRecordId ||
		!lease ||
		lease.workerId !== input.workerId ||
		lease.turnStartRecordId !== record.turnStartRecordId ||
		lease.exitedAt !== null
	)
		return false;
	const capture = input.capture as ExecutionInspectionCapture | null;
	if (
		!capture ||
		capture.version !== 1 ||
		typeof capture.id !== "string" ||
		!capture.id ||
		typeof capture.timestamp !== "string" ||
		!capture.fact ||
		!["model_input", "supplied_context", "product_consumed", "entry_link"].includes(
			capture.fact.kind,
		)
	)
		return false;
	if (capture.fact.kind === "supplied_context") {
		for (const product of capture.fact.products) {
			const producer = deps.turnRecords.getById(product.producerTurnRecordId);
			if (
				!producer ||
				producer.instanceId !== input.instanceId ||
				producer.resultPiEntryId !== product.entryId
			)
				return false;
		}
	}
	deps.executionInspections.append({
		...capture,
		id: `${input.turnRecordId}:${capture.id}`,
		instanceId: input.instanceId,
		turnRecordId: record.id,
		startRecordId: record.turnStartRecordId,
		workerLeaseId: lease.id,
	});
	return true;
}

/** @internal */
export interface WorkerEventLogEntry {
	/** @internal */
	instanceId: string;
	/** @internal */
	workerId: string;
	/** @internal */
	eventType: string;
	/** @internal */
	selectedTurnId: string | null;
	/** @internal */
	timestamp: string;
	/** @internal */
	serverObservedAt: string;
	/** @internal */
	serverObservedLatencyMs: number | null;
	/** @internal */
	turnRecordId: string | null;
	/** @internal */
	data: Record<string, unknown>;
}

export interface WorkerEventIngestorDeps
	extends Pick<RepositoryBundle, "processes" | "events" | "turnRecords"> {
	leases?: RepositoryBundle["leases"];
	executionInspections?: RepositoryBundle["executionInspections"];
	startupObservations?: RepositoryBundle["startupObservations"];
	broadcaster: Broadcaster;
	workerEventLogger?: (entry: WorkerEventLogEntry) => void;
}

function eventTimestamp(data: Record<string, unknown>): string {
	return readWsEventTimestamp(data, new Date().toISOString());
}

function eventObservationLatencyMs(eventTimestamp: string, observedAt: string): number | null {
	const eventMs = Date.parse(eventTimestamp);
	const observedMs = Date.parse(observedAt);
	if (!Number.isFinite(eventMs) || !Number.isFinite(observedMs)) {
		return null;
	}
	return Math.max(0, observedMs - eventMs);
}

function hydrateLiveTurnProjection(
	deps: Pick<WorkerEventIngestorDeps, "events" | "turnRecords">,
	instanceId: string,
	turnRecordId: string | null,
): LiveTurnProjection {
	if (!turnRecordId) {
		return createLiveTurnProjection();
	}
	const turnRecord = deps.turnRecords.getById(turnRecordId);
	if (!turnRecord) {
		return createLiveTurnProjection();
	}
	return createLiveTurnProjection(deps.events.listByTurnRecord(instanceId, turnRecordId));
}

export function createWorkerEventIngestor(deps: WorkerEventIngestorDeps) {
	const liveTurnRecordIds = new Map<string, string>();
	const liveTurnProjections = new Map<
		string,
		{ turnRecordId: string | null; projection: LiveTurnProjection }
	>();

	function getLiveTurnProjection(
		instanceId: string,
		turnRecordId: string | null,
	): LiveTurnProjection {
		const existing = liveTurnProjections.get(instanceId);
		if (existing && existing.turnRecordId === turnRecordId) {
			return existing.projection;
		}
		const projection = hydrateLiveTurnProjection(deps, instanceId, turnRecordId);
		liveTurnProjections.set(instanceId, { turnRecordId, projection });
		return projection;
	}

	function setLiveTurnProjection(instanceId: string, turnRecordId: string | null) {
		liveTurnProjections.set(instanceId, {
			turnRecordId,
			projection: createLiveTurnProjection(),
		});
	}

	return {
		getLiveTurnRecordId(instanceId: string): string | null {
			return liveTurnRecordIds.get(instanceId) ?? null;
		},
		noteTurnStarted(instanceId: string, turnRecordId: string): void {
			liveTurnRecordIds.set(instanceId, turnRecordId);
			setLiveTurnProjection(instanceId, turnRecordId);
		},
		clearLiveTurnState(instanceId: string): void {
			liveTurnRecordIds.delete(instanceId);
			liveTurnProjections.delete(instanceId);
		},
		ingestWorkerEvent(input: {
			instanceId: string;
			workerId: string;
			payload: WorkerEventPayload;
		}): void {
			const { instanceId, workerId, payload } = input;
			const process = deps.processes.getById(instanceId);
			if (!process) {
				return;
			}
			const currentTurnRecordId =
				liveTurnRecordIds.get(instanceId) ??
				deps.turnRecords
					.listByInstance(instanceId)
					.find((record) => record.status === "running" && record.turnId === process.selectedTurnId)
					?.id ??
				null;
			const data = asWsEventPayloadRecord(payload.data);
			const suppliedTurnRecordId = readWsEventNonEmptyString(data.turnRecordId);
			const milestone =
				payload.eventType === "worker.trace" && data.code === "turn.prompt_started"
					? "prompt_started"
					: payload.eventType === "pi.stream.delta" &&
							data.streamType === "text" &&
							(readWsEventStreamText(data)?.length ?? 0) > 0
						? "first_text"
						: null;
			// Pi deltas carry a Pi turn id. The server binds them to the accepted
			// process turn, just as it does for the durable event projection below.
			const observationTurnRecordId =
				suppliedTurnRecordId ?? (milestone === "first_text" ? currentTurnRecordId : null);
			if (
				milestone &&
				observationTurnRecordId &&
				observationTurnRecordId === currentTurnRecordId &&
				deps.leases &&
				(!payload.selectedTurnId || payload.selectedTurnId === process.selectedTurnId)
			) {
				recordInitialTurnObservation(
					{ ...deps, leases: deps.leases },
					{
						instanceId,
						workerId,
						turnRecordId: observationTurnRecordId,
						milestone,
						observedAt: new Date().toISOString(),
					},
				);
			}

			if (suppliedTurnRecordId && suppliedTurnRecordId !== currentTurnRecordId) return;
			if (payload.eventType === "execution.inspection") {
				if (suppliedTurnRecordId && deps.executionInspections && deps.leases)
					ingestExecutionInspection(
						{
							executionInspections: deps.executionInspections,
							turnRecords: deps.turnRecords,
							leases: deps.leases,
						},
						{ instanceId, workerId, turnRecordId: suppliedTurnRecordId, capture: data.capture },
					);
				return;
			}
			if (payload.eventType === "turn.progress") {
				const reportedTurnRecordId = readWsEventNonEmptyString(data.turnRecordId);
				if (!reportedTurnRecordId || reportedTurnRecordId !== currentTurnRecordId) return;
				recordTurnProgress(deps, {
					instanceId,
					turnRecordId: reportedTurnRecordId,
					report: data.report,
				});
				return;
			}
			if (payload.eventType === "turn.prepared") {
				const reportedTurnRecordId = readWsEventNonEmptyString(data.turnRecordId);
				if (!reportedTurnRecordId || reportedTurnRecordId !== currentTurnRecordId) return;
				recordTurnPreparation(deps, {
					instanceId,
					turnRecordId: reportedTurnRecordId,
					data: data.data,
				});
				return;
			}
			const projection = getLiveTurnProjection(instanceId, currentTurnRecordId);
			const appliedProjectionEvent = projection.apply({
				eventType: payload.eventType,
				data,
				fallbackTimestamp: new Date().toISOString(),
			});
			const projectionData = appliedProjectionEvent.canonicalData;
			const enrichedData: Record<string, unknown> =
				currentTurnRecordId && !readWsEventNonEmptyString(projectionData.turnRecordId)
					? {
							...projectionData,
							turnRecordId: currentTurnRecordId,
							workerLeaseId: deps.leases?.getByInstance(instanceId)?.id ?? null,
						}
					: projectionData;
			const currentSelectedTurnId = payload.selectedTurnId ?? process.selectedTurnId ?? null;
			const normalizedTimestamp = eventTimestamp(enrichedData);
			const serverObservedAt = new Date().toISOString();
			const serverObservedLatencyMs = eventObservationLatencyMs(
				normalizedTimestamp,
				serverObservedAt,
			);
			const eventTurnRecordId = readWsEventNonEmptyString(enrichedData.turnRecordId);
			const persistedEvent = deps.events.create({
				instanceId,
				eventType: payload.eventType,
				data: enrichedData,
			});

			try {
				deps.workerEventLogger?.({
					instanceId,
					workerId,
					eventType: payload.eventType,
					selectedTurnId: currentSelectedTurnId,
					timestamp: normalizedTimestamp,
					serverObservedAt,
					serverObservedLatencyMs,
					turnRecordId: eventTurnRecordId,
					data: enrichedData,
				});
			} catch {
				// Debug mirroring must never interfere with the durable worker-event path.
			}
			const wsType = mapWorkerEventToWsType(payload.eventType);
			if (wsType) {
				deps.broadcaster.broadcast(
					createEphemeralWsFrame({
						type: wsType,
						eventSequence: persistedEvent.eventSequence,
						payload: enrichedData,
						instanceId,
					}),
				);
			}
			if (payload.eventType === "pi.stream.delta") {
				const text = readWsEventStreamText(enrichedData);
				if (text) {
					deps.broadcaster.broadcast(
						createEphemeralWsFrame({
							type: WS_PRIMARY_PATH_TYPES.ASSISTANT_PARTIAL,
							eventSequence: persistedEvent.eventSequence,
							payload: {
								turnRecordId: currentTurnRecordId,
								piTurnId: readWsEventPiTurnId(enrichedData),
								text,
								streamType: readWsEventNonEmptyString(enrichedData.streamType) ?? "text",
								timestamp: normalizedTimestamp,
							},
							instanceId,
						}),
					);
				}
			} else if (payload.eventType === "pi.usage") {
				const usage = appliedProjectionEvent.usage;
				if (usage) {
					deps.broadcaster.broadcast(
						createEphemeralWsFrame({
							type: WS_PRIMARY_PATH_TYPES.USAGE_UPDATED,
							eventSequence: persistedEvent.eventSequence,
							payload: {
								turnRecordId: currentTurnRecordId,
								piTurnId: readWsEventPiTurnId(enrichedData),
								usage,
								timestamp: normalizedTimestamp,
							},
							instanceId,
						}),
					);
				}
			} else if (payload.eventType === "pi.tool.call") {
				deps.broadcaster.broadcast(
					createEphemeralWsFrame({
						type: WS_PRIMARY_PATH_TYPES.TOOL_CALL_STARTED,
						eventSequence: persistedEvent.eventSequence,
						payload: {
							turnRecordId: currentTurnRecordId,
							piTurnId: readWsEventPiTurnId(enrichedData),
							toolCallId: appliedProjectionEvent.toolCallId ?? "tool",
							toolName: appliedProjectionEvent.toolName ?? readWsEventToolName(enrichedData),
							arguments: readWsEventToolArguments(enrichedData),
							timestamp: normalizedTimestamp,
						},
						instanceId,
					}),
				);
			} else if (payload.eventType === "pi.tool.result") {
				deps.broadcaster.broadcast(
					createEphemeralWsFrame({
						type: WS_PRIMARY_PATH_TYPES.TOOL_CALL_COMPLETED,
						eventSequence: persistedEvent.eventSequence,
						payload: {
							turnRecordId: currentTurnRecordId,
							piTurnId: readWsEventPiTurnId(enrichedData),
							toolCallId: appliedProjectionEvent.toolCallId ?? "tool",
							toolName: appliedProjectionEvent.toolName ?? readWsEventToolName(enrichedData),
							result: enrichedData.result ?? null,
							isError: enrichedData.isError === true,
							timestamp: normalizedTimestamp,
						},
						instanceId,
					}),
				);
			} else if (payload.eventType === "pi.label.changed") {
				deps.broadcaster.broadcast(
					createDurableWsFrame({
						type: WS_PRIMARY_PATH_TYPES.LABEL_CHANGED,
						eventSequence: persistedEvent.eventSequence,
						payload: {
							turnRecordId: currentTurnRecordId,
							piTurnId: readWsEventPiTurnId(enrichedData),
							targetId: readWsEventNonEmptyString(enrichedData.targetId),
							label: typeof enrichedData.label === "string" ? enrichedData.label : null,
							timestamp: normalizedTimestamp,
						},
						instanceId,
					}),
				);
			}
			if (eventTurnRecordId) {
				const summary = deps.events.summary(eventTurnRecordId);
				if (summary)
					deps.broadcaster.broadcast(
						createEphemeralWsFrame({
							type: WS_PRIMARY_PATH_TYPES.SUMMARY_UPDATED,
							instanceId,
							eventSequence: persistedEvent.eventSequence,
							payload: { turnRecordId: eventTurnRecordId, summary },
						}),
					);
			}
		},
	};
}
