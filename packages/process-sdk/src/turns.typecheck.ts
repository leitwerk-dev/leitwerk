import { type Codec, llmTurn, type MappedLlmTurnSpec, mappedLlmTurn } from "./index.js";

type Params = { prefix: string };
type State = { kept: string[] };
type Item = { id: string };
type Result = { id: string; keep: boolean };

// Compile only. Exercise inference and the boundaries between item and batch callbacks.
function checkTurns(itemCodec: Codec<Item>, resultCodec: Codec<Result>) {
	const batch: MappedLlmTurnSpec<Params, State, Item, Result> = {
		items: ({ state }) => state.kept.map((id) => ({ id })),
		itemCodec,
		resultCodec,
		key: ({ item }) => item.id,
		yields: {
			assessed: ({ ctx, event }) => ({ id: ctx.item.id, keep: event.params.keep === true }),
		},
		collect({ params }, results) {
			// @ts-expect-error Collection receives read-only results.
			results.push({ id: "a", keep: true });
			return { kept: results.filter((r) => r.keep).map((r) => params.prefix + r.id) };
		},
		routing: { kind: "static", to: "review" },
	};
	// @ts-expect-error Yields must match the result codec.
	batch.yields = { assessed: () => ({ id: "a", keep: "yes" }) };
	// @ts-expect-error Collection must return the process state.
	batch.collect = () => ({ wrong: true });

	const assessed = { description: "Assessed", parameters: {} };
	llmTurn({
		description: "Assess",
		prompt: "Assess",
		// @ts-expect-error A chooser needs a set of branches.
		outcomes: { assessed: { ...assessed, choose: () => "next" } },
	});
	mappedLlmTurn({
		description: "Assess one item",
		forEach: batch,
		consumedProducts: ["plan"],
		optionalConsumedProducts: ["review"],
		prepare: async ({ item, params, state }) => ({
			label: params.prefix + item.id,
			count: state.kept.length,
		}),
		prompt(ctx) {
			const label: string = ctx.prepared.label;
			const count: number = ctx.prepared.count;
			// @ts-expect-error Prepared data retains its inferred types.
			ctx.prepared.count.toUpperCase();
			// @ts-expect-error Only declared products are available.
			ctx.input.undeclared;
			// @ts-expect-error Items retain the codec's type.
			ctx.item.missing;
			return `${label} ${count} ${ctx.item.id} ${ctx.input.plan} ${ctx.input.review}`;
		},
		outcomes: {
			assessed: {
				...assessed,
				resolveParameters: ({ item }) => ({ keep: { type: "boolean", description: item.id } }),
			},
		},
	});

	const options = {
		description: "Assess",
		forEach: batch,
		prompt: "Assess",
		outcomes: { assessed },
	};
	mappedLlmTurn<Params, State, Item, Result>(options);
	// @ts-expect-error Mapped item turns cannot publish a product.
	mappedLlmTurn({ ...options, publishedProduct: "plan" });
	// @ts-expect-error Only the collection can route.
	mappedLlmTurn({ ...options, outcomes: { assessed: { ...assessed, to: "next" } } });
	// @ts-expect-error Item outcomes cannot change business state.
	mappedLlmTurn({ ...options, outcomes: { assessed: { ...assessed, effect: () => undefined } } });

	llmTurn({
		description: "Review",
		consumedProducts: ["plan"],
		prepare: () => ({ label: "Plan" }),
		prompt(ctx) {
			// @ts-expect-error Ordinary prompts have no mapped item.
			ctx.item;
			return ctx.prepared.label + ctx.input.plan;
		},
		turnEnd: { outcome: "done", complete: true },
	});
}
void checkTurns;
