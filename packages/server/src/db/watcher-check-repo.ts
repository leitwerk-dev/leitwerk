import type { WatcherCheckSummary } from "@leitwerk-dev/protocol/http-contracts";
import { eq, isNotNull } from "drizzle-orm";
import type { LeitwerkDb } from "./database.js";
import { watcherChecks } from "./schema.js";

/** @internal */
export type WatcherCheckState = typeof watcherChecks.$inferSelect;

/** @internal */
export function completedWatcherCheckFields(state: WatcherCheckState, check: WatcherCheckSummary) {
	return {
		activeAt: null,
		recent: [check, ...state.recent.slice(0, 2)],
		lastSuccessfulAt: check.error === null ? check.finishedAt : state.lastSuccessfulAt,
	};
}

/** @internal */
export function createWatcherCheckRepo(db: LeitwerkDb) {
	const byKey = (key: string) => eq(watcherChecks.watcherKey, key);
	return {
		get(key: string) {
			return db.select().from(watcherChecks).where(byKey(key)).get();
		},
		listActive() {
			return db.select().from(watcherChecks).where(isNotNull(watcherChecks.activeAt)).all();
		},
		begin(key: string, activeAt: string) {
			db.insert(watcherChecks)
				.values({ watcherKey: key, activeAt, recent: [] })
				.onConflictDoUpdate({ target: watcherChecks.watcherKey, set: { activeAt } })
				.run();
		},
		started(state: WatcherCheckState, createdAt: string) {
			if (state.lastStartedAt === null || createdAt > state.lastStartedAt)
				db.update(watcherChecks)
					.set({ lastStartedAt: createdAt })
					.where(byKey(state.watcherKey))
					.run();
		},
		finish(state: WatcherCheckState, check: WatcherCheckSummary) {
			db.update(watcherChecks)
				.set(completedWatcherCheckFields(state, check))
				.where(byKey(state.watcherKey))
				.run();
		},
	};
}
