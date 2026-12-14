import { get } from "svelte/store";
import { keyboardShortcutHelpOpen } from "./keyboard-shortcuts-help.js";

export function isTextEntryTarget(target: EventTarget | null): boolean {
	if (!(target instanceof HTMLElement)) {
		return false;
	}

	if (target.isContentEditable) {
		return true;
	}

	const tagName = target.tagName.toLowerCase();
	return tagName === "input" || tagName === "textarea" || tagName === "select";
}

export function isPlainShortcut(event: KeyboardEvent): boolean {
	return !event.metaKey && !event.ctrlKey && !event.altKey;
}

export function shouldIgnorePlainShortcut(event: KeyboardEvent): boolean {
	return (
		event.defaultPrevented ||
		get(keyboardShortcutHelpOpen) ||
		isTextEntryTarget(event.target) ||
		!isPlainShortcut(event)
	);
}

/**
 * True when the event target is an interactive control that has its own native
 * activation (button, link, summary, or an explicit button role). Window-level
 * key shortcuts must not steal keys like Enter/Space from these elements.
 */
export function isInteractiveTarget(target: EventTarget | null): boolean {
	if (!(target instanceof HTMLElement)) {
		return false;
	}
	return target.closest('button, a[href], summary, [role="button"]') !== null;
}

const FOCUSABLE_SELECTOR =
	'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** @internal */
export function trapTabFocus(container: HTMLElement, event: KeyboardEvent) {
	if (event.key !== "Tab") return;
	const focusable = [...container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)].filter(
		(element) => element.getClientRects().length > 0,
	);
	const first = focusable[0];
	const last = focusable.at(-1);
	if (first && document.activeElement !== (event.shiftKey ? first : last)) return;
	event.preventDefault();
	((event.shiftKey ? last : first) ?? container).focus();
}

/** @internal */
export function dismissPopoverOnClickOrEscape(
	panel: HTMLElement,
	trigger: HTMLElement | null | undefined,
	close: (restoreFocus: boolean) => void,
) {
	const click = ({ target }: MouseEvent) => {
		if (target instanceof Node && !panel.contains(target) && !trigger?.contains(target))
			close(false);
	};
	const handleEscape = (event: KeyboardEvent) => {
		if (
			event.key !== "Escape" ||
			event.defaultPrevented ||
			(event.target instanceof Element && event.target.closest("dialog[open]"))
		)
			return;
		event.preventDefault();
		event.stopPropagation();
		close(true);
	};
	document.addEventListener("click", click, true);
	document.addEventListener("keydown", handleEscape, true);
	return () => {
		document.removeEventListener("click", click, true);
		document.removeEventListener("keydown", handleEscape, true);
	};
}
