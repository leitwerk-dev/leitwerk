import { describe, expect, it } from "vitest";
import {
	createModelAvailabilitySnapshot,
	createTestModelPolicy,
	createTestProcessInstance,
} from "../test-helpers/process-model-fixtures.js";
import { presentProcessModelPolicyFailure } from "./index.js";

describe("server process model policy projection", () => {
	it("projects the configured global default for launchers and existing processes", () => {
		const { policy } = createTestModelPolicy({ defaultProfileId: "second" });
		const process = createTestProcessInstance({
			selectedTurnModelProfileId: "first",
			selectedTurnModelSource: "catalog_default",
			selectedTurnModelKind: "inherited",
		});
		const availability = createModelAvailabilitySnapshot();
		const projection = policy.project({ kind: "process_configuration", process, availability });
		expect(projection.defaultModel).toMatchObject({
			effectiveModelProfileId: "second",
			source: "catalog_default",
		});
		expect(projection.turns).toContainEqual(
			expect.objectContaining({ effectiveModelProfileId: "second" }),
		);
		expect(projection.effectiveSelectedTurn).toMatchObject({ modelProfileId: "first" });
		expect(
			policy.project({
				kind: "launcher_preview",
				processId: "policy",
				modelConfig: {},
				availability,
			}).defaultModel,
		).toMatchObject({
			profile: { id: "second" },
			source: "catalog_default",
		});
	});
	it("projects wire DTO shapes directly for each request kind", () => {
		const { policy } = createTestModelPolicy();

		const profiles = policy.project({
			kind: "profile_options",
			target: { kind: "process_default" },
			processId: "policy",
			availability: createModelAvailabilitySnapshot(),
		});
		const schema = policy.project({ kind: "launcher_schema", processId: "policy" });

		expect(profiles[0]).toEqual({
			id: "first",
			label: "first — test/one",
			description: "Thinking disabled",
			labels: [],
			default: false,
			availability: "available",
			safeReason: "Model status has not been refreshed",
			checkedAt: null,
		});
		expect(schema).toMatchObject({
			availableProfiles: [{ id: "first" }, { id: "second" }],
			llmTurns: [{ turnId: "run", description: "run" }],
		});
		expect(schema).not.toHaveProperty("kind");
		expect(schema.availableProfiles[0]).toMatchObject({
			id: "first",
			label: "first — test/one",
			description: "Thinking disabled",
			safeReason: "Model status has not been refreshed",
		});
	});

	it("projects process configuration using the definition id rather than the instance id", () => {
		const { policy } = createTestModelPolicy();
		const projection = policy.project({
			kind: "process_configuration",
			process: createTestProcessInstance({
				id: "instance-id",
				processId: "policy",
				selectedTurnModelProfileId: "first",
				selectedTurnModelKind: "inherited",
				selectedTurnModelSource: "catalog_default",
			}),
			availability: createModelAvailabilitySnapshot(),
		});

		expect(projection.turns).toEqual([expect.objectContaining({ turnId: "run" })]);
		expect(projection.effectiveSelectedTurn).toMatchObject({
			turnId: "run",
			modelProfileId: "first",
		});
	});

	it("formats policy failures for callers", () => {
		const { policy } = createTestModelPolicy();
		const failure = policy.evaluate({
			kind: "runtime_selection",
			target: { kind: "process_default" },
			processId: "policy",
			selection: {
				modelProfileId: "missing",
				provenance: { kind: "explicit", source: "action_override" },
			},
			availability: createModelAvailabilitySnapshot(),
		});

		expect(failure).toMatchObject({
			ok: false,
			code: "unknown_model_profile",
			modelProfileId: "missing",
		});
		if (!failure.ok) {
			expect(presentProcessModelPolicyFailure(failure)).toBe("Unknown model profile 'missing'");
			expect(failure).not.toHaveProperty("summary");
		}
	});
});
