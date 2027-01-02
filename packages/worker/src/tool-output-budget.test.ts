import { readFile, rm, stat } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import { formatBoundedToolOutput } from "./tool-output-budget.js";

const createdFiles: string[] = [];

afterEach(async () => {
	await Promise.all(createdFiles.splice(0).map((file) => rm(file, { force: true })));
});

describe("formatBoundedToolOutput", () => {
	it("returns small results unchanged and omits structuredContent unless requested", async () => {
		const payload = { ok: true, count: 3 };
		const direct = await formatBoundedToolOutput(payload);
		expect(direct.structuredContent).toBeUndefined();

		const output = await formatBoundedToolOutput(payload, { includeStructuredContent: true });
		expect(output.truncated).toBe(false);
		expect(output.text).toBe(JSON.stringify(payload, null, 2));
		expect(output.details).toEqual(payload);
		expect(output.structuredContent).toEqual(payload);
	});

	it("truncates oversized multi-line output, spills full text to a private temp file, and bounds details", async () => {
		const payload = {
			lines: Array.from({ length: 120 }, (_, index) => `line-${index}-${"x".repeat(40)}`),
		};
		const output = await formatBoundedToolOutput(payload, {
			maxBytes: 1_024,
			maxLines: 20,
			includeStructuredContent: true,
		});

		expect(output.truncated).toBe(true);
		expect(output.text).toContain("Showing lines 1-");
		expect(output.text).toContain("Full output:");
		const details = output.details as {
			fullOutputPath?: string;
			truncation?: { truncated: boolean };
		};
		expect(details.truncation?.truncated).toBe(true);
		const fullOutputPath = details.fullOutputPath;
		expect(fullOutputPath).toBeTruthy();
		if (!fullOutputPath) throw new Error("Expected fullOutputPath");
		createdFiles.push(fullOutputPath);

		const fileStats = await stat(fullOutputPath);
		expect(fileStats.mode & 0o777).toBe(0o600);
		expect(await readFile(fullOutputPath, "utf8")).toBe(JSON.stringify(payload, null, 2));
		// Still fits under the 1 MiB structuredContent budget, so programmatic callers get the raw value.
		expect(output.structuredContent).toEqual(payload);
	});

	it("keeps a UTF-8-safe head and tail preview when a single line exceeds maxBytes", async () => {
		const longSingleLine = `START_${"é".repeat(500)}_END`;
		const output = await formatBoundedToolOutput(longSingleLine, {
			maxBytes: 120,
			maxLines: 50,
			spillFile: async () => ({ path: "/tmp/fake-spill.txt" }),
		});

		expect(output.truncated).toBe(true);
		expect(output.text).toContain("START_");
		expect(output.text).toContain("_END");
		expect(output.text).toContain("bytes omitted");
		expect(output.text).toContain("Full output: /tmp/fake-spill.txt");
		expect(output.text).not.toContain("\uFFFD");
	});

	it("bounds structuredContent when raw output exceeds structuredMaxBytes", async () => {
		const payload = { blob: `HEAD_${"z".repeat(4_000)}_TAIL` };
		const output = await formatBoundedToolOutput(payload, {
			maxBytes: 256,
			structuredMaxBytes: 512,
			includeStructuredContent: true,
			spillFile: async () => ({ path: "/tmp/large-spill.txt" }),
		});

		expect(output.truncated).toBe(true);
		expect(output.structuredContent).toMatchObject({
			truncated: true,
			full_output_path: "/tmp/large-spill.txt",
		});
		const structured = output.structuredContent as { preview: string; total_bytes: number };
		expect(structured.preview).toContain("HEAD_");
		expect(structured.preview).toContain("_TAIL");
		expect(structured.total_bytes).toBeGreaterThan(4_000);
	});

	it("degrades gracefully when writing the spill file fails", async () => {
		const output = await formatBoundedToolOutput("a\n".repeat(100), {
			maxLines: 10,
			spillFile: async () => ({ error: "ENOSPC" }),
		});

		expect(output.truncated).toBe(true);
		expect(output.text).toContain("Could not save the full output: ENOSPC");
		expect(output.details).toMatchObject({ fullOutputError: "ENOSPC" });
	});

	it("counts omitted UTF-8 bytes accurately, clamps negative maxBytes, and normalizes non-JSON values", async () => {
		// 3 four-byte emoji (12 bytes) with maxBytes=4 drops all 12 bytes (neither head nor tail fits one codepoint).
		const emojiOutput = await formatBoundedToolOutput("😀😀😀", {
			maxBytes: 4,
			spillFile: async () => ({ path: "/tmp/emoji.txt" }),
		});
		expect(emojiOutput.text).toContain("[... 12 bytes omitted ...]");

		const negativeLimit = await formatBoundedToolOutput("abcdef", {
			maxBytes: -10,
			spillFile: async () => ({ path: "/tmp/neg.txt" }),
		});
		expect(negativeLimit.truncated).toBe(true);
		expect(negativeLimit.text).toContain("[... 6 bytes omitted ...]");

		const nanOutput = await formatBoundedToolOutput(Number.NaN, {
			includeStructuredContent: true,
		});
		expect(nanOutput.structuredContent).toBeNull();

		const circular: Record<string, unknown> = { label: "loop" };
		circular.self = circular;
		const circularOutput = await formatBoundedToolOutput(circular, {
			includeStructuredContent: true,
		});
		expect(typeof circularOutput.details).toBe("string");
		expect(typeof circularOutput.structuredContent).toBe("string");
	});

	it("measures compact JSON size for structuredMaxBytes and preserves outcome failure details on truncation", async () => {
		// Pretty-printed JSON is ~1,900 bytes, while compact JSON is ~560 bytes.
		const nested = {
			ok: false,
			status: "invalid",
			errors: Array.from({ length: 40 }, (_, i) => `err-${i}`),
		};
		const output = await formatBoundedToolOutput(nested, {
			maxBytes: 120,
			structuredMaxBytes: 700,
			includeStructuredContent: true,
			spillFile: async () => ({ path: "/tmp/rejection.txt" }),
		});

		expect(output.truncated).toBe(true);
		expect(output.structuredContent).toEqual(nested);
		expect(output.details).toMatchObject({
			ok: false,
			status: "invalid",
			errors: expect.arrayContaining(["err-0", "err-19"]),
		});
	});
});
