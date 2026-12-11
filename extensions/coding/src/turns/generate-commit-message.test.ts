import { describe, expect, it } from "vitest";
import {
	buildRepositoryCommitMessagesPrompt,
	parseRepositoryFinalizationCopy,
} from "./generate-commit-message.js";

describe("commit-message generation", () => {
	it("keeps launch-pinned rules and signoff separate from implementation evidence", () => {
		const prompt = buildRepositoryCommitMessagesPrompt({
			process: {} as never,
			projects: [
				{
					key: "repo",
					metadata: {
						"leitwerk.commitMessage": { templateId: "conventional", rules: "Use type(scope)." },
					},
				} as never,
				{
					key: "signed",
					metadata: {
						"leitwerk.commitMessage": {
							templateId: "dco",
							rules: "Use a short subject.",
							signoff: true,
						},
					},
				} as never,
			],
			params: {},
			state: {},
			prompts: { initial: "" },
			input: {
				plan: "## Plan\n\nShip the durable behavior.",
				"implementation-summary": "Implemented the behavior and its compatibility adjustment.",
			},
			prepared: {
				repositories: [
					{
						key: "repo",
						path: "/workspace/repo",
						head: "baseline",
						status: { text: " M feature.ts\n", truncated: false },
						stagedDiff: { text: "", truncated: false },
						unstagedDiff: { text: "+compatibility adjustment\n", truncated: false },
						untrackedFiles: { text: "", truncated: false },
					},
				],
			},
			repo: {} as never,
		});
		// Keep the rules separate from evidence without pinning whitespace or surrounding copy.
		expect(prompt).toMatch(
			/<formatting_rules>\s*repo:\s*Use type\(scope\)\.\s+signed:\s*Use a short subject\.\s+Do not include a Signed-off-by trailer; Git adds it automatically\.\s*<\/formatting_rules>/,
		);
		expect(prompt).toMatch(
			/<accepted_plan>\s*## Plan\s+Ship the durable behavior\.\s*<\/accepted_plan>/,
		);
		expect(prompt).toMatch(
			/<implementation_summary>\s*Implemented the behavior and its compatibility adjustment\.\s*<\/implementation_summary>/,
		);
		expect(prompt).toContain("+compatibility adjustment");
		expect(prompt).toContain('"commitMessage"');
		expect(prompt).toContain('"pullRequestTitle"');
		expect(prompt).toContain('"pullRequestDescription"');
	});

	it.each([
		["repo"],
		["repo_1", "repo_2"],
	])("requires messages for exactly the project keys: %j", (...keys) => {
		const messages = Object.fromEntries(keys.map((key) => [key, "feat: ship change"]));
		expect(parseRepositoryFinalizationCopy(JSON.stringify(messages), keys)).toEqual({
			commitMessages: messages,
		});
		expect(() => parseRepositoryFinalizationCopy("{}", keys)).toThrow(/plain text/);
		expect(() => parseRepositoryFinalizationCopy(JSON.stringify(messages), [])).toThrow(/Unknown/);
	});

	it("parses structured commit message and pull request copy per repository", () => {
		const parsed = parseRepositoryFinalizationCopy(
			JSON.stringify({
				repo: {
					commitMessage: " feat(ui): ship change\r\n\r\nDetailed commit body. \n",
					pullRequestTitle: "  feat(ui): ship change  ",
					pullRequestDescription: "## Summary\r\n\r\nShipped the new flow.\n",
				},
			}),
			["repo"],
		);
		expect(parsed).toEqual({
			commitMessages: { repo: "feat(ui): ship change\n\nDetailed commit body." },
			pullRequests: {
				repo: {
					title: "feat(ui): ship change",
					description: "## Summary\n\nShipped the new flow.",
				},
			},
		});
	});

	it("accepts one enclosing JSON fence and retains Markdown inside the description", () => {
		const description = "Example:\n```json\n{}\n```";
		const json = JSON.stringify(
			{
				repo: {
					commitMessage: "feat: update response",
					pullRequestTitle: "Update response",
					pullRequestDescription: description,
				},
			},
			null,
			2,
		);
		const fenced = `\`\`\`json\n${json}\n\`\`\``;
		expect(parseRepositoryFinalizationCopy(fenced, ["repo"])).toEqual({
			commitMessages: { repo: "feat: update response" },
			pullRequests: { repo: { title: "Update response", description } },
		});
		expect(() => parseRepositoryFinalizationCopy(`${fenced}\nExtra commentary`, ["repo"])).toThrow(
			SyntaxError,
		);
	});

	it.each([
		["commitMessage", "```\nShip change\n```", /fences/],
		["commitMessage", "Commit message: Ship change", /prefix/],
		["commitMessage", "bad\0message", /NUL/],
		["pullRequestTitle", "line 1\nline 2", /single line/],
		["pullRequestTitle", "```feat: add prose```", /fences/],
		["pullRequestTitle", "   ", /non-empty/],
		["pullRequestDescription", "   ", /non-empty/],
		["pullRequestDescription", "bad\0desc", /NUL/],
	])("rejects invalid %s: %j", (field, value, error) => {
		const repo = { commitMessage: "Ship change", [field]: value };
		expect(() => parseRepositoryFinalizationCopy(JSON.stringify({ repo }), ["repo"])).toThrow(
			error,
		);
	});
});
