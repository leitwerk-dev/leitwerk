import { describe, expect, it } from "vitest";
import {
	buildLauncherScheduleHourOptions,
	buildLauncherScheduleMinuteOptions,
	localScheduleDateTime,
	prefillScheduleDateTime,
	scheduleDateTimeToIso,
} from "./launcher-schedule.js";

describe("launcher schedule helpers", () => {
	it("round-trips local date and 24-hour time parts", () => {
		const original = new Date(2026, 3, 24, 18, 45);
		const parts = { date: "2026-04-24", hour: "18", minute: "45" };
		expect(localScheduleDateTime(original)).toEqual(parts);
		expect(scheduleDateTimeToIso(parts)).toBe(original.toISOString());
	});

	it("returns null when the date, hour or minute is missing", () => {
		expect(scheduleDateTimeToIso({ date: "2026-04-24", hour: "", minute: "45" })).toBeNull();
		expect(scheduleDateTimeToIso({ date: "2026-04-24", hour: "18", minute: "" })).toBeNull();
		expect(scheduleDateTimeToIso({ date: "", hour: "18", minute: "45" })).toBeNull();
	});

	it("rejects invalid calendar dates and 24-hour times", () => {
		expect(scheduleDateTimeToIso({ date: "2026-02-31", hour: "18", minute: "45" })).toBeNull();
		expect(scheduleDateTimeToIso({ date: "2026-04-24", hour: "24", minute: "00" })).toBeNull();
		expect(scheduleDateTimeToIso({ date: "2026-04-24", hour: "18", minute: "60" })).toBeNull();
		expect(scheduleDateTimeToIso({ date: "2026-04-24", hour: "bad", minute: "45" })).toBeNull();
	});

	it("builds explicit 24-hour hour and minute options for the custom picker", () => {
		const hours = buildLauncherScheduleHourOptions();
		const minutes = buildLauncherScheduleMinuteOptions(15);

		expect(hours).toHaveLength(24);
		expect(hours[0]).toEqual({ value: "00", label: "00" });
		expect(hours[23]).toEqual({ value: "23", label: "23" });
		expect(minutes).toEqual([
			{ value: "00", label: "00" },
			{ value: "15", label: "15" },
			{ value: "30", label: "30" },
			{ value: "45", label: "45" },
		]);
	});

	it("preserves partial drafts when switching back to a later start", () => {
		const partial = { date: "", hour: "18", minute: "" };
		expect(prefillScheduleDateTime(partial)).toEqual(partial);
	});

	it("rejects unsupported minute step sizes", () => {
		expect(() => buildLauncherScheduleMinuteOptions(7)).toThrowError(/stepMinutes/);
	});
});
