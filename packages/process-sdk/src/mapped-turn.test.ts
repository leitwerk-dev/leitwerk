import {
	createTestProcessInstance,
	createTestWorkerProcessContext,
} from "@leitwerk-dev/extension-runtime/testing";
import { assert, describe, expect, it, vi } from "vitest";
import {
	type Codec,
	collectMappedResults,
	compileProcess,
	emptyParamsCodec,
	freezeMappedItems,
	humanTurn,
	type MappedTurnServerContext,
	mappedLlmTurn,
	requiredOutcomeMarkdown,
	SafeOutcomePlanningError,
	validateTurnDefinition,
	yieldMappedItemResult,
} from "./index.js";
import { resolveOutcomeContract } from "./outcome-contract.js";

type Params = Record<string, never>;
interface Item {
	id: string;
	name: string;
}
interface Result {
	id: string;
	verdict: "keep" | "drop";
}
interface State {
	pending?: Item[];
	kept: string[];
}

const itemCodec: Codec<Item> = {
	parse(value) {
		const input = value as Partial<Item>;
		if (typeof input?.id !== "string" || typeof input.name !== "string") {
			throw new Error("Item needs id and name");
		}
		return { id: input.id, name: input.name };
	},
	serialize: (value) => value,
};

const resultCodec: Codec<Result> = {
	parse(value) {
		const input = value as Partial<Result>;
		if (typeof input?.id !== "string" || (input.verdict !== "keep" && input.verdict !== "drop")) {
			throw new Error("Invalid result");
		}
		return { id: input.id, verdict: input.verdict };
	},
	serialize: (value) => value,
};

const turnId = "review_item";
const turn = mappedLlmTurn<Params, State, Item, Result, { evidence: unknown }>({
	description: "Review one item",
	turnResultMarkdown: requiredOutcomeMarkdown,
	integrationTools: ["inspect"],
	consumedProducts: ["plan"],
	optionalConsumedProducts: ["review"],
	prepare: async (ctx) => {
		ctx.reportProgress({ title: `Inspect ${ctx.itemLabel}`, steps: [] });
		return { evidence: await ctx.callIntegrationTool("inspect", { id: ctx.item.id }) };
	},
	prompt: ({ item, itemIndex, itemCount, prepared, input }) =>
		`${item.name} ${itemIndex + 1}/${itemCount}: ${input.plan}, ${input.review ?? "no review"}, ${prepared.evidence}`,
	validateOutcome: ({ itemKey, prepared }, outcome) =>
		outcome.params.reason === prepared.evidence ? [] : [`Include evidence for ${itemKey}`],
	outcomes: {
		keep: {
			description: "Keep",
			parameters: {},
			resolveParameters: ({ item }) => ({
				reason: { type: "string", required: true, description: `Why keep ${item.name}?` },
			}),
		},
		drop: { description: "Drop", parameters: {} },
	},
	forEach: {
		items: ({ state }) => state.pending,
		itemCodec,
		resultCodec,
		key: ({ item }) => item.id,
		label: ({ item }) => `Item  ${item.name}\n`,
		stateAfterSnapshot: ({ state }) => ({ ...state, pending: undefined }),
		yields: {
			keep: ({ ctx }) => ({ id: ctx.item.id, verdict: "keep" }),
			drop: ({ ctx }) => ({ id: ctx.item.id, verdict: "drop" }),
		},
		collect: ({ state }, results) => ({
			...state,
			kept: results.filter((result) => result.verdict === "keep").map((result) => result.id),
		}),
		routing: {
			kind: "branches",
			branches: { review: "review_kept", done: "deliver" },
			choose: ({ state }) => (state.kept.length ? "review" : "done"),
		},
	},
});
const spec = turn.forEach;
assert.isDefined(spec);
const ctx: MappedTurnServerContext<Params, State> = {
	process: createTestProcessInstance(),
	projects: [],
	params: {},
	state: { kept: [] },
};

function iteration(key: string, itemIndex = 0, itemCount = 1) {
	return {
		runId: "run_1",
		itemKey: key,
		itemLabel: `Item ${key.toUpperCase()}`,
		itemIndex,
		itemCount,
		item: { id: key, name: key.toUpperCase() },
	};
}

describe("mapped LLM turns", () => {
	it("shares the active item and preparation across prompts, validation and tool schemas", async () => {
		const worker = {
			...createTestWorkerProcessContext(ctx),
			iteration: iteration("b", 1, 3),
			callIntegrationTool: vi.fn(async () => "inspection"),
			reportProgress: vi.fn(),
			turnResultMarkdownByProduct: { plan: "the plan", review: "the review" },
		};
		const prepared = await turn.prepare?.(worker);
		expect(worker.callIntegrationTool).toHaveBeenCalledWith("inspect", { id: "b" });
		expect(worker.reportProgress).toHaveBeenCalledWith({ title: "Inspect Item B", steps: [] });
		expect(await turn.prompt({ ...worker, prepared })).toBe(
			"B 2/3: the plan, the review, inspection",
		);
		expect(
			await turn.prompt({ ...worker, prepared, turnResultMarkdownByProduct: { plan: "plan" } }),
		).toContain("no review");
		const validate = (reason: string) =>
			turn.validateOutcome?.({ ...worker, prepared }, { outcome: "keep", params: { reason } });
		expect(await validate("guess")).toEqual(["Include evidence for b"]);
		expect(await validate("inspection")).toEqual([]);
		const contract = resolveOutcomeContract(turn, ctx, worker.iteration);
		expect(contract.outcomes.keep.parameters.reason.description).toBe("Why keep B?");
		expect(() => resolveOutcomeContract(turn, ctx)).toThrow(/needs its frozen mapped item/);
	});

	it("rejects absent or malformed items before prompting or preparing", () => {
		const worker = {
			...createTestWorkerProcessContext(ctx),
			callIntegrationTool: vi.fn(),
			reportProgress: vi.fn(),
		};
		expect(() => turn.prompt(worker)).toThrow(/requires an active item/);
		expect(() => turn.prepare?.(worker)).toThrow(/requires an active item/);
		expect(() =>
			turn.prompt({ ...worker, iteration: { ...iteration("b"), item: { id: "b" } } }),
		).toThrow(/Item needs id and name/);
		expect(() => turn.prompt({ ...worker, iteration: iteration("b") })).toThrow(
			/requires product 'plan'/,
		);
	});

	it("uses the same item codec for outcome parameters and prompts after composition", async () => {
		const renamed = {
			...turn,
			forEach: {
				...spec,
				itemCodec: {
					...itemCodec,
					parse: (value: unknown) => ({ ...itemCodec.parse(value), name: "Revised" }),
				},
			},
		};
		const active = iteration("b");
		const contract = resolveOutcomeContract(renamed, ctx, active);
		expect(contract.outcomes.keep.parameters.reason.description).toBe("Why keep Revised?");
		expect(
			await renamed.prompt({
				...ctx,
				iteration: active,
				turnResultMarkdownByProduct: { plan: "Plan" },
				prepared: { evidence: "None" },
			}),
		).toContain("Revised");
	});

	it("compiles only collection routes into the business graph", () => {
		const finish = humanTurn<Params, State>({
			description: "Finish",
			actions: { finish: { label: "Finish", acceptanceState: "accepted", complete: true } },
		});
		const process = compileProcess<Params, State>({
			id: "mapped_process",
			displayName: "Mapped",
			entry: turnId,
			happyPath: [turnId, "review_kept"],
			paramsCodec: emptyParamsCodec,
			stateCodec: { parse: (value) => value as State, serialize: (value) => value },
			initialState: () => ({ kept: [] }),
			turns: {
				[turnId]: { ...turn, consumedProducts: [], optionalConsumedProducts: [] },
				review_kept: finish,
				deliver: finish,
			},
		});
		expect(process.graph.turns.get(turnId)?.transitions).toEqual([
			{ nextTurnId: "review_kept", trigger: "collect:review" },
			{ nextTurnId: "deliver", trigger: "collect:done" },
		]);
	});

	it("requires a yield per outcome, collection, and a collection route", () => {
		const errors = validateTurnDefinition(turnId, {
			...turn,
			forEach: {
				...spec,
				yields: { keep: spec.yields.keep },
				collect: undefined as never,
				routing: undefined as never,
			},
		});
		expect(errors).toEqual(
			expect.arrayContaining([
				expect.stringContaining("outcome 'drop' must declare a yield"),
				expect.stringContaining("must declare collect"),
				expect.stringContaining("must declare a collection route"),
			]),
		);
	});

	it("rejects item routing and reserved markdown arguments", () => {
		const errors = validateTurnDefinition(turnId, {
			...turn,
			outcomes: {
				...turn.outcomes,
				keep: {
					description: "Keep",
					parameters: { markdown: { type: "string", description: "Markdown" } },
					to: "deliver",
				},
			},
		});
		expect(errors).toContainEqual(expect.stringContaining("reserved markdown parameter"));
		expect(errors).toContainEqual(
			expect.stringContaining("cannot route, change state, or publish"),
		);
	});

	it("freezes validated items in order and applies the snapshot reducer", () => {
		const pending = [
			{ id: "a", name: "A" },
			{ id: "b", name: "B" },
		];
		const frozen = freezeMappedItems(turnId, spec, { ...ctx, state: { pending, kept: [] } });
		expect(frozen.items).toEqual([
			{ itemIndex: 0, itemKey: "a", label: "Item A", itemJson: '{"id":"a","name":"A"}' },
			{ itemIndex: 1, itemKey: "b", label: "Item B", itemJson: '{"id":"b","name":"B"}' },
		]);
		expect(frozen.state).toEqual({ pending: undefined, kept: [] });
		expect(freezeMappedItems(turnId, spec, ctx).items).toEqual([]);
	});

	it.each([
		[
			"duplicate keys",
			[
				{ id: "a", name: "A" },
				{ id: "a", name: "B" },
			],
			"duplicate_mapped_item_key",
		],
		["invalid items", [{ id: "a" }], "invalid_mapped_item"],
		["empty keys", [{ id: " ", name: "A" }], "invalid_mapped_item_key"],
	])("rejects %s when freezing", (_name, pending, code) => {
		expect(() => freezeMappedItems(turnId, { ...spec, items: () => pending }, ctx)).toThrow(
			expect.objectContaining({ code }),
		);
	});

	it("collects validated results in frozen order and routes on the new state", async () => {
		const resultJsons = [];
		for (const [index, key] of ["c", "b", "a"].entries()) {
			resultJsons.push(
				await yieldMappedItemResult({
					turnId,
					spec,
					ctx,
					iteration: iteration(key, index, 3),
					event: {
						turnRecordId: `trn_${key}`,
						turnId,
						outcome: key === "b" ? "drop" : "keep",
						params: {},
					},
				}),
			);
		}
		expect(resultJsons).toEqual([
			'{"id":"c","verdict":"keep"}',
			'{"id":"b","verdict":"drop"}',
			'{"id":"a","verdict":"keep"}',
		]);
		await expect(collectMappedResults({ turnId, spec, ctx, resultJsons })).resolves.toEqual({
			state: { kept: ["c", "a"] },
			route: { trigger: "collect:review", nextTurnId: "review_kept" },
		});
		await expect(collectMappedResults({ turnId, spec, ctx, resultJsons: [] })).resolves.toEqual({
			state: { kept: [] },
			route: { trigger: "collect:done", nextTurnId: "deliver" },
		});
	});

	it("reports results that fail the result codec as safe planning errors", async () => {
		await expect(
			yieldMappedItemResult({
				turnId,
				ctx,
				spec: { ...spec, yields: { keep: () => ({ id: 1 }) } },
				iteration: iteration("a"),
				event: { turnRecordId: "trn_1", turnId, outcome: "keep", params: {} },
			}),
		).rejects.toBeInstanceOf(SafeOutcomePlanningError);
	});
});
