import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentToolResult, TruncationResult } from "@earendil-works/pi-coding-agent";

/** Programmatic structured-output limit (e.g. Pi Code Mode), matching Pi's bash tool. @internal */
export const TOOL_STRUCTURED_OUTPUT_MAX_BYTES = 1024 * 1024;

const OUTPUT_FILE_MODE = 0o600;
const OUTPUT_FILE_PREFIX = "leitwerk-tool-output";
const MAX_PRESERVED_ERROR_COUNT = 20;
const MAX_PRESERVED_ERROR_CHARS = 500;

/** @internal */
export type ToolOutputSpillResult = { path: string } | { error: string };

/** @internal */
export interface BoundedToolOutputOptions {
	maxBytes?: number;
	maxLines?: number;
	structuredMaxBytes?: number;
	includeStructuredContent?: boolean;
	spillFile?: (text: string) => Promise<ToolOutputSpillResult>;
}

/** @internal */
export type ToolStructuredContent = Exclude<
	AgentToolResult<unknown>["structuredContent"],
	undefined
>;

/** @internal */
export interface BoundedToolOutput {
	text: string;
	truncated: boolean;
	details: unknown;
	structuredContent?: ToolStructuredContent;
}

function trySerializeCompactJson(value: unknown): string | null {
	try {
		const serialized = JSON.stringify(value);
		return serialized === undefined ? null : serialized;
	} catch {
		return null;
	}
}

function toStructuredJsonValue(
	value: unknown,
	compactJson: string | null,
	fallbackText: string,
): ToolStructuredContent {
	if (value === null || typeof value === "string" || typeof value === "boolean") {
		return value;
	}
	if (typeof value === "number") {
		return Number.isFinite(value) ? value : null;
	}
	if (compactJson !== null) {
		return JSON.parse(compactJson) as ToolStructuredContent;
	}
	return fallbackText;
}

function preserveFailureControlDetails(result: unknown): Record<string, unknown> {
	if (typeof result !== "object" || result === null || Array.isArray(result)) {
		return {};
	}
	const record = result as Record<string, unknown>;
	if (record.ok !== false) {
		return {};
	}
	return {
		ok: false,
		...(typeof record.status === "string" ? { status: record.status } : {}),
		...(Array.isArray(record.errors)
			? {
					errors: record.errors
						.filter((entry): entry is string => typeof entry === "string")
						.slice(0, MAX_PRESERVED_ERROR_COUNT)
						.map((entry) => entry.slice(0, MAX_PRESERVED_ERROR_CHARS)),
				}
			: {}),
	};
}

/** @internal */
export function stringifyToolResult(result: unknown): string {
	if (typeof result === "string") {
		return result;
	}
	if (result === undefined) {
		return "ok";
	}
	try {
		return JSON.stringify(result, null, 2);
	} catch {
		return String(result);
	}
}

/** Write full truncated output to a private temp file, mirroring Pi's output-files helper. @internal */
export async function writeToolOutputSpillFile(text: string): Promise<ToolOutputSpillResult> {
	const filePath = path.join(
		tmpdir(),
		`${OUTPUT_FILE_PREFIX}-${randomBytes(8).toString("hex")}.txt`,
	);
	try {
		await writeFile(filePath, text, { mode: OUTPUT_FILE_MODE, flag: "wx" });
		return { path: filePath };
	} catch (error) {
		return { error: error instanceof Error ? error.message : String(error) };
	}
}

function sliceUtf8HeadAndTail(
	text: string,
	maxBytes: number,
): { text: string; omittedBytes: number } {
	const limit = Math.max(0, Math.floor(maxBytes));
	const buffer = Buffer.from(text, "utf8");
	if (buffer.length <= limit) {
		return { text, omittedBytes: 0 };
	}
	const headBytes = Math.floor(limit / 2);
	const tailBytes = limit - headBytes;
	const headText = new TextDecoder("utf-8").decode(buffer.subarray(0, headBytes), {
		stream: true,
	});
	let tailStart = buffer.length - tailBytes;
	while (tailStart < buffer.length && (buffer[tailStart] & 0xc0) === 0x80) {
		tailStart += 1;
	}
	const tailText = new TextDecoder("utf-8").decode(buffer.subarray(tailStart));
	const keptBytes = Buffer.byteLength(headText, "utf8") + Buffer.byteLength(tailText, "utf8");
	const omittedBytes = Math.max(0, buffer.length - keptBytes);
	return {
		text: `${headText}\n\n[... ${omittedBytes} bytes omitted ...]\n\n${tailText}`,
		omittedBytes,
	};
}

function formatTruncationNotice(
	truncation: TruncationResult,
	spilled: ToolOutputSpillResult,
	maxBytes: number,
	formatSize: (bytes: number) => string,
): string {
	const fullOutput =
		"path" in spilled
			? `Full output: ${spilled.path} (read with offset/limit)`
			: `Could not save the full output: ${spilled.error}`;
	if (truncation.firstLineExceedsLimit) {
		return `[Showing head and tail within ${formatSize(maxBytes)} limit (${formatSize(truncation.totalBytes)} total). ${fullOutput}]`;
	}
	if (truncation.truncatedBy === "lines") {
		return `[Showing lines 1-${truncation.outputLines} of ${truncation.totalLines}. ${fullOutput}]`;
	}
	return `[Showing lines 1-${truncation.outputLines} of ${truncation.totalLines} (${formatSize(truncation.outputBytes)} of ${formatSize(truncation.totalBytes)}, ${formatSize(maxBytes)} limit). ${fullOutput}]`;
}

/**
 * Bound custom and integration tool output using Pi's line/byte limits and temp-file spilling,
 * while optionally keeping structured content up to Pi's 1 MiB programmatic budget for Code Mode.
 * @internal
 */
export async function formatBoundedToolOutput(
	result: unknown,
	options: BoundedToolOutputOptions = {},
): Promise<BoundedToolOutput> {
	const { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize, truncateHead } = await import(
		"@earendil-works/pi-coding-agent"
	);
	const maxBytes = Math.max(0, Math.floor(options.maxBytes ?? DEFAULT_MAX_BYTES));
	const maxLines = Math.max(1, Math.floor(options.maxLines ?? DEFAULT_MAX_LINES));
	const structuredMaxBytes = Math.max(
		0,
		Math.floor(options.structuredMaxBytes ?? TOOL_STRUCTURED_OUTPUT_MAX_BYTES),
	);
	const spillFile = options.spillFile ?? writeToolOutputSpillFile;
	const rawText = stringifyToolResult(result);
	const compactJson = trySerializeCompactJson(result);
	const truncation = truncateHead(rawText, { maxBytes, maxLines });

	if (!truncation.truncated) {
		const safeDetails = result === undefined || compactJson !== null ? result : rawText;
		return {
			text: rawText,
			truncated: false,
			details: safeDetails,
			...(options.includeStructuredContent
				? { structuredContent: toStructuredJsonValue(result, compactJson, rawText) }
				: {}),
		};
	}

	const spilled = await spillFile(rawText);
	const body = truncation.firstLineExceedsLimit
		? sliceUtf8HeadAndTail(rawText, maxBytes).text
		: truncation.content;
	const notice = formatTruncationNotice(truncation, spilled, maxBytes, formatSize);
	const details = {
		...preserveFailureControlDetails(result),
		truncation,
		...("path" in spilled ? { fullOutputPath: spilled.path } : { fullOutputError: spilled.error }),
	};

	let structuredContent: ToolStructuredContent | undefined;
	if (options.includeStructuredContent) {
		const structuredBytes =
			compactJson !== null ? Buffer.byteLength(compactJson, "utf8") : truncation.totalBytes;
		if (structuredBytes <= structuredMaxBytes) {
			structuredContent = toStructuredJsonValue(result, compactJson, rawText);
		} else {
			const preview = sliceUtf8HeadAndTail(rawText, structuredMaxBytes).text;
			structuredContent = {
				truncated: true,
				preview,
				total_bytes: truncation.totalBytes,
				...("path" in spilled
					? { full_output_path: spilled.path }
					: { full_output_error: spilled.error }),
			};
		}
	}

	return {
		text: `${body}\n\n${notice}`,
		truncated: true,
		details,
		...(options.includeStructuredContent ? { structuredContent } : {}),
	};
}
