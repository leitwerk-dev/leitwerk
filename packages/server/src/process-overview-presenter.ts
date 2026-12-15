import {
	buildProcessRowSlot,
	type FutureExecution,
	type ProcessInstance,
	type ProcessProject,
} from "@leitwerk-dev/domain";
import {
	extractInitialPromptPreviewFromParamsJson,
	type FutureExecutionOverviewItem,
	type ProcessOverviewItem,
	projectFutureExecutionOverview,
} from "@leitwerk-dev/protocol";
import {
	attentionGroup,
	type OverviewProcess,
	type ProcessOverviewStatusFilter,
} from "./db/process-instance-repo.js";
import type { DecisionTurn } from "./db/process-overview-attention.js";
import {
	buildFutureExecutionSummaries,
	type FutureExecutionPresenterDeps,
} from "./future-execution-presenter.js";
import { getProcessDisplayName } from "./process-operator-attention.js";
import type { RouteDeps } from "./routes/process-route-helpers.js";

type OverviewDeps = FutureExecutionPresenterDeps &
	Pick<RouteDeps, "processGraphs" | "processActionRegistry" | "projects">;

export const PROCESS_OVERVIEW_SIDEBAR_LIMIT = 100;
export const PROCESS_BROWSE_MAX_PAGE_SIZE = 100;

function operatorDecisions(deps: OverviewDeps): DecisionTurn[] {
	const turns: DecisionTurn[] = [];
	for (const process of deps.processGraphs.values()) {
		for (const [id, turn] of process.turns) {
			if (turn.definition.kind !== "human" || turn.definition.operatorAttention === "passive")
				continue;
			if (turn.humanView?.actions.some(({ actionId }) => process.server.actions.has(actionId))) {
				turns.push([process.id, id]);
			}
		}
	}
	return turns;
}

function presentAttention(
	deps: OverviewDeps,
	process: OverviewProcess,
): ProcessOverviewItem["attention"] {
	const kind = process.attentionKind;
	if (!kind) return null;
	const turn = process.selectedTurnId
		? deps.processGraphs.get(process.processId)?.turns.get(process.selectedTurnId)
		: undefined;
	const label = {
		question: "Answer question",
		tool_approval: "Review tool request",
		decision: turn?.definition.description?.trim() || "Review decision",
		error: "Resolve error",
		blocked_action: "Unblock scheduled action",
		scheduled_action: "Action scheduled",
		external_wait: "Waiting on others",
	}[kind];
	return { kind, group: attentionGroup[kind], label };
}

export function buildProcessOverviewItem(input: {
	process: ProcessInstance;
	attention: ProcessOverviewItem["attention"];
	projects: readonly ProcessProject[];
	processDisplayName: string | null;
}): ProcessOverviewItem {
	const row = buildProcessRowSlot(input.process, input.projects);
	return {
		...row,
		attention: input.attention,
		processDisplayName: input.processDisplayName,
		processTitle: input.process.title,
		initialPromptPreview: extractInitialPromptPreviewFromParamsJson(input.process.paramsJson),
		createdAt: input.process.createdAt,
		updatedAt: input.process.updatedAt,
		closedAt: input.process.closedAt ?? null,
	};
}

export function buildFutureExecutionOverviewItems(
	deps: FutureExecutionPresenterDeps,
	executions: readonly FutureExecution[],
): FutureExecutionOverviewItem[] {
	return buildFutureExecutionSummaries(deps, executions).map(projectFutureExecutionOverview);
}

function buildOverviewItems(deps: OverviewDeps, processes: readonly OverviewProcess[]) {
	const instanceIds = processes.map((process) => process.id);
	const projectsByInstanceId = Map.groupBy(
		deps.projects.listByInstances(instanceIds),
		(project) => project.instanceId,
	);
	return processes.map((process) =>
		buildProcessOverviewItem({
			process,
			attention: presentAttention(deps, process),
			projects: projectsByInstanceId.get(process.id) ?? [],
			processDisplayName: getProcessDisplayName(deps, process.processId),
		}),
	);
}

export function buildProcessesOverview(deps: OverviewDeps) {
	const processTotal = deps.processes.countCurrent();
	const processes = deps.processes.listCurrent(
		PROCESS_OVERVIEW_SIDEBAR_LIMIT,
		operatorDecisions(deps),
	);
	const futureExecutionPage = deps.futureExecutions.listOverviewPage({
		limit: PROCESS_OVERVIEW_SIDEBAR_LIMIT,
		offset: 0,
		status: "scheduled",
	});
	return {
		processes: buildOverviewItems(deps, processes),
		futureExecutions: buildFutureExecutionOverviewItems(deps, futureExecutionPage.items),
		truncated:
			processTotal > PROCESS_OVERVIEW_SIDEBAR_LIMIT ||
			futureExecutionPage.total > PROCESS_OVERVIEW_SIDEBAR_LIMIT,
	};
}

export type ProcessBrowseSortKey = "status" | "title" | "timeline";
export type ProcessBrowseSortDirection = "asc" | "desc";

export interface ProcessBrowseQuery {
	limit?: number;
	offset?: number;
	query?: string;
	processType?: string;
	status?: ProcessOverviewStatusFilter;
	sortKey?: ProcessBrowseSortKey;
	sortDirection?: ProcessBrowseSortDirection;
}

function boundedNonNegativeInteger(value: number | undefined, fallback: number): number {
	return Number.isSafeInteger(value) && (value ?? -1) >= 0 ? (value as number) : fallback;
}

function launcherBrowseMetadata(deps: OverviewDeps, query: string | undefined) {
	const launchers = deps.launcherService.listUiLaunchers();
	const terms = query?.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean) ?? [];
	return {
		matchingIdsByTerm: terms.map((term) =>
			launchers
				.filter((launcher) =>
					`${launcher.id} ${launcher.label} ${launcher.card.title ?? ""}`
						.toLocaleLowerCase()
						.includes(term),
				)
				.map((launcher) => launcher.id),
		),
		fallbackTitles: Object.fromEntries(
			launchers.map((launcher) => [launcher.id, launcher.card.title ?? launcher.label]),
		),
	};
}

function lifecycleStatusRank(status: ProcessInstance["lifecycleStatus"]): number {
	if (status === "waiting" || status === "error") return 0;
	if (status === "discovered" || status === "active") return 1;
	if (status === "completed") return 3;
	return 4;
}

function timestamp(value: string | null | undefined): number {
	const parsed = Date.parse(value ?? "");
	return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
}

export function buildProcessBrowse(deps: OverviewDeps, input: ProcessBrowseQuery) {
	const limit = Math.min(
		PROCESS_BROWSE_MAX_PAGE_SIZE,
		Math.max(1, boundedNonNegativeInteger(input.limit, PROCESS_BROWSE_MAX_PAGE_SIZE)),
	);
	const offset = boundedNonNegativeInteger(input.offset, 0);
	const sortKey: ProcessBrowseSortKey =
		input.sortKey === "status" || input.sortKey === "title" ? input.sortKey : "timeline";
	const sortDirection: ProcessBrowseSortDirection = input.sortDirection === "asc" ? "asc" : "desc";
	const launcherMetadata = launcherBrowseMetadata(deps, input.query);
	const decisionTurns = operatorDecisions(deps);
	const sharedQuery = {
		query: input.query,
		processType: input.processType,
		status: input.status ?? "all",
	};
	// The first offset + limit rows from each independently sorted source are
	// sufficient to construct that same window from their globally sorted merge.
	const windowLimit = offset + limit;
	const processWindow = deps.processes.listOverviewWindow({
		decisionTurns,
		...sharedQuery,
		limit: windowLimit,
		sortKey,
		sortDirection,
	});
	const futureExecutionWindow = deps.futureExecutions.listOverviewWindow({
		...sharedQuery,
		matchingLauncherIdsByTerm: launcherMetadata.matchingIdsByTerm,
		launcherFallbackTitles: launcherMetadata.fallbackTitles,
		limit: windowLimit,
		sortKey,
		sortDirection,
	});
	const futureOverviewWindow = buildFutureExecutionOverviewItems(deps, futureExecutionWindow);
	const unifiedWindow = [
		...processWindow.map((process) => ({
			kind: "process" as const,
			value: process,
			id: process.id,
			title: process.title ?? process.externalId ?? process.id,
			statusRank: lifecycleStatusRank(process.lifecycleStatus),
			timeline: timestamp(
				process.lifecycleStatus === "completed" || process.lifecycleStatus === "aborted"
					? (process.closedAt ?? process.updatedAt)
					: process.updatedAt,
			),
		})),
		...futureOverviewWindow.map((execution) => ({
			kind: "future" as const,
			value: execution,
			id: execution.id,
			title: execution.title,
			statusRank: 2,
			timeline: timestamp(execution.nextRunAt),
		})),
	].sort((a, b) => {
		let primary = 0;
		if (sortKey === "status") primary = a.statusRank - b.statusRank;
		if (sortKey === "title") primary = a.title.localeCompare(b.title);
		if (sortKey === "timeline") primary = a.timeline - b.timeline;
		if (sortDirection === "desc") primary = -primary;
		return primary || a.title.localeCompare(b.title) || a.id.localeCompare(b.id);
	});
	const page = unifiedWindow.slice(offset, offset + limit);
	const processOverviewById = new Map(
		buildOverviewItems(
			deps,
			page.flatMap((row) => (row.kind === "process" ? [row.value] : [])),
		).map((item) => [item.instanceId, item]),
	);
	const items = page.map((row) => {
		if (row.kind === "future") return { kind: "future" as const, item: row.value };
		const item = processOverviewById.get(row.id);
		if (!item) throw new Error(`Missing overview projection for process '${row.id}'`);
		return { kind: "process" as const, item };
	});
	const processCounts = deps.processes.countOverviewByStatus({
		query: input.query,
		processType: input.processType,
		decisionTurns,
	});
	const processTotal = Object.hasOwn(processCounts, sharedQuery.status)
		? processCounts[sharedQuery.status]
		: processCounts.all;
	const countFutureExecutions = (status: ProcessOverviewStatusFilter) =>
		deps.futureExecutions.countOverview({
			query: input.query,
			processType: input.processType,
			status,
			matchingLauncherIdsByTerm: launcherMetadata.matchingIdsByTerm,
		});
	const allFutureCount = countFutureExecutions("all");
	const blockedFutureCount = countFutureExecutions("needs_attention");
	const scheduledCount = allFutureCount - blockedFutureCount;
	const futureExecutionTotal =
		new Map<ProcessOverviewStatusFilter, number>([
			["all", allFutureCount],
			["scheduled", scheduledCount],
			["needs_attention", blockedFutureCount],
		]).get(sharedQuery.status) ?? 0;
	const total = processTotal + futureExecutionTotal;
	const processTypeCounts = new Map<string, number>();
	for (const row of [
		...deps.processes.listOverviewProcessTypes({
			query: input.query,
			status: sharedQuery.status,
			decisionTurns,
		}),
		...deps.futureExecutions.listOverviewProcessTypes({
			query: input.query,
			status: sharedQuery.status,
			matchingLauncherIdsByTerm: launcherMetadata.matchingIdsByTerm,
		}),
	]) {
		processTypeCounts.set(row.processId, (processTypeCounts.get(row.processId) ?? 0) + row.value);
	}
	return {
		items,
		pagination: {
			limit,
			offset,
			total,
			processTotal,
			futureExecutionTotal,
			hasMore: offset + page.length < total,
		},
		facets: {
			statusCounts: {
				...processCounts,
				all: processCounts.all + allFutureCount,
				scheduled: processCounts.scheduled + scheduledCount,
				needs_attention: processCounts.needs_attention + blockedFutureCount,
			},
			processTypes: [...processTypeCounts.entries()].map(([value, count]) => ({
				value,
				label: getProcessDisplayName(deps, value) ?? value,
				count,
			})),
		},
	};
}
