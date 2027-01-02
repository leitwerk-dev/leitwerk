import type {
	InspectionEvidence,
	InspectionModelInput,
	ProcessTurnRecord,
} from "@leitwerk-dev/domain";
import {
	buildUsageSnapshotsByTurnRecordId,
	createLiveTurnProjection,
	type ExecutionInspectionConfiguration,
	type ExecutionInspectionContext,
	type ExecutionInspectionSummary,
	type ExecutionInspectionTrace,
	type InspectionTargetState,
	type TurnReasoningDetailResponseBody,
} from "@leitwerk-dev/protocol";
import { getProcessGraph } from "./process-graph.js";
import { createInspectionLineage } from "./process-inspection.js";
import { buildInspectionTraceMessages } from "./process-inspection-trace.js";
import { presentProcessInstanceTree } from "./process-instance-tree-presenter.js";
import { buildCommittedTurnTrace, protectUnassignedTurnActivity } from "./process-turn-trace.js";
import type { ProcessUiSnapshotAssembler } from "./process-ui-snapshot-presenter.js";
import { indexTurnActivity } from "./turn-activity.js";

/** One server-owned adapter for compact facts and on-demand inspection evidence. @internal */
export class ProcessInspectionReader {
	constructor(private readonly deps: ConstructorParameters<typeof ProcessUiSnapshotAssembler>[0]) {}
	private selected(instanceId: string, turnRecordId: string) {
		if (!this.deps.processes.getById(instanceId)) return null;
		const record = this.deps.turnRecords.getById(turnRecordId);
		return record?.instanceId === instanceId ? record : null;
	}
	private lineageSnapshot(instanceId: string) {
		return {
			records: this.deps.turnRecords.listForInspection(instanceId),
			leases: this.deps.leases.listByInstance(instanceId),
			observations: this.deps.executionInspections.listContextFacts(instanceId),
		};
	}
	/** Resolve conversation and product edges over one process-wide set of owners. */
	contextMap(instanceId: string) {
		const process = this.deps.processes.getById(instanceId);
		if (!process) return null;
		const snapshot = this.lineageSnapshot(instanceId);
		const graph = getProcessGraph(this.deps.processGraphs, process.processId);
		return presentProcessInstanceTree({
			process,
			turnRecords: snapshot.records,
			leases: snapshot.leases,
			observations: snapshot.observations,
			turnDetails: Array.from(graph.turns, ([turnId, turn]) => ({
				turnId,
				description: turn.description,
			})),
			currentPiEntryId: this.deps.turnSummaries.getSession(instanceId)?.leafId ?? null,
		});
	}
	/** No session or immutable-content reads are needed to open the shell. */
	summary(instanceId: string, turnRecordId: string): ExecutionInspectionSummary | null {
		const record = this.selected(instanceId, turnRecordId);
		if (!record) return null;
		const snapshot = this.lineageSnapshot(instanceId);
		const records = snapshot.records.toSorted(
			(a, b) => a.startedAt.localeCompare(b.startedAt) || a.id.localeCompare(b.id),
		);
		const index = records.findIndex((candidate) => candidate.id === turnRecordId);
		const start = record.turnStartRecordId
			? this.deps.turnStarts.getById(record.turnStartRecordId)
			: null;
		const [modelInputCount, effective] = this.deps.executionInspections.modelInputSummary(
			instanceId,
			turnRecordId,
		);
		const accepted =
			start && "start" in start.state && start.state.start?.kind === "llm"
				? start.state.start.model
				: null;
		let model = this.missingModelEvidence<InspectionModelInput["model"]>(
			record,
			"The historical model was not recorded",
		);
		if (effective) model = { state: "recorded", value: effective };
		else if (accepted)
			model = {
				state: "recorded",
				value: {
					provider: accepted.providerId,
					id: accepted.modelId,
					thinkingLevel: accepted.thinkingLevel,
				},
			};
		const { turnResultMarkdown: _output, ...execution } = record;
		return {
			instanceId,
			execution,
			origin: createInspectionLineage(snapshot).origin(record),
			startKind: start
				? { state: "recorded", value: start.startKind }
				: { state: "not_recorded", reason: "Execution start kind was not recorded" },
			model,
			modelInputCount,
			usage: this.deps.turnSummaries.get(turnRecordId)?.usage ?? null,
			previousTurnRecordId: records[index - 1]?.id ?? null,
			nextTurnRecordId: records[index + 1]?.id ?? null,
		};
	}
	private missingModelEvidence<T>(
		record: ProcessTurnRecord,
		reason = "No model input was recorded for this execution. Historical instructions cannot be reconstructed from current settings.",
	): InspectionEvidence<T> {
		return record.turnType === "llm"
			? { state: "not_recorded", reason }
			: {
					state: "not_applicable",
					reason: `This ${record.turnType} execution does not invoke a model`,
				};
	}
	configuration(instanceId: string, turnRecordId: string): ExecutionInspectionConfiguration | null {
		const record = this.selected(instanceId, turnRecordId);
		if (!record) return null;
		const revisions = this.deps.executionInspections
			.list(instanceId, turnRecordId)
			.flatMap((capture) => {
				if (capture.fact.kind !== "model_input") return [];
				const { messages: _messages, kind: _kind, ...configuration } = capture.fact;
				return [{ id: capture.id, timestamp: capture.timestamp, ...configuration }];
			});
		return {
			instanceId,
			turnRecordId,
			revisions: revisions.length
				? { state: "recorded", value: revisions }
				: this.missingModelEvidence(record),
			currentWorkflowTurnId: record.turnId,
		};
	}
	async context(
		instanceId: string,
		turnRecordId: string,
	): Promise<ExecutionInspectionContext | null> {
		const record = this.selected(instanceId, turnRecordId);
		if (!record) return null;
		const lineageSnapshot = this.lineageSnapshot(instanceId);
		const captures = this.deps.executionInspections.list(instanceId, turnRecordId);
		const session = await this.deps.sessionReader.readSessionTree(instanceId);
		const lineage = createInspectionLineage({ ...lineageSnapshot, tree: session.piTree });
		const supplies = captures.filter((capture) => capture.fact.kind === "supplied_context");
		const products = supplies.flatMap((capture) =>
			capture.fact.kind === "supplied_context"
				? capture.fact.products.map((product) => ({
						...product,
						supplyId: capture.id,
						consumed: captures.some(
							(candidate) =>
								candidate.fact.kind === "product_consumed" &&
								`${turnRecordId}:${candidate.fact.supplyId}` === capture.id &&
								candidate.fact.name === product.name,
						),
					}))
				: [],
		);
		const modelCaptures = captures.flatMap(({ fact, ...capture }) =>
			fact.kind === "model_input" ? [{ ...capture, fact }] : [],
		);
		const modelInputs = modelCaptures.map(({ id, timestamp, fact }) => ({
			id,
			timestamp,
			boundaryEntryId: fact.boundaryEntryId,
			model: fact.model,
			messages: fact.messages.map(({ entryId, role, content }) => {
				const sourceTurnRecordId = entryId ? lineage.owner(entryId) : null;
				return {
					entryId,
					sourceTurnRecordId,
					role,
					content: sourceTurnRecordId && sourceTurnRecordId !== turnRecordId ? null : content,
				};
			}),
		}));
		const boundaries = new Set(
			modelInputs
				.map((revision) => revision.boundaryEntryId)
				.filter((id): id is string => id !== null),
		);
		if (record.resultPiEntryId) boundaries.add(record.resultPiEntryId);
		const contextEntries = new Map(
			[...boundaries].flatMap((boundary) =>
				session.piTree.getBranch(boundary).map((entry) => [entry.id, entry] as const),
			),
		);
		const compactions = [...contextEntries.values()].flatMap((entry) =>
			entry.type === "compaction"
				? [{ entryId: entry.id, firstKeptEntryId: entry.firstKeptEntryId, summary: entry.summary }]
				: [],
		);
		const inputMessages = buildInspectionTraceMessages({
			tree: session.piTree,
			record,
			captures: modelCaptures,
			owner: lineage.owner,
		}).filter((message) => message.role === "user" || message.role === "system");
		return {
			instanceId,
			turnRecordId,
			origin: lineage.origin(record),
			ancestry: lineage.ancestry(record),
			products: supplies.length
				? { state: "recorded", value: products }
				: { state: "not_recorded", reason: "Supplied product versions were not recorded" },
			modelInputs: modelInputs.length
				? { state: "recorded", value: modelInputs }
				: this.missingModelEvidence(record),
			compactions,
			inputMessages,
		};
	}
	// Read durable facts before loading the asynchronously stored session.
	private reasoningSnapshot(instanceId: string, turnRecordId: string) {
		const record = this.selected(instanceId, turnRecordId);
		if (!record) return null;
		const live = record.status === "running";
		const header = {
			instanceId,
			turnRecordId,
			state: live ? ("live" as const) : ("committed" as const),
			throughEventSequence: this.deps.events.latestSequence(instanceId),
		};
		const events = this.deps.events.listByTurnRecord(instanceId, turnRecordId);
		const liveSignature = live
			? (this.deps.turnSummaries.getSession(instanceId)?.signature ?? null)
			: null;
		return { record, events, header, live, liveSignature };
	}
	async reasoning(
		instanceId: string,
		turnRecordId: string,
	): Promise<TurnReasoningDetailResponseBody | null> {
		const snapshot = this.reasoningSnapshot(instanceId, turnRecordId);
		if (!snapshot) return null;
		const { record, events, header, live, liveSignature } = snapshot;
		const links = live
			? []
			: this.deps.executionInspections.listForTrace(instanceId, turnRecordId, "links");
		const session = live ? null : await this.deps.sessionReader.readSessionTree(instanceId);
		const reasoning = session
			? buildCommittedTurnTrace({ tree: session.piTree, turnRecord: record, events, links })
			: createLiveTurnProjection(events).snapshot();
		if (!live) reasoning.usage ??= buildUsageSnapshotsByTurnRecordId(events)[record.id] ?? null;
		return {
			...header,
			sessionSignature: live ? liveSignature : (session?.signature ?? null),
			reasoning,
		};
	}
	async trace(
		instanceId: string,
		turnRecordId: string,
		target: { entryId?: string; itemId?: string; boundaryFor?: string } = {},
	): Promise<ExecutionInspectionTrace | null> {
		const snapshot = this.reasoningSnapshot(instanceId, turnRecordId);
		if (!snapshot) return null;
		const { record, events, header, live, liveSignature } = snapshot;
		const lineageSnapshot = this.lineageSnapshot(instanceId);
		const captures = this.deps.executionInspections.listForTrace(instanceId, turnRecordId);
		const annotations = this.deps.turnAnnotations.listByTurnRecord(instanceId, turnRecordId);
		const questionRequests = this.deps.questionRequests.listByInstance(instanceId, [turnRecordId]);
		const summaryUsage = !live ? (this.deps.turnSummaries.get(turnRecordId)?.usage ?? null) : null;
		const session = await this.deps.sessionReader.readSessionTree(instanceId);
		const lineage = createInspectionLineage({ ...lineageSnapshot, tree: session.piTree });
		const activity = indexTurnActivity(events, captures);
		const messages = buildInspectionTraceMessages({
			tree: session.piTree,
			record,
			captures,
			activity,
			owner: lineage.owner,
		});
		const unassignedMessages = buildInspectionTraceMessages({
			tree: session.piTree,
			record,
			scope: "unassigned_branch",
			captures: [],
			owner: lineage.owner,
		});
		if (events.length && (unassignedMessages.length || record.status === "failed"))
			protectUnassignedTurnActivity(session.piTree, record, lineage.owner, activity);
		const remaining = activity.remaining();
		const reasoning = createLiveTurnProjection(remaining).snapshot();
		if (!live)
			reasoning.usage ??=
				summaryUsage ?? buildUsageSnapshotsByTurnRecordId(events)[record.id] ?? null;
		let targetState: InspectionTargetState | null = null;
		let inheritedBoundary: ExecutionInspectionTrace["inheritedBoundary"] = null;
		const unavailable = {
			state: "unavailable",
			reason: "The requested item is unavailable or does not belong to this execution",
		} as const;
		let itemId = target.entryId ? `entry:${target.entryId}` : target.itemId;
		if (itemId === "input")
			itemId =
				messages.find((message) => message.role === "user" || message.role === "system")?.id ??
				itemId;
		if (itemId === "reasoning") {
			const delta = remaining.find(
				(event) => event.eventType === "pi.stream.delta" && event.data.streamType === "thinking",
			);
			itemId =
				messages
					.flatMap((message) => message.blocks)
					.find((block) => block.content.type === "thinking")?.id ??
				(delta ? `event:${delta.eventSequence}` : itemId);
		}
		if (itemId) {
			const message = messages.find(
				(message) =>
					message.id === itemId ||
					message.aliases.includes(itemId) ||
					message.blocks.some((block) => block.id === itemId),
			);
			const event = remaining.find((event) => `event:${event.eventSequence}` === itemId);
			targetState =
				message || event
					? { state: "available", itemId: message?.aliases.includes(itemId) ? message.id : itemId }
					: unavailable;
		}
		if (target.boundaryFor) {
			const child = lineageSnapshot.records.find((record) => record.id === target.boundaryFor);
			const context = child ? lineage.origin(child).conversation : null;
			const boundary = context?.state === "recorded" ? context.value : null;
			if (
				boundary?.turnRecordId === turnRecordId &&
				(!target.entryId || boundary.entryId === target.entryId)
			) {
				inheritedBoundary = boundary;
				targetState = messages.some((message) => message.entryId === boundary.entryId)
					? { state: "available", itemId: `entry:${boundary.entryId}` }
					: {
							state: "unavailable",
							reason: "The inheritance boundary is recorded, but its source entry is unavailable",
						};
			} else targetState = unavailable;
		}
		return {
			...header,
			sessionSignature: live ? liveSignature : (session.signature ?? null),
			reasoning,
			messages,
			unassignedMessages,
			events: remaining,
			annotations,
			questionRequests,
			output: record.turnResultMarkdown,
			target: targetState,
			inheritedBoundary,
		};
	}
}
