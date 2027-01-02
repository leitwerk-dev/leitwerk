import * as v from "valibot";
import type { ProcessBrowseRequest } from "./api.js";
import { processBrowserViewSchema } from "./process-browser.js";

const visitSchema = v.object({
	view: processBrowserViewSchema,
	query: v.string(),
	count: v.pipe(v.number(), v.integer(), v.minValue(1)),
	position: v.object({
		key: v.string(),
		index: v.pipe(v.number(), v.integer(), v.minValue(0)),
		offset: v.number(),
		scrollTop: v.number(),
		focus: v.nullable(v.picklist(["link", "menu"])),
		focusKey: v.optional(v.string()),
	}),
});
type BrowserPosition = v.InferOutput<typeof visitSchema>["position"];

function rowKey(row: HTMLElement) {
	return row.dataset.processBrowserRow ?? "";
}

// On narrow screens the document scrolls; desktop has a dedicated table scroller.
function scrollContainer(table: HTMLElement) {
	return table.scrollHeight > table.clientHeight ? table : (document.scrollingElement ?? table);
}

/** @internal */
export function captureBrowserPosition(
	table: HTMLElement,
	target: Element | null = document.activeElement,
): BrowserPosition | null {
	const scroller = scrollContainer(table);
	const focused = target && table.contains(target) ? target : null;
	if (!focused && !scroller.scrollTop) return null;
	const rect = table.getBoundingClientRect();
	const top = scroller === table ? rect.top : 0;
	const bottom = scroller === table ? rect.bottom : window.innerHeight;
	// Wheel and touch scrolling can leave keyboard focus far from the visible rows.
	const focusRow = focused?.closest<HTMLElement>("[data-process-browser-row]");
	const bounds = focusRow?.getBoundingClientRect();
	const rowAt = (y: number) =>
		document
			.elementFromPoint?.(rect.left + rect.width / 2, y)
			?.closest<HTMLElement>("[data-process-browser-row]");
	// On mobile even the last pixel of a focused row can sit behind the
	// sticky header. Hit testing accounts for its height and the safe area.
	const offscreen =
		bounds?.height &&
		(bounds.bottom <= top ||
			bounds.top >= bottom ||
			(scroller !== table && rowAt(Math.min(bottom, bounds.bottom) - 1) !== focusRow));
	const row = focusRow && !offscreen ? focusRow : rowAt(scroller === table ? top + 1 : bottom / 2);
	if (!row || row.parentElement !== table) return null;
	return {
		key: rowKey(row),
		index: Array.prototype.indexOf.call(table.children, row),
		offset: (row === focusRow && bounds ? bounds : row.getBoundingClientRect()).top - top,
		scrollTop: scroller.scrollTop,
		focus: !focused ? null : focused.matches("a") ? "link" : "menu",
		focusKey: focusRow && focusRow !== row ? rowKey(focusRow) : undefined,
	};
}

/** @internal */
export function restoreBrowserPosition(table: HTMLElement, saved: BrowserPosition) {
	const rows = table.children;
	const nearest = rows[Math.min(saved.index, rows.length - 1)] as HTMLElement | undefined;
	if (!nearest) return;
	const findRow = (key: string) =>
		(Array.from(rows) as HTMLElement[]).find((element) => rowKey(element) === key);
	const row = rowKey(nearest) === saved.key ? nearest : (findRow(saved.key) ?? nearest);
	const scroller = scrollContainer(table);
	const top = scroller === table ? table.getBoundingClientRect().top : 0;
	const bounds = row.getBoundingClientRect();
	scroller.scrollTop = bounds.height
		? scroller.scrollTop + bounds.top - top - saved.offset
		: saved.scrollTop;

	// An async response must never move focus out of another control.
	if (saved.focus && document.activeElement === document.body) {
		const focusRow = saved.focusKey ? findRow(saved.focusKey) : row;
		if (!focusRow) return;
		const trigger =
			saved.focus === "menu" && focusRow.querySelector<HTMLElement>('[aria-haspopup="menu"]');
		(trigger || focusRow.querySelector("a"))?.focus({ preventScroll: true });
	}
}

/** @internal */
export function saveBrowserVisit(
	request: ProcessBrowseRequest,
	count: number,
	position: BrowserPosition,
) {
	const processBrowser = {
		view: {
			status: request.status,
			processType: request.processType,
			sort: { key: request.sortKey, direction: request.sortDirection },
		},
		query: request.query,
		count,
		position,
	};
	history.replaceState({ ...history.state, processBrowser }, "");
}

/** @internal */
export function readBrowserVisit() {
	const parsed = v.safeParse(visitSchema, history.state?.processBrowser);
	return parsed.success ? parsed.output : undefined;
}

/** @internal */
export function clearBrowserVisit() {
	if (!history.state?.processBrowser) return;
	const { processBrowser: _, ...state } = history.state;
	history.replaceState(state, "");
}
