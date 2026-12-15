import { describe, expect, it, vi } from "vitest";
import { compileProcess } from "./define-process.js";
import { emptyParamsCodec } from "./extension-api.js";
import { flow } from "./flow.js";

const stateCodec = { parse: () => ({}), serialize: (value: Record<string, never>) => value };

function publishingTurn() {
	return flow
		.llm("publish_plan")
		.description("Publish plan")
		.buildPrompt(() => "Plan")
		.publish("plan")
		.to("consume_plan");
}

function consumingTurn() {
	return flow
		.llm("consume_plan")
		.description("Consume plan")
		.consume("plan")
		.outcomeTool("done", (tool) => tool.description("Done").complete())
		.buildPrompt((ctx) => ctx.input.plan ?? "");
}

function processBuilder() {
	return flow
		.process("test_process")
		.displayName("Test Process")
		.entry("publish_plan")
		.codecs({ params: emptyParamsCodec, state: stateCodec })
		.initialState(() => ({}));
}

describe("flow process composition", () => {
	it("preserves independent static process and LLM turn requirements", () => {
		const process = processBuilder()
			.modelRequirements({ labels: { any_of: ["coding", "writing"] } })
			.turn(
				flow
					.llm("publish_plan")
					.description("Publish plan")
					.modelRequirements({ labels: { all_of: ["planning"] }, capabilities: ["reasoning"] })
					.buildPrompt(() => "Plan")
					.publish("plan")
					.to("consume_plan"),
			)
			.turn(consumingTurn())
			.define();
		expect(process.modelRequirements).toEqual({ labels: { any_of: ["coding", "writing"] } });
		expect(process.turns.publish_plan).toMatchObject({
			modelRequirements: { labels: { all_of: ["planning"] }, capabilities: ["reasoning"] },
		});
		expect(() =>
			compileProcess(
				processBuilder()
					.modelRequirements({ labels: { any_of: [] } })
					.turn(publishingTurn())
					.turn(consumingTurn())
					.define(),
			),
		).toThrow("model requirements");
	});
	it("fails fast on duplicate fragment turn ids", () => {
		const fragmentA = flow.fragment("a").turn(publishingTurn());
		const fragmentB = flow.fragment("b").turn(publishingTurn());

		expect(() => processBuilder().use(fragmentA).use(fragmentB).define()).toThrow(
			/duplicate turn 'publish_plan'/,
		);
	});

	it.each(["constructor", "__proto__"])("accepts %s as a turn id", (id) => {
		const handler = vi.fn();
		const process = processBuilder()
			.entry(id)
			.turn(
				flow
					.llm(id)
					.description("Write")
					.buildPrompt(() => "Write")
					.publish("text")
					.complete(),
			)
			.onTurnOutcome(id, handler)
			.define();
		expect(compileProcess(process).server.turnOutcomeHandlers.get(id)).toContain(handler);
	});

	it("publishes repository credential requirements without post-build mutation", () => {
		const process = processBuilder()
			.repositoryCredentials(() => [
				{ projectKey: "repo", kind: "git_ssh", credentialRef: "default" },
			])
			.turn(publishingTurn())
			.turn(consumingTurn())
			.define();

		expect(process.repositoryCredentials?.({ params: {}, projects: [] })).toEqual([
			{ projectKey: "repo", kind: "git_ssh", credentialRef: "default" },
		]);
	});

	it("preserves the server-side storage resolver without invoking it during definition", () => {
		const resolver = vi.fn(() => "50Gi");
		const process = processBuilder()
			.resolveStorageSize(resolver)
			.turn(publishingTurn())
			.turn(consumingTurn())
			.define();

		expect(resolver).not.toHaveBeenCalled();
		expect(process.resolveStorageSize).toBe(resolver);
	});

	it("composes fragment turns and process configuration", () => {
		const fragment = flow.fragment("plan").turn(publishingTurn()).turn(consumingTurn());
		const builder = processBuilder().use(fragment).happyPath("publish_plan", "consume_plan");
		const process = builder.runtime({ docker: true, repositoryCheckout: "on_demand" }).define();

		expect(builder.runtime({ docker: false }).define()).not.toHaveProperty("runtime");
		expect(process).toMatchObject({
			id: "test_process",
			displayName: "Test Process",
			entry: "publish_plan",
			happyPath: ["publish_plan", "consume_plan"],
			runtime: { docker: true, repositoryCheckout: "on_demand" },
		});
		expect(Object.keys(process.turns).sort()).toEqual(["consume_plan", "publish_plan"]);
	});

	it("declares alternate launch entries without changing the primary entry", () => {
		const process = processBuilder()
			.alternateEntry("consume_plan")
			.turn(publishingTurn())
			.turn(consumingTurn())
			.define();

		expect(process.entry).toBe("publish_plan");
		expect(process.alternateEntries).toEqual(["consume_plan"]);
	});
});
