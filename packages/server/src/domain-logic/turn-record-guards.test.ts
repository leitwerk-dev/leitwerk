import { describe, expect, it } from "vitest";
import { validateTurnCorrelation } from "../process-engine/decision.js";

describe("turn record correlation", () => {
	it("requires an ID for outcomes", () => {
		expect(validateTurnCorrelation("outcome", "", "current")?.code).toBe("missing_turn_record_id");
	});

	it.each(["outcome", "failure"] as const)("checks the accepted turn for every %s", (kind) => {
		expect(validateTurnCorrelation(kind, "stale", "current")?.code).toBe("stale_turn_record");
		expect(validateTurnCorrelation(kind, "stale", null)?.code).toBe("stale_turn_record");
		expect(validateTurnCorrelation(kind, "current", "current")).toBeNull();
	});
});
