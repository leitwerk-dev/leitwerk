import { describe, expect, it } from "vitest";
import {
	createTestModelPolicy,
	createTestProcessInstance,
	createTestTurnStart,
} from "../test-helpers/process-model-fixtures.js";
import { createServerProcessModelPolicy } from "./index.js";

describe("server process model policy fingerprint", () => {
	it("ignores classification metadata, restriction ordering and catalog presentation order", () => {
		const process = createTestProcessInstance();
		const currentStart = createTestTurnStart();
		const fingerprint = (reverse: boolean) =>
			createTestModelPolicy({
				profiles: reverse
					? [
							{ id: "second", labels: ["premium"], default: true },
							{ id: "first", labels: ["economy", "coding", "coding"] },
						]
					: [{ id: "first", labels: ["coding", "economy"], default: true }, { id: "second" }],
				turnRequirements: {
					labels: { any_of: reverse ? ["coding", "writing"] : ["writing", "coding"] },
				},
			}).policy.fingerprint({ process, currentStart });
		expect(fingerprint(true)).toBe(fingerprint(false));
	});
	it("includes start identity and excludes only the prepared availability revision", () => {
		const { policy } = createTestModelPolicy({ profiles: [{ id: "first", model_id: "one" }] });
		const process = createTestProcessInstance({
			currentExecution: { kind: "worker_start", id: "s1" },
			planRevision: 1,
		});
		const start = createTestTurnStart();
		const original = policy.fingerprint({ process, currentStart: start });
		const revisionChanged = structuredClone(start);
		if (revisionChanged.state.kind !== "starting" || revisionChanged.state.start.kind !== "llm") {
			throw new Error("Expected a starting LLM fixture");
		}
		revisionChanged.state.start.availabilityRevision = 99;
		expect(policy.fingerprint({ process, currentStart: revisionChanged })).toBe(original);
		expect(policy.fingerprint({ process, currentStart: { ...start, id: "s2" } })).not.toBe(
			original,
		);
	});

	it("remains sensitive to nested prepared worker config named availabilityRevision", () => {
		const process = createTestProcessInstance({
			currentExecution: { kind: "worker_start", id: "s1" },
			planRevision: 1,
		});
		const { policy } = createTestModelPolicy();
		const fingerprint = (availabilityRevision: number) => {
			const start = createTestTurnStart();
			if (start.state.kind !== "starting" || start.state.start.kind !== "llm")
				throw new Error("Missing LLM fixture");
			start.state.start.providerWorkerConfig = {
				version: 1,
				value: { nested: { availabilityRevision } },
			};
			return policy.fingerprint({ process, currentStart: start });
		};
		expect(fingerprint(1)).not.toBe(fingerprint(2));
	});

	it("only invalidates adoption for inputs that affect this start", () => {
		const { config, graph, processActionRegistry } = createTestModelPolicy();
		if (!config.process_configs?.policy) throw new Error("Missing process fixture");
		const request = { process: createTestProcessInstance(), currentStart: createTestTurnStart() };
		const fingerprint = () =>
			createServerProcessModelPolicy({
				config,
				processGraphs: graph,
				processActionRegistry,
			}).fingerprint(request);
		const original = fingerprint();
		config.workers.log_worker_events_to_stdout = !config.workers.log_worker_events_to_stdout;
		config.pi.retry.max_retries++;
		config.pi.model_profiles[0].thinking_level = "high";
		config.pi.model_profiles[0].provider_options = { region: "other" };
		config.pi.model_profiles[1].model_id = "unrelated";
		config.process_configs.other = {
			turn_configs: {},
			pi: { system_prompt_template: "unrelated" },
		};
		expect(fingerprint()).toBe(original);
		config.workers.turn_max_duration = "3h";
		const changedTimeout = fingerprint();
		expect(changedTimeout).not.toBe(original);
		config.process_configs.policy.pi = { append_system_prompt_template: "new prompt" };
		const changedPrompt = fingerprint();
		expect(changedPrompt).not.toBe(changedTimeout);
		config.pi.model_profiles[0].model_id = "other";
		expect(fingerprint()).not.toBe(changedPrompt);
	});
});
