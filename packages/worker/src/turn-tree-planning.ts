import {
	CONTINUE_FROM_PI_ENTRY_ID_METADATA_KEY,
	type PreparedTurnStart,
	type ProcessInstance,
	type ProcessProductRefs,
	type ProcessSemanticEntryRefs,
	type ProcessTurnRecordPathType,
	type ProcessTurnStartSelection,
	type ProcessTurnStartTarget,
	readNonBlankString as readNonEmptyString,
	readTurnContinuationMetadata,
	resolveProcessTurnStartSelection,
	resolveProcessTurnStartTarget,
} from "@leitwerk-dev/domain";
import type { ResolvedWorkerProcess } from "@leitwerk-dev/extension-runtime";
import {
	type LlmTurnDefinition,
	type PiTreeEntry,
	type PiTreeNode,
	resolveLlmTurnRestorePrimaryLeafAfterTurn,
} from "@leitwerk-dev/process-sdk";
import type { WorkerStartPayload } from "@leitwerk-dev/worker-protocol";
import type { InputItem } from "./input-consumer.js";
import type { PiTreeHandle, PiTreeHandleFactory, PiTreePlanningSnapshot } from "./pi-adapter.js";
import { TurnExecutionError } from "./turn-execution-error.js";
import {
	parseProcessSemanticEntryRefsFromStateJson,
	readProcessProductRefs,
	readProcessSemanticEntryRefs,
} from "./worker-payloads.js";

/** @internal */
export interface TurnTreePlan {
	pathType: ProcessTurnRecordPathType;
	forkPiEntryId: string | null;
	savedPrimaryLeafId: string | null;
	restorePrimaryLeafAfterTurn: boolean;
	startTarget: ProcessTurnStartTarget;
}

/** Pi writes these on new sessions before any conversational content exists. */
const PI_SESSION_BOOTSTRAP_ENTRY_TYPES = new Set(["model_change", "thinking_level_change"]);

/** @internal */
export function resolveRootEntryId(input: {
	currentBranch: readonly Pick<PiTreeEntry, "id">[];
	topLevelNodes: readonly Pick<PiTreeNode, "entry">[];
}): string | null {
	if (input.currentBranch.length > 0) {
		return input.currentBranch[0]?.id ?? null;
	}

	return input.topLevelNodes[0]?.entry.id ?? null;
}

/** @internal */
export function resolveRootEntryIdFromHandle(
	piHandle: Pick<PiTreeHandle, "getLeafId" | "getBranch" | "getTree">,
): string | null {
	const currentLeafId = piHandle.getLeafId();
	const currentBranch = piHandle.getBranch(currentLeafId ?? undefined);
	const topLevelNodes = piHandle.getTree();
	return resolveRootEntryId({ currentBranch, topLevelNodes });
}

function resolveContextAwareTurnStartSelection(input: {
	turnDef: Pick<LlmTurnDefinition<string>, "branchType" | "context" | "startFrom">;
	preTurnStartSelection?: ProcessTurnStartSelection | null;
	hasPreTurnTargetedInputs?: boolean;
}): ProcessTurnStartSelection {
	const authoredSelection = resolveProcessTurnStartSelection(input.turnDef);
	if (input.preTurnStartSelection) {
		return input.preTurnStartSelection;
	}
	if (input.hasPreTurnTargetedInputs) {
		return authoredSelection;
	}
	if (input.turnDef.context === "fresh" && input.turnDef.branchType === "primary") {
		return { kind: "session_root" };
	}
	if (
		input.turnDef.context === "fresh_seeded" &&
		input.turnDef.branchType === "primary" &&
		!input.turnDef.startFrom
	) {
		return { kind: "session_root" };
	}
	return authoredSelection;
}

/** @internal */
export function planTurnTreeExecution(input: {
	turnDef: Pick<
		LlmTurnDefinition<string>,
		"branchType" | "context" | "startFrom" | "restorePrimaryLeafAfterTurn"
	>;
	currentLeafId: string | null;
	rootEntryId: string | null;
	semanticEntryRefs?: ProcessSemanticEntryRefs | null;
	productRefs?: ProcessProductRefs | null;
	entryExists?: (entryId: string) => boolean;
	preTurnStartSelection?: ProcessTurnStartSelection | null;
	hasPreTurnTargetedInputs?: boolean;
}): TurnTreePlan {
	const startTarget = resolveProcessTurnStartTarget({
		selection: resolveContextAwareTurnStartSelection(input),
		branchType: input.turnDef.branchType,
		currentLeafId: input.currentLeafId,
		rootEntryId: input.rootEntryId,
		semanticEntryRefs: input.semanticEntryRefs,
		productRefs: input.productRefs,
		entryExists: input.entryExists,
	});

	return {
		pathType: input.turnDef.branchType,
		forkPiEntryId: startTarget.forkPiEntryId,
		savedPrimaryLeafId: input.currentLeafId,
		restorePrimaryLeafAfterTurn: resolveLlmTurnRestorePrimaryLeafAfterTurn(input.turnDef),
		startTarget: startTarget.startTarget,
	};
}

/** @internal */
export async function positionHandleForTurn(
	piHandle: Pick<PiTreeHandle, "branch" | "branchFromRoot">,
	plan: TurnTreePlan,
): Promise<void> {
	if (plan.startTarget.kind === "entry") {
		await piHandle.branch(plan.startTarget.entryId);
	} else if (plan.startTarget.kind === "root") {
		await piHandle.branchFromRoot();
	}
}

/** @internal */
export async function restoreHandleAfterTurn(
	piHandle: Pick<PiTreeHandle, "branch" | "branchFromRoot">,
	plan: TurnTreePlan,
): Promise<void> {
	if (!plan.restorePrimaryLeafAfterTurn) {
		return;
	}

	if (plan.savedPrimaryLeafId) {
		await piHandle.branch(plan.savedPrimaryLeafId);
		return;
	}

	await piHandle.branchFromRoot();
}

function readCurrentLeafMessage(piHandle: Pick<PiTreeHandle, "getLeafId" | "getEntry">): {
	leafId: string | null;
	parentId: string | null;
	role: string | null;
	content: string | null;
} {
	const leafId = piHandle.getLeafId();
	if (!leafId) {
		return { leafId: null, parentId: null, role: null, content: null };
	}
	const entry = piHandle.getEntry(leafId);
	const role = entry?.message?.role;
	const content = entry?.message?.content;
	return {
		leafId,
		parentId: entry?.parentId ?? null,
		role: typeof role === "string" && role.trim() !== "" ? role : null,
		content: typeof content === "string" && content.trim() !== "" ? content.trim() : null,
	};
}

/** @internal */
export async function prepareContinuationUserPrompt(input: {
	piHandle: PiTreeHandle;
	turnId: string;
	promptText: string;
}): Promise<string | null> {
	const normalizedPrompt = input.promptText.trim();
	if (normalizedPrompt === "") {
		throw new TurnExecutionError(
			input.turnId,
			"protocol_error",
			`Turn '${input.turnId}' cannot append an empty continuation prompt`,
		);
	}
	let currentLeaf = readCurrentLeafMessage(input.piHandle);
	if (!currentLeaf.leafId) {
		throw new TurnExecutionError(
			input.turnId,
			"infrastructure",
			`Turn '${input.turnId}' cannot append the continuation prompt because there is no active Pi leaf to continue from`,
		);
	}
	while (currentLeaf.role === "user") {
		if (currentLeaf.content === normalizedPrompt) return null;
		if (!currentLeaf.parentId) {
			throw new TurnExecutionError(
				input.turnId,
				"infrastructure",
				`Turn '${input.turnId}' cannot replace the saved continuation prompt at the root of the Pi tree`,
			);
		}
		await input.piHandle.branch(currentLeaf.parentId);
		currentLeaf = readCurrentLeafMessage(input.piHandle);
		if (!currentLeaf.leafId) {
			throw new TurnExecutionError(
				input.turnId,
				"infrastructure",
				`Turn '${input.turnId}' lost its continuation anchor while preparing a continuation prompt`,
			);
		}
	}
	return normalizedPrompt;
}

/** @internal */
export function resolveTurnContinuationState(input: {
	process: Pick<ProcessInstance, "selectedTurnId" | "metadata">;
	turnId: string;
	state: unknown;
}): {
	continueFromPiEntryId: string;
	continuePrompt: string;
	savedPrimaryLeafId: string | null;
} | null {
	if (input.process.selectedTurnId !== input.turnId) {
		return null;
	}
	const continuation = readTurnContinuationMetadata(input.process.metadata);
	if (!continuation) {
		return null;
	}
	return {
		continueFromPiEntryId: continuation.continueFromPiEntryId,
		continuePrompt: continuation.continuePrompt,
		savedPrimaryLeafId:
			continuation.savedPrimaryLeafEntryId ??
			readProcessSemanticEntryRefs(input.state)?.currentPrimaryPathLeaf?.entryId ??
			null,
	};
}

/** @internal */
export function shouldPreservePersistedLeafForActiveTurnResume(input: {
	processSnapshot: Pick<ProcessInstance, "selectedTurnId" | "currentExecution" | "metadata">;
	payload: Pick<WorkerStartPayload, "resume" | "turnStart">;
}): boolean {
	const { payload, processSnapshot } = input;
	return (
		payload.resume &&
		readNonEmptyString(processSnapshot.selectedTurnId) !== null &&
		processSnapshot.currentExecution?.kind === "worker_start" &&
		processSnapshot.currentExecution.id === payload.turnStart.id &&
		payload.turnStart.state.kind === "accepted" &&
		readNonEmptyString(payload.turnStart.state.turnRecordId) !== null &&
		readNonEmptyString(processSnapshot.metadata?.[CONTINUE_FROM_PI_ENTRY_ID_METADATA_KEY]) ===
			null &&
		readNonEmptyString(processSnapshot.metadata?.retryForkPiEntryId) === null
	);
}

type ResumeLeafEntryCandidate = {
	entryId: string;
	source: "continue" | "retry" | "state" | "payload";
};

function resolveResumeLeafEntryCandidates(
	processSnapshot: ProcessInstance,
	payload: WorkerStartPayload,
): ResumeLeafEntryCandidate[] {
	const semanticEntryRefs = parseProcessSemanticEntryRefsFromStateJson(processSnapshot.stateJson);
	const candidates: ResumeLeafEntryCandidate[] = [];
	for (const [source, entryId] of [
		[
			"continue",
			readNonEmptyString(processSnapshot.metadata?.[CONTINUE_FROM_PI_ENTRY_ID_METADATA_KEY]),
		],
		[
			"retry",
			typeof processSnapshot.metadata?.retryForkPiEntryId === "string"
				? processSnapshot.metadata.retryForkPiEntryId
				: null,
		],
		["state", payload.resume ? semanticEntryRefs.currentPrimaryPathLeaf?.entryId : null],
		["payload", payload.resume ? payload.resumeLeafEntryId : null],
	] as const) {
		if (entryId && !candidates.some((candidate) => candidate.entryId === entryId)) {
			candidates.push({ entryId, source });
		}
	}

	return candidates;
}

function requireResumeLeafEntry(
	candidate: ResumeLeafEntryCandidate,
	entryExists: boolean,
): boolean {
	if (entryExists) return true;
	const subject =
		candidate.source === "continue"
			? "Continuation Pi entry"
			: candidate.source === "retry"
				? "Retry fork Pi entry"
				: null;
	if (subject) {
		throw new Error(
			`${subject} '${candidate.entryId}' was requested but does not exist in the persisted instance tree`,
		);
	}
	return false;
}

function resolvePlanningRootEntryId(
	entriesById: ReadonlyMap<string, PiTreePlanningSnapshot["entries"][number]>,
	leafId: string | null,
): string | null {
	let current = leafId ? entriesById.get(leafId) : undefined;
	const visited = new Set<string>();
	while (current && !visited.has(current.id)) {
		visited.add(current.id);
		if (!current.parentId) return current.id;
		current = entriesById.get(current.parentId);
	}
	for (const entry of entriesById.values()) {
		if (entry.parentId === null) return entry.id;
	}
	return null;
}

/** @internal */
export async function prepareFreshLlmTurnStart(input: {
	payload: WorkerStartPayload;
	processSnapshot: ProcessInstance;
	resolvedWorkerProcess: ResolvedWorkerProcess | undefined;
	piFactory: PiTreeHandleFactory;
	sessionCwd: string;
	pendingInputs: readonly InputItem[];
}): Promise<PreparedTurnStart> {
	const turnId = input.payload.turnStart.turnId;
	const definition = input.resolvedWorkerProcess?.turns.get(turnId)?.definition;
	if (!definition || definition.kind !== "llm") {
		throw new Error(`Selected LLM turn '${turnId}' is unavailable during worker bootstrap`);
	}
	const snapshot = await input.piFactory.inspectPrimaryTree({
		treeFile: input.payload.treePaths.primaryTreeFile,
		sessionCwd: input.sessionCwd,
	});
	const entries = new Map(snapshot.entries.map((entry) => [entry.id, entry]));
	const continuation = input.payload.turnStart.continuation;
	if (continuation) {
		requireResumeLeafEntry(
			{ entryId: continuation.continueFromPiEntryId, source: "continue" },
			entries.has(continuation.continueFromPiEntryId),
		);
		return {
			pathType: definition.branchType,
			contextMode: definition.context,
			startTarget: { kind: "entry", entryId: continuation.continueFromPiEntryId },
			forkPiEntryId: continuation.continueFromPiEntryId,
		};
	}

	const resume = resolveResumeLeafEntryCandidates(input.processSnapshot, input.payload).find(
		(candidate) => requireResumeLeafEntry(candidate, entries.has(candidate.entryId)),
	);
	const currentLeafId = resume?.entryId ?? snapshot.currentLeafId;
	const target = input.pendingInputs.find((item) => item.target !== null)?.target;
	const plan = planTurnTreeExecution({
		turnDef: definition,
		currentLeafId,
		rootEntryId: resolvePlanningRootEntryId(entries, currentLeafId),
		semanticEntryRefs:
			readProcessSemanticEntryRefs(input.resolvedWorkerProcess?.state) ??
			parseProcessSemanticEntryRefsFromStateJson(input.processSnapshot.stateJson),
		productRefs: readProcessProductRefs(input.resolvedWorkerProcess?.state),
		entryExists: (entryId) => entries.has(entryId),
		preTurnStartSelection:
			target?.semanticRef === "currentPrimaryPathLeaf"
				? { kind: "semantic_ref", ref: "currentPrimaryPathLeaf" }
				: null,
		hasPreTurnTargetedInputs: Boolean(target),
	});
	return {
		pathType: plan.pathType,
		contextMode: definition.context,
		startTarget: plan.startTarget,
		forkPiEntryId: plan.forkPiEntryId,
	};
}

/** @internal */
export async function restorePrimaryPathLeaf(
	piHandle: PiTreeHandle,
	processSnapshot: ProcessInstance,
	payload: WorkerStartPayload,
): Promise<string[]> {
	if (shouldPreservePersistedLeafForActiveTurnResume({ processSnapshot, payload })) {
		return [];
	}
	const candidates = resolveResumeLeafEntryCandidates(processSnapshot, payload);
	for (const candidate of candidates) {
		if (!requireResumeLeafEntry(candidate, Boolean(piHandle.getEntry(candidate.entryId)))) continue;
		await piHandle.branch(candidate.entryId);
		return [];
	}
	return candidates.length > 0
		? [
				`Worker bootstrap could not restore any requested primary-path leaf candidates (${candidates.map((candidate) => `${candidate.source}:${candidate.entryId}`).join(", ")}). Continuing with the persisted instance-tree leaf.`,
			]
		: [];
}

/**
 * Empty-tree prepared starts mean "no conversational fork yet". Pi still appends
 * model/thinking bootstrap entries when activating a new session, so those alone
 * must not invalidate the receipt. @internal */
export function isPiTreeEmptyForPreparedEmptyPlan(
	piHandle: Pick<PiTreeHandle, "getTree">,
): boolean {
	const isBootstrapOnly = (node: PiTreeNode): boolean =>
		PI_SESSION_BOOTSTRAP_ENTRY_TYPES.has(node.entry.type) && node.children.every(isBootstrapOnly);
	return piHandle.getTree().every(isBootstrapOnly);
}

/**
 * Convert the bootstrap receipt into the executor plan without consulting the
 * current process state. The receipt is the pre-acceptance decision; runtime
 * may only verify that the retained tree still supports it. @internal */
export function resolveAcceptedTurnTreePlan(input: {
	preparedStart: PreparedTurnStart;
	turnDef: LlmTurnDefinition<string, unknown, unknown>;
	piHandle: PiTreeHandle;
	hasActiveTurnResume: boolean;
	continuationState: ReturnType<typeof resolveTurnContinuationState>;
	semanticEntryRefs: ProcessSemanticEntryRefs | null | undefined;
	currentLeafIdBeforePlan: string | null;
}): TurnTreePlan {
	const { preparedStart, turnDef, piHandle } = input;
	if (preparedStart.pathType !== turnDef.branchType) {
		throw new Error("Accepted tree plan path type no longer matches the selected turn");
	}
	if (preparedStart.contextMode !== turnDef.context) {
		throw new Error("Accepted tree plan context mode no longer matches the selected turn");
	}

	switch (preparedStart.startTarget.kind) {
		case "current_leaf":
			if (preparedStart.forkPiEntryId === null) {
				if (!input.hasActiveTurnResume && !isPiTreeEmptyForPreparedEmptyPlan(piHandle)) {
					throw new Error("Accepted empty-tree plan no longer has an empty Pi tree");
				}
			} else if (
				!piHandle
					.getBranch(piHandle.getLeafId() ?? undefined)
					.some((entry) => entry.id === preparedStart.forkPiEntryId)
			) {
				throw new Error("Pi tree leaf no longer matches the accepted tree plan");
			}
			break;
		case "entry":
			if (
				preparedStart.forkPiEntryId !== preparedStart.startTarget.entryId ||
				!piHandle.getEntry(preparedStart.startTarget.entryId)
			) {
				throw new Error("Pi tree entry no longer matches the accepted tree plan");
			}
			break;
		case "root":
			if (preparedStart.forkPiEntryId !== null) {
				throw new Error("Accepted root tree plan must not retain a fork entry");
			}
			break;
	}

	// Replacement workers continue the identified kickoff on its retained branch.
	// Keep the receipt unchanged for provenance and targeted input validation.
	const { hasActiveTurnResume, currentLeafIdBeforePlan, continuationState } = input;
	let savedPrimaryLeafId = currentLeafIdBeforePlan;
	if (hasActiveTurnResume) {
		const primary = input.semanticEntryRefs?.currentPrimaryPathLeaf?.entryId;
		if (preparedStart.pathType === "primary") savedPrimaryLeafId = null;
		else if (primary && piHandle.getEntry(primary)) savedPrimaryLeafId = primary;
	} else if (continuationState && preparedStart.pathType !== "primary") {
		savedPrimaryLeafId = continuationState.savedPrimaryLeafId;
	}
	return {
		pathType: preparedStart.pathType,
		forkPiEntryId:
			preparedStart.forkPiEntryId ?? (hasActiveTurnResume ? currentLeafIdBeforePlan : null),
		savedPrimaryLeafId,
		restorePrimaryLeafAfterTurn: resolveLlmTurnRestorePrimaryLeafAfterTurn(turnDef),
		startTarget: hasActiveTurnResume ? { kind: "current_leaf" } : preparedStart.startTarget,
	};
}
