import { describe, expect, it, vi } from "vitest";
import {
	createInMemoryExternalWriteLog,
	createTestServerSetupCapability,
} from "./server-extension-test-harness.js";

describe("server extension test harness helpers", () => {
	it("tracks external-write dedup keys in memory", () => {
		const log = createInMemoryExternalWriteLog();
		expect(log.hasDedupKey("abc")).toBe(false);
		log.record({ dedupKey: "abc" });
		expect(log.hasDedupKey("abc")).toBe(true);
		expect([...log.getDedupKeys()]).toEqual(["abc"]);
	});

	it("creates overridable server-setup capabilities", async () => {
		const startProcess = vi.fn(async () => ({ ok: true, process: null }));
		const setup = createTestServerSetupCapability({
			serverBaseUrl: "https://custom.example",
			commands: { startProcess },
		});

		expect(setup.serverBaseUrl).toBe("https://custom.example");
		await setup.commands.startProcess("agt_1", "generate_plan");
		expect(startProcess).toHaveBeenCalledWith("agt_1", "generate_plan");
		expect(setup.commands.abortProcess).toBeTypeOf("function");
	});
});
