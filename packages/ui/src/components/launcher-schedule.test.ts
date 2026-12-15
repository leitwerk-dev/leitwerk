import { describe, expect, it } from "vitest";
import {
	localScheduleDateTime,
	prefillScheduleDateTime,
	scheduleDateTimeToIso,
} from "./launcher-schedule.js";

describe("launcher schedule helpers", () => {
	it("round-trips local date and 24-hour time parts", () => {
		const original = new Date(2026, 3, 24, 18, 45);
		const parts = { date: "2026-04-24", hour: "18", minute: "45" };
		expect(localScheduleDateTime(original.toISOString())).toMatchObject(parts);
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

	it("preserves the original instant until a clock field changes", () => {
		const runAt = "2027-10-31T01:30:52.123Z";
		const parts = localScheduleDateTime(runAt);
		expect(scheduleDateTimeToIso(parts)).toBe(runAt);
		const changed = scheduleDateTimeToIso({ ...parts, minute: "31" });
		expect(changed).not.toBe(runAt);
		expect(changed).toMatch(/:00[.]000Z$/);
	});

	it("preserves partial drafts when switching back to a later start", () => {
		const partial = { date: "", hour: "18", minute: "" };
		expect(prefillScheduleDateTime(partial)).toEqual(partial);
	});
});
