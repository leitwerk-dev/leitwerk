import {
	createTestServerProcessContext,
	createTestWorkerProcessContext,
} from "@leitwerk-dev/extension-runtime/testing";
import { describe, expect, it, vi } from "vitest";
import {
	automaticTurn,
	compileProcess,
	emptyParamsCodec,
	externalTurn,
	llmTurn,
	mappedLlmTurn,
	type TurnDefinition,
} from "./index.js";
import { buildProcessFlowView } from "./process-flow-view.js";

const source = { kind: "test.event", config: {}, label: "Resume" };
const event = externalTurn({ description: "Event", routes: [{ source, to: "work" }] });
const base = {
	id: "external_readiness",
	displayName: "Readiness",
	entry: "work",
	paramsCodec: emptyParamsCodec,
	stateCodec: emptyParamsCodec,
	initialState: () => ({}),
};

describe("turn readiness", () => {
	const workers = {
		llm: llmTurn({
			description: "Work",
			prompt: "Work.",
			turnEnd: { outcome: "done", complete: true },
		}),
		automatic: automaticTurn({
			description: "Work",
			run: () => ({ outcome: "done" }),
			turnEnd: { outcome: "done", complete: true },
		}),
		mapped: mappedLlmTurn({
			description: "Work",
			prompt: "Work.",
			outcomes: { done: { description: "Done", parameters: {} } },
			forEach: {
				items: () => [{}],
				itemCodec: emptyParamsCodec,
				resultCodec: emptyParamsCodec,
				key: () => "one",
				yields: { done: () => ({}) },
				collect: ({ state }) => state,
				routing: { kind: "static", lifecycleStatus: "completed" },
			},
		}),
	} satisfies Record<string, TurnDefinition>;

	it("requires an active item for a mapped turn with a literal prompt", () => {
		expect(() => workers.mapped.prompt(createTestWorkerProcessContext())).toThrow(
			/requires an active item/,
		);
	});

	it.each(
		Object.entries(workers),
	)("requires readiness on an external edge to a %s turn", (_, work) => {
		const compile = (waitFor?: () => boolean) =>
			compileProcess({ ...base, entry: "event", turns: { event, work: { ...work, waitFor } } });
		expect(() => compile()).toThrow(/requires waitFor/);
		expect(() => compile(() => false)).not.toThrow();
	});

	it("projects external actions only on an LLM turn that can wait", () => {
		const work = {
			...workers.llm,
			externalActions: {
				resume: { id: "resume", source, to: "work" },
				finish: { id: "finish", source, label: "Finish now", complete: true },
			},
		};
		expect(() => compileProcess({ ...base, turns: { work } })).toThrow(
			/external actions require waitFor/,
		);
		const { graph } = compileProcess({
			...base,
			turns: { work: { ...work, waitFor: () => false } },
		});
		expect(graph.turns.get("work")?.transitions).toContainEqual({
			nextTurnId: "work",
			trigger: "external:resume",
		});
		expect(buildProcessFlowView(graph).edges).toContainEqual(
			expect.objectContaining({ label: "Finish now", lifecycleStatus: "completed" }),
		);
	});

	it("checks external action identity and routing independently", () => {
		const work = {
			...workers.llm,
			waitFor: () => false,
			externalActions: { resume: { id: "wrong", source } },
		};
		expect(() => compileProcess({ ...base, turns: { work } })).toThrow(
			/mismatched id.*exactly one target/,
		);
	});

	it("parks an automatic turn and keeps its external resume and abort routes", async () => {
		const process = compileProcess({
			...base,
			turns: {
				work: automaticTurn({
					description: "Await delivery",
					waitFor: () => false,
					run: () => ({ outcome: "awaiting" }),
					outcomes: {
						awaiting: {
							description: "Await events",
							parameters: {},
							effect: () => ({ processPatch: { lifecycleStatus: "waiting" } }),
						},
					},
					externalActions: {
						resume: { id: "resume", source, to: "work" },
						cancel: { id: "cancel", source, lifecycleStatus: "aborted" },
					},
				}),
			},
		});
		expect(process.graph.turns.get("work")?.transitions).toEqual([
			{ outcome: "awaiting", nextTurnId: "work" },
			{ trigger: "external:resume", nextTurnId: "work" },
			{ trigger: "external:cancel", lifecycleStatus: "aborted" },
		]);
		const applyLifecycleEffects = vi.fn();
		await process.server.turnOutcomeHandlers.get("work")?.[0](
			{ turnRecordId: "record", turnId: "work", outcome: "awaiting", params: {} },
			createTestServerProcessContext({ applyLifecycleEffects }),
		);
		expect(applyLifecycleEffects).toHaveBeenCalledWith({
			processPatch: { lifecycleStatus: "waiting" },
		});
	});
});
