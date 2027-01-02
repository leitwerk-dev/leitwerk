import { describe, expect, it } from "vitest";
import { aggregateAgentsMd, collectSkills, formatProvenanceMarker } from "./resource-aggregator.js";

describe("formatProvenanceMarker", () => {
	it("uses forward slashes in marker", () => {
		expect(formatProvenanceMarker("svc/a", "AGENTS.md")).toBe("<!-- source: svc/a/AGENTS.md -->");
	});
});

describe("aggregateAgentsMd", () => {
	it("orders by componentKey, directory depth, and path with scoping and provenance", () => {
		const out = aggregateAgentsMd([
			{ componentKey: "b", filePath: "AGENTS.md", content: "two" },
			{ componentKey: "a", filePath: "packages/sub/deep/AGENTS.md", content: "deep" },
			{ componentKey: "a", filePath: "packages/b/AGENTS.md", content: "pkg-b" },
			{ componentKey: "a", filePath: "AGENTS.md", content: "root" },
			{ componentKey: "a", filePath: "packages/a/AGENTS.md", content: "pkg-a" },
		]);
		expect(out).toBe(
			[
				"The repository instructions below are aggregated across process checkouts.",
				"Each `<!-- source: <repo>/<path> -->` block applies only to the directory tree containing that file.",
				"When instructions conflict within a repository, files deeper in the directory tree take precedence over shallower ones.",
				"Explicit system and active-turn instructions always take precedence over repository instructions.",
				"",
				"<!-- source: a/AGENTS.md -->",
				"",
				"root",
				"",
				"<!-- source: a/packages/a/AGENTS.md -->",
				"",
				"pkg-a",
				"",
				"<!-- source: a/packages/b/AGENTS.md -->",
				"",
				"pkg-b",
				"",
				"<!-- source: a/packages/sub/deep/AGENTS.md -->",
				"",
				"deep",
				"",
				"<!-- source: b/AGENTS.md -->",
				"",
				"two",
				"",
			].join("\n"),
		);
	});

	it("returns empty string when no sources", () => {
		expect(aggregateAgentsMd([])).toBe("");
	});

	it("normalizes relative path segments and omits empty or whitespace-only sources", () => {
		expect(
			aggregateAgentsMd([{ componentKey: "a", filePath: "AGENTS.md", content: "   \n\t " }]),
		).toBe("");

		const out = aggregateAgentsMd([
			{ componentKey: "a", filePath: "pkg//sub/AGENTS.md", content: "nested" },
			{ componentKey: "a", filePath: "./AGENTS.md", content: "root" },
			{ componentKey: "a", filePath: "/empty/AGENTS.md", content: "  " },
		]);
		expect(out).toContain("<!-- source: a/AGENTS.md -->");
		expect(out).toContain("<!-- source: a/pkg/sub/AGENTS.md -->");
		expect(out.indexOf("<!-- source: a/AGENTS.md -->")).toBeLessThan(
			out.indexOf("<!-- source: a/pkg/sub/AGENTS.md -->"),
		);
		expect(out).not.toContain("empty/AGENTS.md");
	});
});

describe("collectSkills", () => {
	it("dedupes by skillId with lexicographically first componentKey winning", () => {
		const m = collectSkills([
			{ componentKey: "b", skillId: "s1", content: "from-b" },
			{ componentKey: "a", skillId: "s1", content: "from-a" },
			{ componentKey: "a", skillId: "s1", content: "later-from-a" },
			{ componentKey: "c", skillId: "s1", content: "from-c" },
		]);
		expect(m.get("s1")).toEqual({ content: "from-a", source: "a" });
	});

	it("keeps skill ids in first-seen order when replacing a winner", () => {
		const m = collectSkills([
			{ componentKey: "c", skillId: "s2", content: "old" },
			{ componentKey: "b", skillId: "s1", content: "1" },
			{ componentKey: "a", skillId: "s2", content: "new" },
		]);
		expect([...m]).toEqual([
			["s2", { content: "new", source: "a" }],
			["s1", { content: "1", source: "b" }],
		]);
	});
});
