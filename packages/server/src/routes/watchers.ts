import type { InstanceTurnConfigInput } from "@leitwerk-dev/domain";
import type {
	WatcherLaunchModelSummary,
	WatcherSummary,
	WatchersResponseBody,
} from "@leitwerk-dev/protocol/http-contracts";
import type { FastifyInstance } from "fastify";
import type {
	ProcessWatcherServiceLike,
	RegisteredProcessWatcherLike,
} from "../process-watcher-registry.js";
import type { createWatcherCheckService } from "../watcher-check-service.js";

/** @internal */
export interface WatcherRouteDeps {
	/** @internal */
	processWatchers?: ProcessWatcherServiceLike;
	/** @internal */
	watcherChecks: Pick<ReturnType<typeof createWatcherCheckService>, "view">;
}

function summarizeLaunchModelConfig(
	modelConfig: RegisteredProcessWatcherLike["launchModelConfig"],
): WatcherLaunchModelSummary {
	const isTurnConfigEntry = (
		entry: [string, unknown],
	): entry is [string, InstanceTurnConfigInput] => {
		const value = entry[1];
		return (
			typeof value === "object" &&
			value !== null &&
			"modelProfileId" in value &&
			typeof value.modelProfileId === "string"
		);
	};
	return {
		defaultModelProfileId: modelConfig.defaultModelProfileId ?? null,
		turnConfigs: Object.entries(modelConfig.turnConfigs ?? {})
			.filter(isTurnConfigEntry)
			.map(([turnId, turnConfig]) => ({
				turnId,
				modelProfileId: turnConfig.modelProfileId ?? null,
			}))
			.sort((a, b) => a.turnId.localeCompare(b.turnId)),
	};
}

function buildWatcherSummary(
	watcher: RegisteredProcessWatcherLike,
	deps: WatcherRouteDeps,
): WatcherSummary {
	const launchModel = summarizeLaunchModelConfig(watcher.launchModelConfig);
	const { presentation, ...telemetry } = deps.watcherChecks.view(watcher);
	return {
		...telemetry,
		processId: watcher.processId,
		processDisplayName: watcher.processDisplayName,
		watcherId: watcher.watcherId,
		label: watcher.watcherLabel,
		description: watcher.watcherDescription,
		sourceId: watcher.sourceId,
		sourceLabel: watcher.sourceLabel,
		enabled: watcher.enabled,
		configPath: watcher.configPath,
		launchModel,
		targetSummary: presentation.targetSummary,
		pollInterval: presentation.pollInterval ?? null,
		details: [...(presentation.details ?? [])],
	};
}

/** @internal */
export function registerWatcherRoutes(app: FastifyInstance, deps: WatcherRouteDeps): void {
	app.get("/api/watchers", async (_request, reply) => {
		reply.header("Cache-Control", "no-store");
		const watchers = deps.processWatchers?.listAll() ?? [];
		const body = {
			watchers: watchers.map((watcher) => buildWatcherSummary(watcher, deps)),
		} satisfies WatchersResponseBody;
		return body;
	});
}
