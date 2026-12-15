import { describe, expect, it } from "vitest";
import {
	automaticTurn,
	compileProcess,
	type DefinedProcessInput,
	humanTurn,
	type LlmTurnDefinition,
	llmTurn,
} from "./define-process.js";

type Data = Record<string, never>;
const codec = { parse: (): Data => ({}), serialize: (value: Data) => value };

function declaration(
	turns: DefinedProcessInput<Data, Data>["turns"],
): DefinedProcessInput<Data, Data> {
	return {
		id: "validated_process",
		displayName: "Validated process",
		entry: Object.keys(turns)[0],
		paramsCodec: codec,
		stateCodec: codec,
		initialState: () => ({}),
		turns,
	};
}

function llmDeclaration(
	description: string,
	overrides: Partial<LlmTurnDefinition<string, Data, Data>> = {},
) {
	return llmTurn<Data, Data>({
		description,
		availableTools: [],
		branchType: "primary",
		context: "fresh",
		prompt: () => "Prompt",
		...overrides,
	});
}

function rejection(compile: () => unknown): string {
	try {
		compile();
	} catch (error) {
		if (!(error instanceof Error)) throw error;
		return error.message;
	}
	throw new Error("Expected invalid process declarations to fail compilation");
}

describe("process definition validation", () => {
	it("collects independent declaration, routing, readiness, and product errors with context", () => {
		const input = declaration({
			invalid_parameter: llmDeclaration("Invalid parameter", {
				outcomes: {
					done: {
						description: "Done",
						parameters: { summary: { type: "string", description: "Summary", minimum: 1 } },
						complete: true,
					},
				},
			}),
			invalid_route: automaticTurn({
				description: "Invalid route",
				run: () => ({ outcome: "done", params: {} }),
				outcomes: {
					first: {
						description: "First",
						parameters: {},
						branches: { one: { to: "missing_first" }, two: { to: "missing_branch" } },
						choose: () => "one",
					},
					second: { description: "Second", parameters: {}, to: "missing_second" },
				},
			}),
			invalid_external_routes: humanTurn({
				description: "External routes",
				actions: { finish: { label: "Finish", acceptanceState: "accepted", complete: true } },
				externalActions: {
					first: {
						id: "first",
						source: { kind: "first", config: {} },
						to: "missing_external_first",
					},
					second: {
						id: "second",
						source: { kind: "second", config: {} },
						to: "missing_external_second",
					},
					ungated: { id: "ungated", source: { kind: "ungated", config: {} }, to: "consumer" },
				},
			}),
			consumer: llmDeclaration("Consumer", {
				optionalConsumedProducts: ["missing-product"],
				turnEnd: { outcome: "done", params: {}, complete: true },
			}),
		});
		const message = rejection(() => compileProcess(input));
		for (const reason of [
			/Process 'validated_process'.*turn 'invalid_parameter'.*invalid minimum.*string/,
			/Process 'validated_process'.*turn 'invalid_route'.*unknown turn 'missing_first'/,
			/Process 'validated_process'.*turn 'invalid_route'.*unknown turn 'missing_second'/,
			/Process 'validated_process'.*turn 'invalid_route'.*unknown turn 'missing_branch'/,
			/Process 'validated_process'.*turn 'invalid_external_routes'.*unknown turn 'missing_external_first'/,
			/Process 'validated_process'.*turn 'invalid_external_routes'.*unknown turn 'missing_external_second'/,
			/Process 'validated_process'.*turn 'invalid_external_routes'.*worker turn 'consumer'.*requires .waitFor/,
			/Process 'validated_process'.*Turn 'consumer'.*'missing-product'.*never published/,
		])
			expect(message).toMatch(reason);
	});

	it("skips connectivity checks when a turn's completion declaration is invalid", () => {
		const input = declaration({
			start: llmDeclaration("No completion"),
			done: humanTurn({
				description: "Done",
				actions: { finish: { label: "Finish", acceptanceState: "accepted", complete: true } },
			}),
		});
		input.happyPath = ["start", "done"];
		const message = rejection(() => compileProcess(input));
		expect(message).toMatch(/start.*must declare at least one outcome tool or a turnEnd result/);
		expect(message).not.toContain("not connected");
	});

	it("compiles mapped declarations without executing author callbacks", () => {
		const unexpected = (): never => {
			throw new Error("Author callback executed during validation");
		};
		const input = declaration({
			mapped: llmDeclaration("Mapped", {
				prompt: unexpected,
				waitFor: unexpected,
				prepare: unexpected,
				resolveIntegrationTools: unexpected,
				outcomes: { done: { description: "Done", parameters: {} } },
				forEach: {
					items: unexpected,
					key: unexpected,
					label: unexpected,
					itemCodec: { parse: unexpected, serialize: unexpected },
					resultCodec: { parse: unexpected, serialize: unexpected },
					yields: { done: unexpected },
					collect: unexpected,
					stateAfterSnapshot: unexpected,
					routing: { kind: "static", lifecycleStatus: "completed" },
				},
			}),
		});
		input.paramsCodec = input.stateCodec = { parse: unexpected, serialize: unexpected };
		input.initialState = unexpected;
		input.server = { turnOutcomeHandlers: { mapped: unexpected }, cleanupHandlers: [unexpected] };
		input.worker = { turns: { mapped: unexpected } };
		expect(() => compileProcess(input)).not.toThrow();
	});
});
