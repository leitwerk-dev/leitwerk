import { describe, expect, it } from "vitest";
import {
	buildRepositoryCommitMessagesPrompt,
	normalizeGeneratedCommitMessage,
	normalizeGeneratedPullRequestDescription,
	normalizeGeneratedPullRequestTitle,
	parseRepositoryCommitMessages,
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
		expect(parseRepositoryCommitMessages(JSON.stringify(messages), keys)).toEqual(messages);
		expect(() => parseRepositoryCommitMessages("{}", keys)).toThrow(/plain text/);
		expect(() => parseRepositoryCommitMessages(JSON.stringify(messages), [])).toThrow(/Unknown/);
	});

	it("parses structured commit message and pull request copy per repository", () => {
		const parsed = parseRepositoryFinalizationCopy(
			JSON.stringify({
				repo: {
					commitMessage: "feat(ui): ship change\n\nDetailed commit body.",
					pullRequestTitle: "feat(ui): ship change",
					pullRequestDescription: "## Summary\r\n\r\nShipped the new flow.\n",
				},
			}),
			["repo"],
		);
		expect(parsed).toEqual({
			commitMessages: { repo: "feat(ui): ship change\n\nDetailed commit body." },
			pullRequestTitles: { repo: "feat(ui): ship change" },
			pullRequestDescriptions: { repo: "## Summary\n\nShipped the new flow." },
		});
	});

	it("normalizes line endings and rejects wrapper noise", () => {
		expect(normalizeGeneratedCommitMessage(" Ship change\r\n\r\nWhy it matters. \n")).toBe(
			"Ship change\n\nWhy it matters.",
		);
		expect(() => normalizeGeneratedCommitMessage("```\nShip change\n```")).toThrow(/fences/);
		expect(() => normalizeGeneratedCommitMessage("Commit message: Ship change")).toThrow(/prefix/);
		expect(() => normalizeGeneratedCommitMessage("bad\0message")).toThrow(/NUL/);

		expect(normalizeGeneratedPullRequestTitle("  feat: add prose  ")).toBe("feat: add prose");
		expect(() => normalizeGeneratedPullRequestTitle("line 1\nline 2")).toThrow(/single line/);
		expect(() => normalizeGeneratedPullRequestTitle("```feat: add prose```")).toThrow(/fences/);
		expect(() => normalizeGeneratedPullRequestTitle("   ")).toThrow(/non-empty/);

		expect(normalizeGeneratedPullRequestDescription(" Summary\r\n\r\n- Detail \n")).toBe(
			"Summary\n\n- Detail",
		);
		expect(() => normalizeGeneratedPullRequestDescription("   ")).toThrow(/non-empty/);
		expect(() => normalizeGeneratedPullRequestDescription("bad\0desc")).toThrow(/NUL/);
	});
});
