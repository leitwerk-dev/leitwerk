import { describe, expect, it } from "vitest";
import {
	automaticTurn,
	compileProcess,
	emptyParamsCodec,
	humanTurn,
	llmTurn,
	requiredAssistantMarkdown,
	type TurnDefinitionRecord,
} from "./index.js";

function graph(turns: TurnDefinitionRecord) {
	return compileProcess<unknown, unknown>({
		id: "products",
		displayName: "Products",
		entry: Object.keys(turns)[0],
		paramsCodec: emptyParamsCodec,
		stateCodec: emptyParamsCodec,
		initialState: () => ({}),
		turns,
	}).graph;
}

const consumer = llmTurn({
	description: "Consume",
	prompt: ({ input }) => input.message ?? "",
	consumedProducts: ["message"],
	waitFor: () => true,
	turnEnd: { outcome: "done", complete: true },
});

describe("process graph product validation", () => {
	it.each([
		"consumedProducts",
		"optionalConsumedProducts",
	])("requires a publisher for %s", (key) => {
		const turn = { ...consumer, consumedProducts: [], [key]: ["message"] };
		expect(() => graph({ consumer: turn })).toThrow(/'consumer'.*'message'.*never published/);
	});

	it("rejects invalid names on both sides of a publication", () => {
		expect(() => graph({ consumer: { ...consumer, consumedProducts: ["Invalid Name"] } })).toThrow(
			/consumes invalid product/,
		);
		expect(() =>
			graph({ producer: { ...consumer, consumedProducts: [], publishedProduct: "bad_name" } }),
		).toThrow(/publishes invalid product/);
	});

	it("keeps product publication, semantic references, and required markdown in the graph", () => {
		const producer = llmTurn({
			description: "Write a plan",
			prompt: "Plan the change",
			turnResultMarkdown: requiredAssistantMarkdown,
			publishedProduct: "plan",
			resultSemanticRef: "plan",
			turnEnd: { outcome: "ready", to: "review" },
		});
		const view = graph({ producer, review: { ...consumer, consumedProducts: ["plan"] } });
		expect(view.turns.get("producer")).toMatchObject({
			publishedProduct: "plan",
			resultSemanticRef: "plan",
			turnResultMarkdownRequired: true,
			transitions: [{ outcome: "ready", nextTurnId: "review" }],
		});
	});

	it("treats an automatic outcome's markdown parameter as a product publisher", () => {
		const producer = automaticTurn({
			description: "Produce",
			run: () => ({ outcome: "published", params: { message: "Published" } }),
			outcomes: {
				published: {
					description: "Published",
					parameters: { message: { type: "string", description: "Message", required: true } },
					publishedProduct: "message",
					turnResultMarkdownParameter: "message",
					to: "consumer",
				},
			},
		});
		expect(graph({ producer, consumer }).turns.get("producer")?.publishedProducts).toEqual([
			"message",
		]);
	});

	function review(route: { to: string } | { complete: true }) {
		return humanTurn({
			description: "Review",
			actions: { finish: { label: "Finish", acceptanceState: "accepted", complete: true } },
			externalActions: {
				file: {
					id: "file",
					source: { kind: "example.file", config: {}, inputMode: "instruction" },
					publishInput: { productName: "message", inputField: "instruction" },
					...route,
				},
			},
		});
	}

	it("allows an external action to publish input consumed by its target", () => {
		const view = graph({
			review: review({ to: "consumer" }),
			consumer: { ...consumer, consumedProducts: [], optionalConsumedProducts: ["message"] },
		});
		expect(view.turns.get("review")?.publishedProducts).toEqual(["message"]);
	});

	it("rejects external publications without a consuming LLM target", () => {
		expect(() => graph({ review: review({ complete: true }) })).toThrow(
			/cannot publish input on a terminal route/,
		);
		expect(() => graph({ review: review({ to: "review" }) })).toThrow(
			/target turn 'review' is not an LLM turn/,
		);
		expect(() =>
			graph({
				review: review({ to: "consumer" }),
				consumer: { ...consumer, consumedProducts: [] },
			}),
		).toThrow(/target turn 'consumer' does not consume it/);
	});
});
