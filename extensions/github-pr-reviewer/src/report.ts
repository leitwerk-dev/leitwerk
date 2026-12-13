import { record } from "./scope.js";

const categories = ["Security", "Correctness", "Compatibility"] as const;
const severities = ["BLOCKER", "MAJOR", "MINOR"] as const;
const sides = ["LEFT", "RIGHT"] as const;

/** @internal */
export const findingProperties = {
	id: { type: "string" },
	category: { type: "string", enum: categories },
	severity: { type: "string", enum: severities },
	title: { type: "string" },
	detail: { type: "string" },
	suggestion: { type: "string" },
	path: { type: "string" },
	line: { type: "number" },
	side: { type: "string", enum: sides },
} as const;

/** @internal */
export type Finding = {
	-readonly [K in keyof typeof findingProperties]: (typeof findingProperties)[K] extends {
		enum: readonly (infer V)[];
	}
		? V
		: (typeof findingProperties)[K]["type"] extends "number"
			? number
			: string;
};

/** @internal */
export interface OpenFinding extends Finding {
	commentId?: number;
	commentNodeId?: string;
}

/** @internal */
export interface Report {
	complete: boolean;
	findings: Finding[];
	testGaps: string[];
	priorFindingResolutions: Array<{ findingId: string; resolved: boolean; explanation: string }>;
}

/** @internal */
export const escapeReviewMarkers = (text: string) =>
	text.replace(/<!--\s*leitwerk-/gi, "&lt;!-- leitwerk-");

/** @internal */
export function parseReport(input: unknown, prior: OpenFinding[]): Report {
	const value = record(input);
	function text(value: unknown, limit: number): string {
		const normalized = typeof value === "string" ? escapeReviewMarkers(value.trim()) : "";
		if (!normalized || normalized.length > limit)
			throw new Error(`Use nonempty review text of at most ${limit} characters`);
		return normalized;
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
	const pending = new Map(prior.map(({ id }, index) => [id, index]));
	const ids = new Set<string>();
	const findings = value.findings.map((entry): Finding => {
		const f = record(entry);
		const id = text(f.id, 40);
		if (!/^[a-z0-9_-]+$/i.test(id) || ids.has(id) || pending.has(id))
			throw new Error("Findings must have unique IDs distinct from prior findings");
		ids.add(id);
		const category = categories.find((value) => value === f.category);
		const severity = severities.find((value) => value === f.severity);
		const side = sides.find((value) => value === f.side);
		if (!category || !severity) throw new Error("Unknown finding category or severity");
		if (!side || typeof f.line !== "number" || !Number.isSafeInteger(f.line) || f.line <= 0)
			throw new Error("Use a LEFT/RIGHT side and a positive line number");
		if (
			typeof f.path !== "string" ||
			!f.path.length ||
			f.path.length > 1024 ||
			f.path.includes("\0")
		)
			throw new Error("Use a nonempty repository path of at most 1024 characters");
		return {
			id,
			category,
			severity,
			side,
			line: f.line,
			path: f.path,
			title: text(f.title, 140),
			detail: text(f.detail, 1000),
			suggestion: text(f.suggestion, 600),
		};
	});
	if (findings.filter(({ severity }) => severity === "MINOR").length > 3)
		throw new Error("Report at most 3 MINOR findings");
	const priorFindingResolutions: Report["priorFindingResolutions"] = [];
	for (const entry of value.priorFindingResolutions) {
		const { findingId, resolved, explanation } = record(entry);
		const index = typeof findingId === "string" ? pending.get(findingId) : undefined;
		if (typeof findingId !== "string" || index === undefined || typeof resolved !== "boolean")
			throw new Error("Reassess each prior finding once");
		pending.delete(findingId);
		priorFindingResolutions[index] = { findingId, resolved, explanation: text(explanation, 600) };
	}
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
