import type { StubToolCallScriptResolver } from "@leitwerk-dev/test-support/worker-testing";

/** Reject an unavailable tool before the Pi stub could ignore it. */
export function scriptedTools(input: Parameters<StubToolCallScriptResolver>[0]) {
	return (toolName: string, args: Record<string, unknown>) => {
		// The stub also accepts markdown_result as the assistant's final text.
		if (toolName !== "markdown_result" && !input.tools.some((tool) => tool.name === toolName))
			throw new Error(`Scripted tool '${toolName}' is unavailable in this turn`);
		return { toolName, args };
	};
}

/** The two notebook workflows use the same review and commit products. */
export function notebookReview(turn: string | null, topic: string, check: () => void) {
	switch (turn) {
		case "simplify_implementation":
			return `**repo** — The weekly ${topic} review in notes.txt is already concise. No simplifications needed.`;
		case "apply_simplification":
			check();
			return `Kept the ${topic} notes unchanged. Git whitespace checks passed in repo. Changes remain uncommitted for publication.`;
		case "generate_commit_message":
			return JSON.stringify({ repo: `docs: document weekly ${topic} review` });
		default:
			throw new Error(`No scripted notebook behavior for turn '${turn}'`);
	}
}
