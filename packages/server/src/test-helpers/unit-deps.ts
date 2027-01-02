import type { ProcessTurnRecord } from "@leitwerk-dev/domain";
import { getDefaultConfig } from "../config/config-loader.js";
import { createDatabase, createInMemoryDatabase, type LeitwerkDb } from "../db/database.js";
import { createAllRepos, type RepositoryBundle } from "../db/repositories.js";
import type { ModelStatusCacheSnapshot } from "../model-providers/model-status-cache.js";
import {
	createServerProcessModelPolicy,
	type ServerProcessModelPolicy,
} from "../process-model-policy/index.js";
import { type Broadcaster, createBroadcaster } from "../ws/broadcast.js";
import { type AcceptedWorkerTurnInput, createAcceptedWorkerTurn } from "./accepted-turn-start.js";
import { createDefaultTestProcessGraphRegistry } from "./process-fixtures.js";

/** @internal */
export interface TestDeps extends RepositoryBundle {
	/** Seed worker history or an accepted running turn. Set current for a failed recovery target. @internal */
	seedAcceptedTurn(input: AcceptedWorkerTurnInput & { current?: boolean }): ProcessTurnRecord;
	/** @internal */
	db: LeitwerkDb;
	/** @internal */
	broadcaster: Broadcaster;
	/** @internal */
	processModelPolicy: ServerProcessModelPolicy;
	/** @internal */
	getModelAvailabilitySnapshot: () => ModelStatusCacheSnapshot;
}

/** Select a turn-start fixture without creating a turn record or attempt. */
export function createSelectedTurnStart(
	deps: TestDeps,
	input: Omit<
		Parameters<TestDeps["turnStarts"]["create"]>[0],
		"startKind" | "recoveryTurnRecordId" | "continuation"
	>,
) {
	const record = deps.turnStarts.create({
		...input,
		startKind: "selected_turn",
		recoveryTurnRecordId: null,
		continuation: null,
	});
	deps.processes.update(input.instanceId, {
		currentExecution: { kind: "worker_start", id: record.id },
	});
	return record;
}

/** @internal */
export function createTestDeps(
	options: {
		/** @internal */
		sqlitePath?: string;
		/** @internal */
		config?: ReturnType<typeof getDefaultConfig>;
	} = {},
): TestDeps {
	const db = options.sqlitePath
		? createDatabase({ sqlitePath: options.sqlitePath, enableWAL: false })
		: createInMemoryDatabase();
	const repos = createAllRepos(db);
	const config = options.config ?? getDefaultConfig();
	const processModelPolicy = createServerProcessModelPolicy({
		config,
		processGraphs: createDefaultTestProcessGraphRegistry(),
		processActionRegistry: { getTurnDefinition: () => undefined },
	});
	const getModelAvailabilitySnapshot = (): ModelStatusCacheSnapshot => ({
		revision: 1,
		capturedAt: new Date().toISOString(),
		availabilityTransitions: [],
		profiles: config.pi.model_profiles.map((profile) => ({
			profileId: profile.id,
			providerId: profile.provider,
			modelId: profile.model_id,
			availability: "available",
			checkedAt: new Date().toISOString(),
			expiresAt: new Date(Date.now() + 60_000).toISOString(),
		})),
	});
	return {
		db,
		...repos,
		seedAcceptedTurn({ current, ...input }) {
			return createAcceptedWorkerTurn({ deps: repos }, input, { current });
		},
		broadcaster: createBroadcaster(),
		processModelPolicy,
		getModelAvailabilitySnapshot,
	};
}
