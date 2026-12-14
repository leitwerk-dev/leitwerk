import type {
	ProcessEvent,
	ProcessInput,
	ProcessInstance,
	ProcessProject,
	ProcessTurnAnnotation,
	ProcessTurnRecord,
	WorkerLease,
} from "@leitwerk-dev/domain";
import {
	type CompactActiveTurnSnapshot,
	createReadonlyEntryTree,
	emptyCompactTurnSummary,
	type PiSessionEntry,
	type PrimaryPathActiveTurnSnapshot,
	type PrimaryPathSnapshot,
	type PrimaryPathUiSnapshot,
	type ProcessDetailUiSnapshotResponseBody,
	reasoningPreviewTail,
	type TurnReasoningDetailResponseBody,
	type TurnTraceSnapshot,
} from "@leitwerk-dev/protocol";
import {
	buildProcessUiSnapshotProjections,
	buildTurnTraceIndexFromSession,
	type ReadonlyPiSessionTree,
} from "@leitwerk-dev/server/testing";

type LegacyProcessDetailFixture = Omit<ProcessDetailUiSnapshotResponseBody, "primaryPath"> & {
	primaryPath: PrimaryPathSnapshot;
	process: ProcessInstance;
	projects: ProcessProject[];
	inputs: ProcessInput[];
	events: ProcessEvent[];
	turnRecords: ProcessTurnRecord[];
	turnAnnotations: ProcessTurnAnnotation[];
	workerLease: WorkerLease | null;
	piSessionEntries: PiSessionEntry[];
};

function compactActiveTurnSnapshot(
	active: PrimaryPathActiveTurnSnapshot,
): CompactActiveTurnSnapshot {
	const lastTool = active.toolCalls.at(-1);
	return {
		...emptyCompactTurnSummary(),
		turnRecordId: active.turnRecordId,
		turnId: active.turnId,
		turnType: active.turnType,
		pathType: active.pathType,
		startedAt: active.startedAt,
		assistant: {
			...active.assistant,
			text: reasoningPreviewTail(active.assistant.text),
			thinking: reasoningPreviewTail(active.assistant.thinking),
		},
		currentTool: lastTool
			? {
					toolCallId: lastTool.toolCallId,
					toolName: lastTool.toolName,
					status: lastTool.status,
					isError: lastTool.isError,
				}
			: null,
		toolCallCount: active.toolCalls.length,
		traceItemCount: active.traceItems.length,
		usage: active.usage,
		summaryPending: false,
	};
}

const EMPTY_TRACE: TurnTraceSnapshot = {
	assistant: { text: "", thinking: "", lastUpdatedAt: null },
	toolCalls: [],
	traceItems: [],
	usage: null,
	piInput: null,
};

/** @internal */
export function createCompactProcessDetailFixtureFactory() {
	const reasoningSourceByInstanceId = new Map<
		string,
		{
			signature: string | null;
			traceIndex: Record<string, TurnTraceSnapshot>;
			liveTurnRecordId: string | null;
		}
	>();

	/** @internal */
	function compact(input: unknown): ProcessDetailUiSnapshotResponseBody {
		const legacy = input as LegacyProcessDetailFixture;
		if (!Array.isArray(legacy.turnRecords)) {
			return input as ProcessDetailUiSnapshotResponseBody;
		}
		const sessionEntries = legacy.piSessionEntries ?? [];
		const entryTree = createReadonlyEntryTree(sessionEntries);
		const sessionTree = {
			...entryTree,
			treeFile: "ui-compact-fixture",
			header: null,
			labelsByEntryId: new Map<string, string>(),
		} as unknown as ReadonlyPiSessionTree;
		const traceIndex = buildTurnTraceIndexFromSession({
			tree: sessionTree,
			turnRecords: legacy.turnRecords,
			events: legacy.events,
		});
		const active = legacy.primaryPath.turnState.activeTurn;
		if (active)
			traceIndex[active.turnRecordId] = {
				...EMPTY_TRACE,
				...traceIndex[active.turnRecordId],
				assistant: active.assistant,
				traceItems: active.traceItems,
				usage: active.usage,
				toolCalls: active.toolCalls.map(({ result, ...tool }) => ({
					...tool,
					resultText:
						typeof result === "string" ? result : result == null ? null : JSON.stringify(result),
					truncated: false,
				})),
			};
		const signature =
			sessionEntries.length > 0 ? `test-session:${JSON.stringify(sessionEntries).length}` : null;
		const primaryPathSnapshot: PrimaryPathUiSnapshot = {
			...legacy.primaryPath,
			primaryPathEntries: [],
			labels: {},
			throughEventSequence: 0,
			entryCount: legacy.primaryPath.primaryPathEntries.length,
			entriesOmitted: true,
			turnState: {
				...legacy.primaryPath.turnState,
				activeTurn: active ? compactActiveTurnSnapshot(active) : null,
			},
		};
		const projections = buildProcessUiSnapshotProjections({
			process: legacy.process,
			turnRecords: legacy.turnRecords,
			turnAnnotations: legacy.turnAnnotations,
			events: legacy.events,
			inputs: legacy.inputs,
			selectedTurn: legacy.selectedTurn ?? null,
			primaryPathSnapshot,
			sessionTree,
		});
		const compactDetail: ProcessDetailUiSnapshotResponseBody = {
			...projections,
			instanceTree: legacy.instanceTree ?? { currentLeafId: null, nodes: [], edges: [] },
			leafOutcomeSnapshots: legacy.leafOutcomeSnapshots,
			questionRequests: [],
			toolApprovalRequests: [],
			processDisplayName: legacy.processDisplayName,
			processFlow: legacy.processFlow,
			definesLeafOutcome: legacy.definesLeafOutcome,
			selectedTurn: legacy.selectedTurn ?? null,
			scheduledAction: legacy.scheduledAction ?? null,
			modelConfiguration: legacy.modelConfiguration,
			runDetails: legacy.runDetails,
			launchConfiguration: legacy.launchConfiguration,
			actions: legacy.actions,
			toolRenderers: legacy.toolRenderers,
			persistedModelSelectionWarning: null,
			session: { signature },
			sessionTransfer: null,
		};
		reasoningSourceByInstanceId.set(projections.process.id, {
			signature,
			traceIndex,
			liveTurnRecordId: active?.turnRecordId ?? null,
		});
		return compactDetail;
	}

	/** @internal */
	function reasoningResponse(
		instanceId: string,
		turnRecordId: string,
	): TurnReasoningDetailResponseBody {
		const source = reasoningSourceByInstanceId.get(instanceId);
		return {
			instanceId,
			turnRecordId,
			state: source?.liveTurnRecordId === turnRecordId ? "live" : "committed",
			throughEventSequence: 0,
			sessionSignature: source?.signature ?? null,
			reasoning: source?.traceIndex[turnRecordId] ?? EMPTY_TRACE,
		};
	}

	return {
		/** @internal */
		compact,
		/** @internal */
		reasoningResponse,
	};
}
