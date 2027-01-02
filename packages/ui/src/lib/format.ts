import { formatProcessIdentifier, type ProcessLifecycleStatus } from "@leitwerk-dev/domain";
import { elapsedMilliseconds } from "./elapsed-time.js";

const STATUS_LABELS: Record<ProcessLifecycleStatus, string> = {
	discovered: "Queued",
	active: "Running",
	waiting: "Waiting",
	error: "Error",
	completed: "Completed",
	aborted: "Aborted",
};

export { formatProcessIdentifier as formatDefinition };
export function formatStatus(status: ProcessLifecycleStatus): string {
	return STATUS_LABELS[status] ?? status;
}

export function formatTurnId(turnId: string | null): string {
	if (!turnId) return "Unknown";
	return formatProcessIdentifier(turnId);
}

export function formatRelativeTime(
	iso: string,
	{ now = Date.now(), detailed = false }: { now?: number; detailed?: boolean } = {},
): string {
	const diffMs = now - new Date(iso).getTime();
	if (detailed && diffMs < 1000) return "Just now";
	if (diffMs < 0) return "just now";
	const seconds = Math.floor(diffMs / 1000);
	if (seconds < 60) return `${seconds}s ago`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) {
		const remainder = seconds % 60;
		return `${minutes}m${detailed && remainder ? ` ${remainder}s` : ""} ago`;
	}
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours}h ago`;
	const days = Math.floor(hours / 24);
	return `${days}d ago`;
}

/** A temporary display name until the run has a title. @internal */
export function requestExcerpt(prompt: string | null | undefined): string | null {
	const line = prompt
		?.trim()
		.split(/\r?\n|(?<=[.!?])\s+/u, 1)[0]
		.replace(/\s+/g, " ");
	if (!line) return null;
	const characters = Array.from(line);
	if (characters.length <= 72) return line;
	const short = characters.slice(0, 72).join("");
	const boundary = short.lastIndexOf(" ");
	return `${boundary > 36 ? short.slice(0, boundary) : short}…`;
}

// Construct formatters on first use and share them across rows and refreshes.
const clockOptions = {
	year: "numeric",
	month: "short",
	day: "numeric",
	hour: "2-digit",
	minute: "2-digit",
	hourCycle: "h23",
} as const;
let localDateTime: Intl.DateTimeFormat | undefined;
let localClock: Intl.DateTimeFormat | undefined;
let utcClock: Intl.DateTimeFormat | undefined;

export function formatLocalDateTime(iso: string): string {
	localDateTime ??= new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
	return localDateTime.format(new Date(iso));
}

export function formatLocalDateTime24Hour(iso: string): string {
	localClock ??= new Intl.DateTimeFormat(undefined, clockOptions);
	return localClock.format(new Date(iso));
}

export function formatUtcDateTime24Hour(iso: string): string {
	utcClock ??= new Intl.DateTimeFormat(undefined, { ...clockOptions, timeZone: "UTC" });
	return `${utcClock.format(new Date(iso))} UTC`;
}

/** @internal */
export type ProcessTerminalStatus = "completed" | "aborted";

/** @internal */
export function getProcessTerminalIcon(status: ProcessTerminalStatus): string {
	return status === "completed" ? "✓" : "✕";
}

/** @internal */
export function getProcessTerminalHeading(status: ProcessTerminalStatus): string {
	return status === "completed" ? "Completed" : "Aborted";
}

export {
	getProcessTerminalHeading as getProcessTerminalRailTitle,
	getProcessTerminalHeading as getProcessTerminalVerb,
};

/** @internal */
export function formatCompactTokenCount(count: number): string {
	return count >= 1000 ? `${(count / 1000).toFixed(1)}k` : count.toString();
}

/** @internal */
export function formatChronicleDuration(
	startedAt: string | null,
	endedAt: string | null,
): string | null {
	const elapsed = elapsedMilliseconds(startedAt, endedAt, null);
	if (elapsed === null) return null;
	if (elapsed < 100) return "<0.1s";
	if (elapsed < 60_000) return `${Number((elapsed / 1000).toFixed(1))}s`;
	const seconds = Math.floor(elapsed / 1000);
	if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
	return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
}

/** @internal */
export function formatChronicleCost(total: number): string {
	if (total > 0 && total < 0.01) return "<$0.01";
	return `$${total.toFixed(2)}`;
}
