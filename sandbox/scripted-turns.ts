import { trimToNull } from "@leitwerk-dev/domain";
import type { AppContext } from "@leitwerk-dev/server";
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

/** The built-in example runs its named script. Other requests become literal notes. @internal */
export function customPrompt(value: unknown, example: string) {
	const prompt = trimToNull(value);
	return prompt === example ? null : prompt;
}

/** Include the latest requested revision in both the scripted plan and the notebook. @internal */
export function reviewerNote(context: AppContext, instanceId: string): string {
	const revision = context.deps.inputs
		.listByInstance(instanceId)
		.filter((entry) => entry.source === "action_prompt")
		.at(-1)
		?.bodyMarkdown.trim();
	return revision ? `\nFollow-up from the reviewer: ${revision}` : "";
}

/** Keep user input literal, even if it contains Markdown or HTML. @internal */
export function quotedNote(text: string) {
	return text
		.trim()
		.split(/\r?\n/)
		.map((line) => `    ${line}`)
		.join("\n");
}

/** @internal */
export function gardenLog() {
	const beds = [
		["Greenhouse tomatoes", "Check the drip line near the door"],
		["Herbs by the shed", "Harvest mint before it flowers"],
		["Raised bean bed", "Tie the new shoots to the trellis"],
		["North border", "Check the mulch under the currants"],
		["Cold frame", "Open the lid before noon on warm days"],
		["Courtyard pots", "Empty the saucers after rain"],
		["Lettuce seedlings", "Thin the crowded rows"],
		["Orchard", "Check the ties on young trees"],
	];
	return Array.from({ length: 10 }, (_, index) => {
		const week = index + 1;
		return beds.map(([bed, task], position) => {
			const moisture = 19 + ((week * 7 + position * 3) % 19);
			return `Week ${week} · ${bed} — Soil moisture ${moisture}%. ${task}.`;
		});
	}).flat();
}

/** The two notebook workflows use the same review and commit products. */
export function notebookReview(
	turn: string | null,
	topic: string,
	check: () => void,
	subject = `weekly ${topic} review`,
) {
	switch (turn) {
		case "simplify_implementation":
			return `**repo** — Keep the ${subject} in notes.txt. No simplifications needed.`;
		case "apply_simplification":
			check();
			return `Kept the ${topic} notes unchanged. Git whitespace checks passed in repo. Changes remain uncommitted for publication.`;
		case "generate_commit_message":
			return JSON.stringify({ repo: `docs: document ${subject}` });
		default:
			throw new Error(`No scripted notebook behavior for turn '${turn}'`);
	}
}
