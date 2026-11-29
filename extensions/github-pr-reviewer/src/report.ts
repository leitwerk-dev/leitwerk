import { record } from "./scope.js";

/** @internal */
export interface Finding {
	id: string;
	category: "Security" | "Correctness" | "Compatibility";
	severity: "BLOCKER" | "MAJOR" | "MINOR";
	title: string;
	detail: string;
	suggestion: string;
	path: string;
	line: number;
	side: "LEFT" | "RIGHT";
}

/** @internal */
export interface OpenFinding extends Finding {
	commentId?: number;
	commentNodeId?: string;
	threadNodeId?: string;
}

/** @internal */
export interface Report {
	complete: boolean;
	findings: Finding[];
	testGaps: string[];
	priorFindingResolutions: Array<{ findingId: string; resolved: boolean; explanation: string }>;
}

/** @internal */
export function parseReport(input: unknown, prior: OpenFinding[]): Report {
	const value = record(input);
	function text(value: unknown, limit: number): string {
		if (typeof value !== "string" || !value.trim() || value.length > limit)
			throw new Error(`Use nonempty review text of at most ${limit} characters`);
		// Marker namespaces are reserved for server-authored receipts.
		return value.trim().replace(/<!--\s*leitwerk-/gi, "&lt;!-- leitwerk-");
	}
	if (
		typeof value.complete !== "boolean" ||
		!Array.isArray(value.findings) ||
		value.findings.length > 8 ||
		!Array.isArray(value.testGaps) ||
		value.testGaps.length > 8 ||
		!Array.isArray(value.priorFindingResolutions)
	)
		throw new Error(
			"Provide complete, at most 8 findings and test gaps, and priorFindingResolutions",
		);
	const ids = new Set(prior.map(({ id }) => id));
	const findings = value.findings.map((entry): Finding => {
		const f = record(entry);
		const id = text(f.id, 40);
		if (!/^[a-z0-9_-]+$/i.test(id) || ids.has(id))
			throw new Error("Findings must have unique IDs distinct from prior findings");
		ids.add(id);
		if (f.category !== "Security" && f.category !== "Correctness" && f.category !== "Compatibility")
			throw new Error("Unknown finding category");
		if (f.severity !== "BLOCKER" && f.severity !== "MAJOR" && f.severity !== "MINOR")
			throw new Error("Unknown finding severity");
		if (
			(f.side !== "LEFT" && f.side !== "RIGHT") ||
			typeof f.line !== "number" ||
			!Number.isSafeInteger(f.line) ||
			f.line <= 0
		)
			throw new Error("Use a LEFT/RIGHT side and a positive line number");
		return {
			id,
			category: f.category,
			severity: f.severity,
			side: f.side,
			line: f.line,
			path: text(f.path, 1024),
			title: text(f.title, 140),
			detail: text(f.detail, 1000),
			suggestion: text(f.suggestion, 600),
		};
	});
	if (findings.filter(({ severity }) => severity === "MINOR").length > 3)
		throw new Error("Report at most 3 MINOR findings");
	const pending = new Set(prior.map(({ id }) => id));
	const priorFindingResolutions = value.priorFindingResolutions.map((entry) => {
		const item = record(entry);
		if (
			typeof item.findingId !== "string" ||
			!pending.delete(item.findingId) ||
			typeof item.resolved !== "boolean"
		)
			throw new Error("Reassess each prior finding once");
		return {
			findingId: item.findingId,
			resolved: item.resolved,
			explanation: text(item.explanation, 600),
		};
	});
	if (pending.size) throw new Error("Reassess all prior findings");
	return {
		complete: value.complete,
		findings,
		testGaps: value.testGaps.map((gap) => text(gap, 400)),
		priorFindingResolutions,
	};
}

/** @internal */
export const blocking = (finding: Finding) => finding.severity !== "MINOR";

/** @internal */
export const anchorKey = ({ path, side, line }: Pick<Finding, "path" | "side" | "line">) =>
	JSON.stringify([path, side, line]);

/** @internal */
export const findingBody = (f: Finding) =>
	`**${f.severity} · ${f.category} — ${f.title}**\n\n${f.detail}\n\n**Suggested fix:** ${f.suggestion}`;
