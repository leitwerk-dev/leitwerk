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
import type { ProcessBrowseResponseBody } from "@leitwerk-dev/protocol/http-contracts";
import {
	attentionGroup,
	type OverviewProcess,
	type ProcessOverviewStatusFilter,
} from "./db/process-instance-repo.js";
import {
	buildFutureExecutionListView,
	buildFutureExecutionSummaries,
	type FutureExecutionPresenterDeps,
} from "./future-execution-presenter.js";
import { getProcessDisplayName } from "./process-operator-attention.js";
import type { RouteDeps } from "./routes/process-route-helpers.js";

type OverviewDeps = FutureExecutionPresenterDeps &
	Pick<RouteDeps, "processActionRegistry" | "projects">;

export const PROCESS_OVERVIEW_SIDEBAR_LIMIT = 100;
export const PROCESS_BROWSE_MAX_PAGE_SIZE = 100;

function presentAttention(
	deps: OverviewDeps,
	process: OverviewProcess,
): ProcessOverviewItem["attention"] {
	const kind = process.attentionKind;
	if (!kind) return null;
	const turn =
		kind === "decision" && process.selectedTurnId
			? deps.processActionRegistry?.getTurnDefinition(process.processId, process.selectedTurnId)
			: undefined;
	const label = {
		question: "Answer question",
		tool_approval: "Review tool request",
		decision: turn?.description?.trim() || "Review decision",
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
		deps.processActionRegistry?.decisionTurns ?? [],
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

// Match SQLite's binary text order even for accented and mixed-case titles.
// Using localeCompare here can repeat or omit a row at a page boundary.
function compareText(left: string, right: string) {
	return Buffer.from(left).compare(Buffer.from(right));
}

export function buildProcessBrowse(
	deps: OverviewDeps,
	input: ProcessBrowseQuery,
): ProcessBrowseResponseBody {
	const limit = Math.min(
		PROCESS_BROWSE_MAX_PAGE_SIZE,
		Math.max(1, boundedNonNegativeInteger(input.limit, PROCESS_BROWSE_MAX_PAGE_SIZE)),
	);
	const offset = boundedNonNegativeInteger(input.offset, 0);
	const sortKey: ProcessBrowseSortKey =
		input.sortKey === "status" || input.sortKey === "title" ? input.sortKey : "timeline";
	const sortDirection: ProcessBrowseSortDirection = input.sortDirection === "asc" ? "asc" : "desc";
	const launcherMetadata = launcherBrowseMetadata(deps, input.query);
	const { query, processType } = input;
	const processFilter = { query, decisionTurns: deps.processActionRegistry?.decisionTurns ?? [] };
	const processCounts = deps.processes.countOverviewByStatus({ ...processFilter, processType });
	const status = input.status && Object.hasOwn(processCounts, input.status) ? input.status : "all";
	const futureFilter = { query, matchingLauncherIdsByTerm: launcherMetadata.matchingIdsByTerm };
	// The first offset + limit rows of each source suffice for the merged window.
	const window = { processType, status, limit: offset + limit, sortKey, sortDirection };
	const processWindow = deps.processes.listOverviewWindow({ ...processFilter, ...window });
	const futureExecutionWindow = deps.futureExecutions.listOverviewWindow({
		...futureFilter,
		...window,
		launcherFallbackTitles: launcherMetadata.fallbackTitles,
	});
	const page = [...processWindow, ...futureExecutionWindow]
		.sort((a, b) => {
			const primary =
				sortKey === "status" ? a.status - b.status : compareText(a[sortKey], b[sortKey]);
			return (
				(sortDirection === "desc" ? -primary : primary) ||
				compareText(a.title, b.title) ||
				compareText(a.value.id, b.value.id)
			);
		})
		.slice(offset, offset + limit);
	const processOverviewById = new Map(
		buildOverviewItems(
			deps,
			page.flatMap((row) => (row.kind === "process" ? [row.value] : [])),
		).map((item) => [item.instanceId, item]),
	);
	const items = page.map(({ kind, value, timeline: timelineAt }) => {
		if (kind === "future") {
			const summary = buildFutureExecutionListView(deps, value);
			if (!summary) throw new Error(`Missing overview for scheduled launch '${value.id}'`);
			return { kind, item: projectFutureExecutionOverview(summary), timelineAt };
		}
		const item = processOverviewById.get(value.id);
		if (!item) throw new Error(`Missing overview projection for process '${value.id}'`);
		return { kind, item, timelineAt };
	});
	const futureCount = (status: "all" | "needs_attention") =>
		deps.futureExecutions.countOverview({ ...futureFilter, processType, status });
	const all = futureCount("all");
	const blocked = futureCount("needs_attention");
	const statusCounts = {
		...processCounts,
		all: processCounts.all + all,
		scheduled: processCounts.scheduled + all - blocked,
		needs_attention: processCounts.needs_attention + blocked,
	};
	const total = statusCounts[status];
	const processTotal = processCounts[status];
	const processTypeCounts = new Map<string, number>();
	for (const row of [
		...deps.processes.listOverviewProcessTypes({ ...processFilter, status }),
		...deps.futureExecutions.listOverviewProcessTypes({ ...futureFilter, status }),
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
			futureExecutionTotal: total - processTotal,
			hasMore: offset + page.length < total,
		},
		facets: {
			statusCounts,
			processTypes: [...processTypeCounts.entries()].map(([value, count]) => ({
				value,
				label: getProcessDisplayName(deps, value) ?? value,
				count,
			})),
		},
	};
}
