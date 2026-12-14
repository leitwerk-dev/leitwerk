import { describe, expect, it } from "vitest";
import { parsePiSessionTreeContent } from "./pi-session-tree.js";

function usage() {
	return {
		input: 12,
		output: 4,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 16,
		cost: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			total: 0,
		},
	};
}

function jsonl(...entries: readonly Record<string, unknown>[]): string {
	return `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
}

describe("parsePiSessionTreeContent", () => {
	it("parses JSONL entries, migrates legacy trees, and exposes read-only tree semantics", () => {
		const content = jsonl(
			{
				type: "session",
				id: "sess_1",
				timestamp: "2026-04-22T10:00:00.000Z",
				cwd: "/tmp/project",
			},
			{
				type: "message",
				timestamp: "2026-04-22T10:00:01.000Z",
				message: {
					role: "user",
					content: "Plan this change",
					timestamp: 1,
				},
			},
			{
				type: "message",
				timestamp: "2026-04-22T10:00:02.000Z",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "## Plan\n\n- Inspect the repo" }],
					api: "openai-responses",
					provider: "openai",
					model: "gpt-5",
					usage: usage(),
					stopReason: "stop",
					timestamp: 2,
				},
			},
		);

		const tree = parsePiSessionTreeContent("agt_1", content);

		expect(tree.treeFile).toBe("agt_1");
		expect(tree.header).toMatchObject({ id: "sess_1", cwd: "/tmp/project", version: 3 });
		expect(tree.entries).toMatchObject([
			{ message: { role: "user", content: "Plan this change" } },
			{
				message: {
					role: "assistant",
					content: [{ type: "text", text: "## Plan\n\n- Inspect the repo" }],
					usage: { input: 12, output: 4, totalTokens: 16 },
				},
			},
		]);
		expect(tree.leafId).toBe(tree.entries[1]?.id ?? null);
		expect(tree.entries[0]?.id).toEqual(expect.any(String));
		expect(tree.entries[0]?.id.length).toBeGreaterThan(0);
		expect(tree.entries[0]?.parentId).toBeNull();
		expect(tree.entries[1]?.parentId).toBe(tree.entries[0]?.id ?? null);
		expect(tree.getEntry(tree.entries[0]?.id ?? "missing")).toEqual(tree.entries[0]);
		expect(tree.getChildren(tree.entries[0]?.id ?? "missing")).toEqual([tree.entries[1]]);
		expect(tree.getBranch(tree.entries[1]?.id ?? "missing")).toEqual(tree.entries);
	});

	it("returns an empty tree for blank content", () => {
		const tree = parsePiSessionTreeContent("agt_1", "\n  \n");

		expect(tree.treeFile).toBe("agt_1");
		expect(tree.header).toBeNull();
		expect(tree.entries).toEqual([]);
		expect(tree.leafId).toBeNull();
		expect(tree.labelsByEntryId.size).toBe(0);
		expect(tree.getBranch()).toEqual([]);
	});

	it("applies and clears trimmed labels by target id", () => {
		const content = jsonl(
			{ type: "session", version: 3, id: "sess", timestamp: "2026-01-01T00:00:00.000Z" },
			{ type: "message", id: "entry-1", parentId: null, timestamp: "2026-01-01T00:00:01.000Z" },
			{
				type: "message",
				id: "entry-2",
				parentId: "entry-1",
				timestamp: "2026-01-01T00:00:01.500Z",
			},
			{
				type: "label",
				id: "label-1",
				parentId: "entry-1",
				timestamp: "2026-01-01T00:00:02.000Z",
				targetId: "entry-1",
				label: "checkpoint",
			},
			{
				type: "label",
				id: "label-2",
				parentId: "entry-1",
				timestamp: "2026-01-01T00:00:03.000Z",
				targetId: "entry-2",
				label: "to-clear",
			},
			{
				type: "label",
				id: "label-3",
				parentId: "entry-1",
				timestamp: "2026-01-01T00:00:04.000Z",
				targetId: "entry-2",
				label: "",
			},
		);

		const tree = parsePiSessionTreeContent("agt_1", content);

		expect(tree.labelsByEntryId.get("entry-1")).toBe("checkpoint");
		expect(tree.labelsByEntryId.has("entry-2")).toBe(false);
	});

	it("skips malformed JSONL, non-object lines, and entries missing id/type/timestamp", () => {
		const content = [
			JSON.stringify({
				type: "session",
				version: 3,
				id: "sess",
				timestamp: "2026-01-01T00:00:00.000Z",
			}),
			'{"type":"message","id":',
			JSON.stringify({ type: "message", parentId: null, timestamp: "2026-01-01T00:00:01.000Z" }),
			JSON.stringify({ id: "no-type", parentId: null, timestamp: "2026-01-01T00:00:02.000Z" }),
			JSON.stringify(["not", "an", "object"]),
			JSON.stringify(42),
			JSON.stringify({ type: "message", id: "missing-timestamp", parentId: null }),
			JSON.stringify({
				type: "message",
				id: "entry-1",
				parentId: null,
				timestamp: "2026-01-01T00:00:03.000Z",
			}),
			JSON.stringify({
				type: "message",
				id: "entry-2",
				parentId: "entry-1",
				timestamp: "2026-01-01T00:00:04.000Z",
			}),
		].join("\n");

		const tree = parsePiSessionTreeContent("agt_1", content);

		expect(tree.entries.map((entry) => entry.id)).toEqual(["entry-1", "entry-2"]);
		expect(tree.getEntry("entry-2")?.parentId).toBe("entry-1");
	});
});
