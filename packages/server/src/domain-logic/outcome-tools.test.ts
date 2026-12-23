import { describe, expect, it } from "vitest";
import { createDefaultTestProcessGraphRegistry } from "../test-helpers/process-fixtures.js";
import { createTestLlmTurn } from "../test-helpers/turn-fixtures.js";
import { validateChangedProjects, validateTurnOutcome } from "./outcome-tools.js";

const registry = createDefaultTestProcessGraphRegistry();

function getTurnDefinition(turnId: string) {
	return registry.get("ticket_issue_process")?.turns.get(turnId)?.definition;
}

describe("turn-outcomes", () => {
	describe("validateChangedProjects", () => {
		it("skips validation when known project keys are unavailable", () => {
			expect(validateChangedProjects(["svc-a", "missing"], undefined)).toBeNull();
		});
	});

	describe("validateTurnOutcome", () => {
		it("returns null for a valid generate_plan payload", () => {
			expect(
				validateTurnOutcome(
					{
						instanceId: "agent-1",
						turnRecordId: "trn_plan_1",
						turnId: "generate_plan",
						outcome: "plan_saved",
						params: {
							summary: "Initial plan",
							acceptanceCriteria: ["Do the thing"],
							planMarkdown: "## Plan\n\nSteps.",
						},
					},
					getTurnDefinition("generate_plan"),
				),
			).toBeNull();
		});

		it.each([
			["string", "text", 1, "a string", "strings"],
			["number", 1.5, Infinity, "a finite number", "finite numbers"],
			["boolean", false, 0, "a boolean", "booleans"],
			["object", { key: "value" }, [], "an object", "objects"],
		] as const)("validates %s scalars and array items", (type, valid, invalid) => {
			for (const array of [false, true]) {
				const turn = createTestLlmTurn("validate", {
					done: {
						description: "Done",
						parameters: {
							value: { type: array ? "array" : type, items: { type }, description: "Value" },
						},
					},
				});
				const payload = {
					instanceId: "agent",
					turnRecordId: "turn",
					turnId: "validate",
					outcome: "done",
				};
				const validate = (value: unknown) =>
					validateTurnOutcome({ ...payload, params: { value: array ? [value] : value } }, turn);
				expect(validate(valid)).toBeNull();
				expect(validate(invalid)).toEqual({
					ok: false,
					code: "invalid_value",
					message: `validate.done: value${array ? "[0]" : ""}: expected ${type === "number" ? "a finite number" : type === "object" ? "an object" : type}`,
				});
			}
		});

		it("validates array items against the declared item schema", () => {
			const metricsTurn = createTestLlmTurn("record_metrics", {
				metrics_recorded: {
					description: "metrics recorded",
					parameters: {
						scores: {
							type: "array",
							description: "Numeric scores",
							items: { type: "number" },
							required: true,
							minItems: 1,
						},
					},
				},
			});

			expect(
				validateTurnOutcome(
					{
						instanceId: "agent-1",
						turnRecordId: "trn_metrics_1",
						turnId: "record_metrics",
						outcome: "metrics_recorded",
						params: { scores: [1, 2.5] },
					},
					metricsTurn,
				),
			).toBeNull();

			const invalid = validateTurnOutcome(
				{
					instanceId: "agent-1",
					turnRecordId: "trn_metrics_2",
					turnId: "record_metrics",
					outcome: "metrics_recorded",
					params: { scores: [1, "two"] },
				},
				metricsTurn,
			);
			expect(invalid?.code).toBe("invalid_scores");
		});

		it("validates required fields and rejects undeclared fields in object-array items", () => {
			const candidateTurn = createTestLlmTurn("find_candidates", {
				candidates_ready: {
					description: "Candidates ready",
					parameters: {
						candidates: {
							type: "array",
							description: "Candidates",
							required: true,
							minItems: 1,
							items: {
								type: "object",
								properties: {
									pattern: { type: "string" },
									evidenceRefs: {
										type: "array",
										minItems: 1,
										items: { type: "string" },
									},
								},
								required: ["pattern", "evidenceRefs"],
								additionalProperties: false,
							},
						},
					},
				},
			});
			const validate = (candidates: unknown) =>
				validateTurnOutcome(
					{
						instanceId: "agent",
						turnRecordId: "turn",
						turnId: "find_candidates",
						outcome: "candidates_ready",
						params: { candidates },
					},
					candidateTurn,
				);
			expect(validate([{ pattern: "failure", evidenceRefs: ["ev-1"] }])).toBeNull();
			expect(validate([{ pattern: "failure" }])?.code).toBe("invalid_candidates");
			expect(
				validate([{ pattern: "failure", evidenceRefs: ["ev-1"], unexpected: true }])?.code,
			).toBe("invalid_candidates");
			expect(validate([{ pattern: "failure", evidenceRefs: [] }])?.code).toBe("invalid_candidates");
		});

		it.each([
			[{}, "summary_required"],
			[{ summary: "" }, "summary_required"],
			[{ summary: "Done" }, undefined],
			[{ summary: "Done", changedProjects: undefined }, undefined],
			[{ summary: "Done", changedProjects: null }, undefined],
			[{ summary: null }, "invalid_summary"],
			[{ summary: "Done", extra: true }, "unknown_parameter"],
		] as const)("validates parameter presence and unknown keys: %j", (params, code) => {
			expect(
				validateTurnOutcome(
					{
						instanceId: "agent",
						turnRecordId: "turn",
						turnId: "implement",
						outcome: "done",
						params,
					},
					getTurnDefinition("implement"),
				)?.code,
			).toBe(code);
		});

		it("returns error when instanceId is missing", () => {
			const res = validateTurnOutcome(
				{
					instanceId: "",
					turnRecordId: "trn_plan_1",
					turnId: "generate_plan",
					outcome: "plan_saved",
					params: {
						summary: "Initial plan",
						acceptanceCriteria: ["Do the thing"],
						planMarkdown: "## Plan",
					},
				},
				getTurnDefinition("generate_plan"),
			);
			expect(res?.code).toBe("missing_instance_id");
		});
	});
});

it("validates nested object parameters, enums, and source excerpt requirements", () => {
	const turn = createTestLlmTurn("inspect", {
		done: {
			description: "Assessment saved",
			parameters: {
				assessment: {
					type: "object",
					description: "Assessment",
					required: true,
					requiredProperties: ["decision", "evidence"],
					additionalProperties: false,
					properties: {
						decision: { type: "string", enum: ["create", "blocked"] },
						evidence: {
							type: "array",
							items: {
								type: "object",
								required: ["excerpt"],
								additionalProperties: false,
								properties: { excerpt: { type: "string", minLength: 1 } },
							},
						},
					},
				},
			},
		},
	});
	const validate = (assessment: unknown) =>
		validateTurnOutcome(
			{
				instanceId: "agent",
				turnRecordId: "record",
				turnId: "inspect",
				outcome: "done",
				params: { assessment },
			},
			turn,
		);
	expect(validate({ decision: "create", evidence: [{ excerpt: "source" }] })).toBeNull();
	for (const assessment of [
		{ decision: "create" },
		{ decision: "create_ticket", evidence: [] },
		{ decision: "create", evidence: [{ excerpt: "" }] },
		{ decision: "create", evidence: [], ticket: {} },
	])
		expect(validate(assessment)?.code).toBe("invalid_assessment");
});
