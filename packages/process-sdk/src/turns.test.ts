import {
	createTestProcessProject,
	createTestWorkerProcessContext,
} from "@leitwerk-dev/extension-runtime/testing";
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { automaticTurn, llmTurn } from "./index.js";

const turnEnd = { outcome: "done", complete: true };

describe("LLM turn context", () => {
	it("defaults to a fresh primary turn with a literal prompt and no tools", async () => {
		const turn = llmTurn({ description: "Write", prompt: "Write a short poem.", turnEnd });
		expect(turn).toMatchObject({
			availableTools: [],
			branchType: "primary",
			context: "fresh",
			completionMode: "turn_end",
		});
		expect(await turn.prompt(createTestWorkerProcessContext())).toBe("Write a short poem.");
	});

	it("exposes the initial prompt and only the requested products without a project", async () => {
		const turn = llmTurn({
			description: "Review",
			consumedProducts: ["implementation-summary"],
			optionalConsumedProducts: ["review"],
			prompt: ({ prompts, input }) => {
				expectTypeOf<keyof typeof input>().toEqualTypeOf<"implementation-summary" | "review">();
				expect(input).toEqual({ "implementation-summary": "Changes" });
				return `${prompts.initial} ${input["implementation-summary"]}`;
			},
			turnEnd,
		});
		const ctx = createTestWorkerProcessContext({
			params: { prompt: "Check" },
			turnResultMarkdownByProduct: { "implementation-summary": "Changes", plan: "Private" },
		});
		expect(await turn.prompt(ctx)).toBe("Check Changes");
	});

	it.each([
		undefined,
		" ",
	])("rejects a missing or blank required product even when also optional (%j)", (plan) => {
		const turn = llmTurn({
			description: "Implement",
			consumedProducts: ["plan"],
			optionalConsumedProducts: ["plan"],
			prompt: ({ input }) => input.plan ?? "",
			turnEnd,
		});
		const ctx = createTestWorkerProcessContext({
			turnResultMarkdownByProduct: plan === undefined ? {} : { plan },
		});
		expect(() => turn.prompt(ctx)).toThrow(/requires product 'plan'/);
	});

	it("requires the final declaration's products even with a literal prompt", async () => {
		const turn = llmTurn({
			description: "Implement",
			consumedProducts: ["plan"],
			prompt: "Implement the plan",
			turnEnd,
		});
		const composed = { ...turn, consumedProducts: ["review"] };
		const ctx = createTestWorkerProcessContext({
			turnResultMarkdownByProduct: { review: "Approved" },
		});
		expect(() => turn.prompt(ctx)).toThrow(/requires product 'plan'/);
		expect(await composed.prompt(ctx)).toBe("Implement the plan");
	});

	it("uses captured settings and typed preparation for both questions and prompts", async () => {
		const turn = llmTurn({
			description: "Analyze",
			prepare: ({ scopedSettings }) => ({ timeout: Number(scopedSettings?.values[0]?.value) }),
			askQuestions: true,
			resolveAskQuestions: ({ prepared }) => prepared.timeout > 1000,
			prompt: ({ prepared }) => {
				expectTypeOf(prepared.timeout).toEqualTypeOf<number>();
				return `Analyze within ${prepared.timeout}ms`;
			},
			turnEnd,
		});
		for (const timeout of [500, 2000]) {
			const ctx = {
				...createTestWorkerProcessContext(),
				callIntegrationTool: vi.fn(),
				reportProgress: vi.fn(),
				scopedSettings: {
					version: 1 as const,
					purpose: "example.analysis",
					context: { instance: "installation" },
					values: [{ key: "example.timeout_ms", value: timeout, sources: [] }],
					instructions: [],
					explanations: [],
				},
			};
			const prepared = await turn.prepare?.(ctx);
			expect(turn.resolveAskQuestions?.({ ...ctx, prepared })).toBe(timeout === 2000);
			expect(await turn.prompt({ ...ctx, prepared })).toBe(`Analyze within ${timeout}ms`);
		}
	});

	it("forwards integration calls, progress and diagnostics during preparation", async () => {
		const turn = llmTurn<{ processRef: string }, unknown, string, { snapshotDir: string }>({
			description: "Analyze",
			integrationTools: ["download_snapshot"],
			prepare: async (ctx) => {
				ctx.reportDiagnostic({
					level: "info",
					code: "example.preparation",
					message: "Downloading",
				});
				ctx.reportProgress({ title: "Preparation", steps: [] });
				return (await ctx.callIntegrationTool("download_snapshot", {
					processRef: ctx.params.processRef,
				})) as { snapshotDir: string };
			},
			prompt: ({ prepared }) => `Analyze ${prepared.snapshotDir}`,
			turnEnd,
		});
		const ctx = {
			...createTestWorkerProcessContext({ params: { processRef: "agt_source" } }),
			callIntegrationTool: vi.fn(async () => ({ snapshotDir: "/tmp/snapshot" })),
			reportProgress: vi.fn(),
			reportDiagnostic: vi.fn(),
		};
		const prepared = await turn.prepare?.(ctx);
		expect(ctx.callIntegrationTool).toHaveBeenCalledWith("download_snapshot", {
			processRef: "agt_source",
		});
		expect(await turn.prompt({ ...ctx, prepared })).toBe("Analyze /tmp/snapshot");
		expect(ctx.reportProgress).toHaveBeenCalledWith({ title: "Preparation", steps: [] });
		expect(ctx.reportDiagnostic).toHaveBeenCalledWith({
			level: "info",
			code: "example.preparation",
			message: "Downloading",
		});
	});
});

describe("automatic turn context", () => {
	it("can run without a repository", async () => {
		const turn = automaticTurn<{ prompt: string }, unknown>({
			description: "Finalize",
			run: ({ params, repo }) => {
				expect(repo.optional("missing")).toBeUndefined();
				expect(repo.all()).toEqual([]);
				return { outcome: "done", markdown: params.prompt };
			},
			turnEnd,
		});
		expect(
			await turn.run(createTestWorkerProcessContext({ params: { prompt: "Ship it" } })),
		).toEqual({
			outcome: "done",
			markdown: "Ship it",
		});
	});

	function lookup(
		key: string,
		workspaceRoot?: string,
		projects = [createTestProcessProject({ key })],
	) {
		const turn = automaticTurn({
			description: "Look up a project",
			run: ({ repo }) => ({ outcome: "done", params: { project: repo.get(key) } }),
			turnEnd,
		});
		return turn.run(createTestWorkerProcessContext({ projects, workspaceRoot }));
	}

	it("resolves relative and absolute paths for a project that starts with dots", async () => {
		expect(await lookup("..repo", "/tmp/workspace")).toMatchObject({
			params: { project: { fsPath: "/tmp/workspace/..repo", workspaceClonePath: "./..repo" } },
		});
	});

	it("rejects paths outside the workspace even when the worker omits the root", () => {
		expect(() => lookup("../escape", "/tmp/workspace")).toThrow(/resolves outside/);
		expect(() => lookup("repo/..")).toThrow(/resolves outside/);
		expect(() => lookup("/tmp/repo")).toThrow(/must be a relative workspace path/);
	});

	it("distinguishes missing and ambiguous projects", () => {
		const project = createTestProcessProject({ key: "repo" });
		expect(() => lookup("repo", undefined, [])).toThrow(/requires project 'repo'/);
		expect(() => lookup("repo", undefined, [project, project])).toThrow(/duplicate project key/);
	});
});
