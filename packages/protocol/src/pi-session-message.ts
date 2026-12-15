/** @internal */
export interface PiSessionMessageLike {
	role?: unknown;
	content?: unknown;
	details?: unknown;
	toolCallId?: unknown;
	toolName?: unknown;
	isError?: unknown;
	usage?: unknown;
}

/** @internal */
export interface PiSessionMessageEntryLike {
	type?: unknown;
	message?: unknown;
}

/** @internal */
export function isPiSessionMessageEntryType<
	TEntry extends {
		/** @internal */
		type?: unknown;
	},
>(entry: TEntry | undefined): entry is TEntry & { type: "message" } {
	return entry?.type === "message";
}

/** @internal */
export function isPiSessionMessageRecord(value: unknown): value is PiSessionMessageLike {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** @internal */
export function isPiSessionMessageEntryWithRecord<TEntry extends PiSessionMessageEntryLike>(
	entry: TEntry | undefined,
): entry is TEntry & { type: "message"; message: NonNullable<TEntry["message"]> } {
	return isPiSessionMessageEntryType(entry) && isPiSessionMessageRecord(entry.message);
}

/** @internal */
export function extractPiSessionMessageText(content: unknown): string {
	if (typeof content === "string") {
		return content;
	}
	if (!Array.isArray(content)) {
		return "";
	}
	return content
		.map((block) => {
			if (typeof block !== "object" || block === null || Array.isArray(block)) {
				return "";
			}
			const record = block as { type?: unknown; text?: unknown };
			return record.type === "text" && typeof record.text === "string" ? record.text : "";
		})
		.join("");
}
