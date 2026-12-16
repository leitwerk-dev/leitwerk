import type { ScheduleConfigInput } from "@leitwerk-dev/protocol/http-contracts";
import { SvelteMap } from "svelte/reactivity";
import type { ScheduleDateTime } from "./launcher-schedule.js";
import type { LauncherSelections } from "./launcher-selections.js";

/** Raw editor values, including partial dates and overrides for disabled steps. @internal */
interface LauncherDraft {
	title: string;
	fields: Record<string, string | boolean>;
	selections: LauncherSelections;
	skillIds: string[];
	defaultModelProfileId: string;
	turnModelProfileIds: Record<string, string>;
	scheduleMode: ScheduleConfigInput["mode"];
	scheduledAt: ScheduleDateTime;
	cronExpression: string;
}

/** Owned by the signed-in shell. A delayed acceptance can update the open gallery. @internal */
export function createLauncherDrafts() {
	return new SvelteMap<string, LauncherDraft>();
}

/** @internal */
export type LauncherDrafts = ReturnType<typeof createLauncherDrafts>;
