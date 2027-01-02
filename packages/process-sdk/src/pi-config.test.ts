import { homedir } from "node:os";
import { llmTurn } from "@leitwerk-dev/process-sdk";
import { describe, expect, it } from "vitest";
import {
	collectProcessAvailableToolNames,
	createTemplateContext,
	expandPiAgentDir,
	interpolateTemplate,
	resolveProcessPiConfig,
	resolveTurnActiveToolNames,
	validatePiBuiltInToolArray,
} from "./pi-config.js";

function testLlmTurn(
	availableTools: readonly ("read" | "bash" | "edit" | "write" | "grep" | "find" | "ls")[],
) {
	return llmTurn({
		description: "Test turn",
		availableTools,
		prompt: "prompt",
		outcomes: {
			done: { description: "Done", parameters: {} },
		},
	});
}

describe("template-utils", () => {
	it("interpolates scalar runtime values into process prompt templates and derives process tools from turns", () => {
		const resolved = resolveProcessPiConfig({
			processPiConfig: {
				systemPromptTemplate: "You are working on {{projectName}} from {{{repositoryUrl}}}",
				appendSystemPromptTemplate: "Current turn: {{selectedTurnId}}",
			},
			turns: [
				{ definition: testLlmTurn(["read", "grep"]) },
				{ definition: testLlmTurn(["bash", "write", "read"]) },
			],
			templateContext: createTemplateContext({
				params: { projectName: "leitwerk" },
				process: { selectedTurnId: "implement" },
				projects: [
					{ key: "app", repoLocator: "https://example.test/repo.git", baseBranch: "main" },
				],
			}),
		});

		expect(resolved).toMatchObject({
			systemPrompt: "You are working on leitwerk from https://example.test/repo.git",
			appendSystemPrompt: "Current turn: implement",
			availableToolNames: ["read", "bash", "write", "grep"],
		});
	});

	it("resolves a code-defined Pi session working directory from runtime params", () => {
		const resolved = resolveProcessPiConfig({
			processPiConfig: { sessionCwdTemplate: "{{{workingDirectory}}}" },
			templateContext: createTemplateContext({
				params: { workingDirectory: "/tmp/recovery-target" },
			}),
		});

		expect(resolved.sessionCwd).toBe("/tmp/recovery-target");
	});

	it("collects process available tools as a canonical union of LLM turn tools", () => {
		expect(
			collectProcessAvailableToolNames([
				{ definition: testLlmTurn(["ls", "read"]) },
				{ definition: testLlmTurn(["read", "edit", "find"]) },
			]),
		).toEqual(["read", "edit", "find", "ls"]);
	});

	it("uses the current turn's available tools as active tools", () => {
		const reviewTurn = testLlmTurn(["read", "grep", "find"]);

		expect(
			resolveTurnActiveToolNames({
				turnId: "review",
				turnDef: reviewTurn,
			}),
		).toEqual(["read", "grep", "find"]);
	});

	it("rejects non-canonical Pi tool names with surrounding whitespace", () => {
		expect(validatePiBuiltInToolArray([" read "], "LLM turn 'review' availableTools")).toEqual(
			expect.arrayContaining([expect.stringContaining("without surrounding whitespace")]),
		);

		expect(() =>
			resolveTurnActiveToolNames({
				turnId: "review",
				turnDef: {
					...testLlmTurn(["read"]),
					availableTools: ["read", " read "] as never,
				},
			}),
		).toThrow(/without surrounding whitespace/);
		expect(() =>
			collectProcessAvailableToolNames([
				{
					definition: {
						...testLlmTurn(["read"]),
						availableTools: ["read", " read "] as never,
					},
				},
			]),
		).toThrow(/without surrounding whitespace/);
	});

	it("uses Mustache semantics for missing values, escaping, raw values, and nested keys", () => {
		expect(
			interpolateTemplate("Hello {{missing}} {{name}} {{{url}}} {{project.key}}", {
				name: "<agent>",
				url: "https://example.test/repo.git",
				project: { key: "APP" },
			}),
		).toBe("Hello  &lt;agent&gt; https://example.test/repo.git APP");
	});

	it("uses a built-in default system prompt aligned to derived process tools", () => {
		const resolved = resolveProcessPiConfig({
			turns: [{ definition: testLlmTurn(["read", "grep"]) }],
			templateContext: createTemplateContext({}),
		});

		expect(resolved.systemPrompt).toContain("- read:");
		expect(resolved.systemPrompt).toContain("- grep:");
		expect(resolved.systemPrompt).not.toContain("- bash:");
	});

	it("prioritizes process-level template over config-level and built-in default", () => {
		const resolved = resolveProcessPiConfig({
			processPiConfig: {
				systemPromptTemplate: "{{projectName}} process prompt",
			},
			templateContext: createTemplateContext({ params: { projectName: "my-project" } }),
		});

		expect(resolved.systemPrompt).toBe("my-project process prompt");
	});

	it("prioritizes config-level template over built-in default", () => {
		const resolved = resolveProcessPiConfig({
			promptTemplates: { defaultSystemPromptTemplate: "{{projectKey}} global prompt" },
			templateContext: createTemplateContext({ params: { projectKey: "APP" } }),
		});

		expect(resolved.systemPrompt).toBe("APP global prompt");
	});

	it("prioritizes process-level template over config-level when both are set", () => {
		const resolved = resolveProcessPiConfig({
			processPiConfig: { systemPromptTemplate: "process-level prompt" },
			promptTemplates: { defaultSystemPromptTemplate: "config-level prompt" },
			templateContext: createTemplateContext({}),
		});

		expect(resolved.systemPrompt).toBe("process-level prompt");
	});

	it("applies only the selected process overrides before the authored templates", () => {
		const resolved = resolveProcessPiConfig({
			processPiConfig: {
				systemPromptTemplate: "original",
				appendSystemPromptTemplate: "also original",
			},
			promptTemplates: {
				defaultSystemPromptTemplate: "global",
				systemPromptTemplate: "selected {{name}}",
				appendSystemPromptTemplate: "selected appendix",
			},
			templateContext: createTemplateContext({ params: { name: "process" } }),
		});
		expect(resolved.systemPrompt).toBe("selected process");
		expect(resolved.appendSystemPrompt).toBe("selected appendix");
	});
});

describe("expandPiAgentDir", () => {
	it("expands agent dirs with Pi-compatible tilde semantics", () => {
		expect(expandPiAgentDir("~")).toBe(homedir());
		expect(expandPiAgentDir("~/managed")).toBe(`${homedir()}/managed`);
		expect(expandPiAgentDir("relative/pi-agent")).toBe("relative/pi-agent");
	});
});
