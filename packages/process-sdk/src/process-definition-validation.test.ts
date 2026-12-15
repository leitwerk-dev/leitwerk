import { describe, expect, it, vi } from "vitest";
import {
	automaticTurn,
	compileProcess,
	type DefinedProcessInput,
	emptyParamsCodec,
	humanTurn,
	llmTurn,
	mappedLlmTurn,
	mergeTurns,
} from "./index.js";

type Data = Record<string, never>;

function declaration(
	turns: DefinedProcessInput<Data, Data>["turns"],
): DefinedProcessInput<Data, Data> {
	return {
		id: "validated_process",
		displayName: "Validated process",
		entry: Object.keys(turns)[0],
		paramsCodec: emptyParamsCodec,
		stateCodec: emptyParamsCodec,
		initialState: () => ({}),
		turns,
	};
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
	const draft = llmTurn<Data, Data>({
		description: "Draft",
		prompt: "Write",
		turnEnd: { outcome: "done", complete: true },
	});

	it("rejects duplicate turn ids when combining declarations", () => {
		expect(() => mergeTurns({ draft }, { draft })).toThrow(/duplicate turn 'draft'/i);
	});

	it.each(["constructor", "__proto__"])("accepts %s as a turn id", (id) => {
		const handler = vi.fn();
		const process = compileProcess({
			...declaration(mergeTurns({ [id]: draft }, { draft })),
			server: { turnOutcomeHandlers: { [id]: handler } },
		});
		expect(process.workerTurns.has(id)).toBe(true);
		expect(process.server.turnOutcomeHandlers.get(id)).toContain(handler);
	});

	it("rejects empty turn ids and descriptions", () => {
		expect(() => compileProcess(declaration({ " ": draft }))).toThrow(/turn.*id/i);
		expect(() => compileProcess(declaration({ draft: { ...draft, description: " " } }))).toThrow(
			/description/,
		);
	});

	it("reports missing execution methods before allocating a worker", () => {
		const process = declaration({
			draft: llmTurn({ ...draft, prompt: undefined as never }),
			publish: automaticTurn({
				description: "Publish",
				run: undefined as never,
				turnEnd: { outcome: "published", complete: true },
			}),
		});
		expect(() => compileProcess(process)).toThrow(/draft.*prompt.*publish.*run/s);
	});

	it.each([
		[
			"a static target",
			{ to: "review", choose: (): string => "finish", branches: { finish: { complete: true } } },
		],
		["no chooser", { branches: { finish: { complete: true } } }],
		["no branches", { choose: (): string => "finish", complete: true }],
	] as const)("rejects branching actions and outcomes with %s", (_, route) => {
		const routing: object = route;
		const input = declaration({
			draft: llmTurn({
				description: "Draft",
				prompt: "Write",
				outcomes: { done: { description: "Done", parameters: {}, ...routing } },
			}),
			review: humanTurn({
				description: "Review",
				actions: { accept: { label: "Accept", acceptanceState: "accepted", ...routing } },
			}),
		});
		const message = rejection(() => compileProcess(input));
		expect(message).toMatch(/outcome 'done'/i);
		expect(message).toMatch(/action 'accept'/i);
	});

	it.each([
		{ type: "number", required: true },
		{ type: "string", required: false },
	] as const)("rejects published markdown from %j", (parameter) => {
		const input = declaration({
			draft: llmTurn({
				description: "Draft",
				prompt: "Write",
				outcomes: {
					done: {
						description: "Done",
						parameters: { body: { description: "Report", ...parameter } },
						publishedProduct: "report",
						turnResultMarkdownParameter: "body",
						complete: true,
					},
				},
			}),
		});
		expect(() => compileProcess(input)).toThrow(/done.*body.*string/i);
	});

	it.each([
		undefined,
		{ mode: "none" } as const,
	])("rejects a product without Markdown capture (%j)", (turnResultMarkdown) => {
		const producer = { ...draft, publishedProduct: "report", turnResultMarkdown };
		expect(() => compileProcess(declaration({ producer }))).toThrow(/report.*[Mm]arkdown/);
	});

	it.each(["abort_turn", "ask_questions", "read"])("reserves the LLM tool name %s", (name) => {
		const turn = llmTurn<Data, Data>({
			description: "Draft",
			prompt: "Write",
			outcomes: { [name]: { description: "Save", parameters: {}, complete: true } },
		});
		expect(() => compileProcess(declaration({ turn }))).toThrow(/reserved/);
	});

	it("rejects dynamic parameters on automatic outcomes", () => {
		const turn = automaticTurn<Data, Data>({
			description: "Check",
			run: () => ({ outcome: "done" }),
			outcomes: {
				done: {
					description: "Done",
					parameters: {},
					complete: true,
					// @ts-expect-error Only LLM turns resolve parameters.
					resolveParameters: () => ({}),
				},
			},
		});
		expect(() => compileProcess(declaration({ turn }))).toThrow(/done.*resolveParameters/);
	});

	it("validates model requirements independently for the process and each LLM turn", () => {
		const modelRequirements = { labels: { any_of: [] } };
		const invalid = { ...draft, modelRequirements };
		expect(() => compileProcess({ ...declaration({ draft }), modelRequirements })).toThrow(
			/model requirements/i,
		);
		expect(() => compileProcess(declaration({ draft: invalid }))).toThrow(
			/draft.*model requirements/i,
		);
	});

	it("collects independent declaration, routing, readiness, and product errors with context", () => {
		const input = declaration({
			invalid_parameter: llmTurn({
				description: "Invalid parameter",
				prompt: "Done",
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
			consumer: llmTurn({
				description: "Consumer",
				prompt: "Consume",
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
			/Process 'validated_process'.*turn 'invalid_external_routes'.*worker turn 'consumer'.*requires waitFor/,
			/Process 'validated_process'.*Turn 'consumer'.*'missing-product'.*never published/,
		])
			expect(message).toMatch(reason);
	});

	it("skips connectivity checks when a turn's completion declaration is invalid", () => {
		const input = declaration({
			start: llmTurn({ description: "No completion", prompt: "Start" }),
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
			mapped: mappedLlmTurn<Data, Data>({
				description: "Mapped",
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
