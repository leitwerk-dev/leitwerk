import type { ScheduleConfigInput } from "@leitwerk-dev/protocol/http-contracts";
import type { ScheduleDateTime } from "./launcher-schedule.js";

/** Raw editor values, including partial dates and overrides for disabled steps. @internal */
interface LauncherDraft {
	title: string;
	fields: Record<string, string | boolean>;
	skillIds: string[];
	defaultModelProfileId: string;
	turnModelProfileIds: Record<string, string>;
	scheduleMode: ScheduleConfigInput["mode"];
	scheduledAt: ScheduleDateTime;
	cronExpression: string;
}

/** Owned by the signed-in shell. Drafts never go into browser storage. @internal */
export type LauncherDrafts = Map<string, LauncherDraft>;
