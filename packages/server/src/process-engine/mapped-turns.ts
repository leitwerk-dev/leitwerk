import type {
	MappedItem,
	MappedTurnItemRef,
	ProcessInstance,
	ProcessProject,
	TurnOutcomePayload,
} from "@leitwerk-dev/domain";
import {
	collectMappedResults,
	freezeMappedItems,
	type MappedLlmTurnSpec,
	type MappedTurnIteration,
	type MappedTurnServerContext,
	SafeOutcomePlanningError,
	yieldMappedItemResult,
} from "@leitwerk-dev/process-sdk";
import { generateId } from "../db/repo-helpers.js";
import type { RepositoryBundle } from "../db/repositories.js";
import type { ProcessActionRegistry } from "../process-action-registry.js";
import type { ProcessGraphRegistry } from "../process-graph.js";
import { type RejectedDecision, reject } from "./decision.js";
import type { DecisionMetadata, Mutation } from "./mutation.js";
import { applyTransition, reserveSelectedTurnStart } from "./transitions.js";
import { deferTurnWaitStarts } from "./turn-wait-state.js";

type MappedRunRepo = RepositoryBundle["mappedRuns"];
type Registry = Pick<ProcessActionRegistry, "getTurnDefinition" | "resolveContextData">;

/** Bounds consecutive empty mapped turns routed within one decision. */
const MAX_EMPTY_MAPPED_ENTRIES = 16;

/** @internal */
export function getMappedTurnSpec(
	registry: Pick<ProcessActionRegistry, "getTurnDefinition"> | undefined,
	processId: string,
	turnId: string | null,
): MappedLlmTurnSpec | undefined {
	if (!registry || !turnId) return undefined;
	const turn = registry.getTurnDefinition(processId, turnId);
	return turn?.kind === "llm" ? turn.forEach : undefined;
}

export function mappedIteration(
	runId: string,
	itemCount: number,
	item: Pick<MappedItem, "itemIndex" | "itemKey" | "label" | "itemJson">,
): MappedTurnIteration {
	return {
		runId,
		itemCount,
		itemKey: item.itemKey,
		itemIndex: item.itemIndex,
		itemLabel: item.label,
		item: JSON.parse(item.itemJson),
	};
}

function planningFailure(error: unknown, code: string): RejectedDecision {
	if (error instanceof SafeOutcomePlanningError) return reject(error.code, error.message);
	throw error instanceof Error ? error : new Error(`${code}: ${String(error)}`);
}

function serverContext(
	registry: Registry,
	process: ProcessInstance,
	projects: readonly ProcessProject[],
): MappedTurnServerContext {
	const { params, state } = registry.resolveContextData(process.processId, process);
	return { process, projects, params, state };
}

async function collectAndRoute(input: {
	processGraphs: ProcessGraphRegistry;
	mutation: Mutation;
	ctx: MappedTurnServerContext;
	spec: MappedLlmTurnSpec;
	turnId: string;
	runId: string;
	resultJsons: readonly string[];
}): Promise<RejectedDecision | undefined> {
	let collected: Awaited<ReturnType<typeof collectMappedResults>>;
	try {
		collected = await collectMappedResults({
			turnId: input.turnId,
			spec: input.spec,
			ctx: input.ctx,
			resultJsons: input.resultJsons,
		});
	} catch (error) {
		return planningFailure(error, "mapped_collect_failed");
	}
	const failure = applyTransition(input.mutation, input.processGraphs, {
		turnId: collected.route.nextTurnId ?? null,
		...(collected.route.lifecycleStatus
			? { lifecycleStatus: collected.route.lifecycleStatus }
			: {}),
		trigger: collected.route.trigger,
		state: collected.state,
	});
	if (failure) return failure;
	input.mutation.event({
		eventType: "mapped_run_collected",
		level: "info",
		message: `Collected ${input.resultJsons.length} result(s) for ${input.turnId}`,
		data: {
			runId: input.runId,
			turnId: input.turnId,
			itemCount: input.resultJsons.length,
			trigger: collected.route.trigger,
		},
	});
}

/**
 * Freezes items for every newly selected mapped turn before model
 * preflight. A non-empty run reserves only its first item; an empty run collects
 * and routes immediately. Leaving a mapped turn by any other route aborts its run.
 * @internal
 */
export async function planMappedTurnEntries(input: {
	processGraphs: ProcessGraphRegistry;
	registry: Registry | undefined;
	mappedRuns: MappedRunRepo | undefined;
	projects: Pick<RepositoryBundle["projects"], "listByInstance">;
	mutation: Mutation;
	metadata?: DecisionMetadata;
}): Promise<RejectedDecision | undefined> {
	const { mutation, registry, processGraphs, mappedRuns } = input;
	const instanceId = mutation.before.id;
	const active =
		mutation.mappedResultJson === undefined ? mappedRuns?.getActiveByInstance(instanceId) : null;
	for (let entry = 0; ; entry++) {
		// An empty mapped run may route straight into another gated turn.
		deferTurnWaitStarts(processGraphs, mutation, input.metadata);
		const { process, start } = mutation;
		const spec =
			start?.turnType === "llm" &&
			start.startKind === "selected_turn" &&
			!start.iteration &&
			start.turnId === process.selectedTurnId
				? getMappedTurnSpec(registry, process.processId, start.turnId)
				: undefined;
		if (
			entry === 0 &&
			active &&
			(spec ||
				process.selectedTurnId !== active.turnId ||
				process.lifecycleStatus === "completed" ||
				process.lifecycleStatus === "aborted")
		) {
			mutation.write(({ repos }) => {
				repos.mappedRuns.abortActiveByInstance(instanceId);
			});
		}
		if (!start || !spec || !registry) return;
		if (entry === MAX_EMPTY_MAPPED_ENTRIES)
			return reject("mapped_turn_loop", "Too many consecutive empty mapped turns");
		if (!mappedRuns)
			return reject("mapped_runs_unavailable", "Mapped turn storage is not available");

		const turnId = start.turnId;
		let ctx = serverContext(registry, process, input.projects.listByInstance(instanceId));
		let frozen: ReturnType<typeof freezeMappedItems>;
		try {
			frozen = freezeMappedItems(turnId, spec, ctx);
		} catch (error) {
			return planningFailure(error, "invalid_mapped_items");
		}
		const runId = generateId("mlr");

		const { items } = frozen;
		mutation.write(({ repos }) => {
			repos.mappedRuns.create({
				id: runId,
				instanceId,
				turnId,
				status: items.length ? "active" : "completed",
				items,
			});
		});
		mutation.event({
			eventType: "mapped_run_started",
			level: "info",
			message: `Froze ${items.length} item(s) for ${turnId}`,
			data: { runId, turnId, itemCount: items.length },
		});
		if (frozen.state !== undefined) {
			mutation.patch.stateJson = JSON.stringify(frozen.state);
			ctx = { ...ctx, state: frozen.state };
		}

		const first = items[0];
		if (first) {
			start.iteration = { runId, itemKey: first.itemKey, itemIndex: 0 };
			mutation.mappedItem = mappedIteration(runId, items.length, first);
			return;
		}
		mutation.start = undefined;
		const failure = await collectAndRoute({
			mutation,
			processGraphs,
			ctx,
			spec,
			turnId,
			runId,
			resultJsons: [],
		});
		if (failure) return failure;
	}
}

/**
 * Records one item's validated result. Reserves the next item's start, or,
 * after the last item, collects all results in order and applies the single
 * collection route.
 * @internal
 */
export async function applyMappedItemOutcome(input: {
	processGraphs: ProcessGraphRegistry;
	registry: Registry;
	mappedRuns: MappedRunRepo | undefined;
	mutation: Mutation;
	projects: readonly ProcessProject[];
	payload: TurnOutcomePayload;
	spec: MappedLlmTurnSpec;
	iteration: MappedTurnItemRef | null | undefined;
	prepared?: unknown;
}): Promise<RejectedDecision | undefined> {
	const { payload, iteration, mutation } = input;
	if (!input.mappedRuns) {
		return reject("mapped_runs_unavailable", "Mapped turn storage is not available");
	}
	if (!iteration) {
		return reject("mapped_item_missing", `Turn '${payload.turnId}' has no active mapped item`);
	}
	const run = input.mappedRuns.getById(iteration.runId);
	const item = input.mappedRuns.getItem(iteration.runId, iteration.itemIndex);
	if (
		!run ||
		!item ||
		run.status !== "active" ||
		run.turnId !== payload.turnId ||
		run.nextIndex !== iteration.itemIndex ||
		item.itemKey !== iteration.itemKey ||
		item.status !== "pending"
	) {
		return reject(
			"stale_mapped_item",
			`Mapped item '${iteration.itemKey}' is no longer the current item of '${payload.turnId}'`,
		);
	}
	const ctx = serverContext(input.registry, mutation.process, input.projects);
	let resultJson: string;
	try {
		resultJson = await yieldMappedItemResult({
			turnId: payload.turnId,
			spec: input.spec,
			ctx,
			iteration: mappedIteration(run.id, run.itemCount, item),
			event: {
				turnRecordId: payload.turnRecordId,
				turnId: payload.turnId,
				outcome: payload.outcome,
				params: payload.params ?? {},
				turnResultMarkdown: payload.turnResultMarkdown ?? null,
				...(input.prepared !== undefined ? { prepared: input.prepared } : {}),
			},
		});
	} catch (error) {
		return planningFailure(error, "invalid_mapped_result");
	}
	mutation.mappedResultJson = resultJson;
	mutation.write(({ repos }) => {
		repos.mappedRuns.completeItem({
			runId: run.id,
			itemIndex: item.itemIndex,
			outcome: payload.outcome,
			resultJson,
			turnRecordId: payload.turnRecordId,
		});
	});
	const nextIndex = item.itemIndex + 1;
	if (nextIndex < run.itemCount) {
		const next = input.mappedRuns.getItem(run.id, nextIndex);
		if (!next) return reject("stale_mapped_item", `Mapped run '${run.id}' lost item ${nextIndex}`);
		reserveSelectedTurnStart(mutation, payload.turnId, "llm", {
			runId: run.id,
			itemKey: next.itemKey,
			itemIndex: nextIndex,
		});
		mutation.worker = undefined;
		return;
	}
	const resultJsons = input.mappedRuns
		.listItems(run.id)
		.map((stored) => (stored.itemIndex === item.itemIndex ? resultJson : stored.resultJson));
	if (!resultJsons.every((json) => json !== null)) {
		return reject("stale_mapped_item", `Mapped run '${run.id}' is missing item results`);
	}
	return collectAndRoute({
		processGraphs: input.processGraphs,
		mutation,
		ctx,
		spec: input.spec,
		turnId: payload.turnId,
		runId: run.id,
		resultJsons,
	});
}
