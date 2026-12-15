import { expect, it } from "vitest";
import { notebookReview, scriptedTools } from "../scripted-turns.js";

it("a new turn cannot silently produce a commit message, and missing outcome tools fail explicitly", () => {
	expect(() => notebookReview("additional_review", "garden", () => {})).toThrow(
		/additional_review/,
	);
	const call = scriptedTools({ promptText: "", tools: [], treeFile: "unused", turnSequence: 1 });
	expect(() => call("plan_saved", {})).toThrow(/plan_saved/);
});
