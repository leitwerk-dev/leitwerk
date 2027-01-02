import path from "node:path";

const AGGREGATED_AGENTS_HEADER = [
	"The repository instructions below are aggregated across process checkouts.",
	"Each `<!-- source: <repo>/<path> -->` block applies only to the directory tree containing that file.",
	"When instructions conflict within a repository, files deeper in the directory tree take precedence over shallower ones.",
	"Explicit system and active-turn instructions always take precedence over repository instructions.",
].join("\n");

function normalizeRelativePath(filePath: string): string {
	const normalized = path.posix
		.normalize(filePath.replace(/\\/g, "/"))
		.replace(/^(\.\/)+/, "")
		.replace(/^\/+/, "")
		.replace(/\/+$/, "");
	return normalized === "." ? "" : normalized;
}

function pathDepth(normalizedPath: string): number {
	return normalizedPath === "" ? 0 : normalizedPath.split("/").length - 1;
}

export function compareAgentsMdSources(
	a: { componentKey: string; filePath: string },
	b: { componentKey: string; filePath: string },
): number {
	const byComponent = a.componentKey.localeCompare(b.componentKey);
	if (byComponent !== 0) return byComponent;
	const aPath = normalizeRelativePath(a.filePath);
	const bPath = normalizeRelativePath(b.filePath);
	const byDepth = pathDepth(aPath) - pathDepth(bPath);
	if (byDepth !== 0) return byDepth;
	return aPath.localeCompare(bPath);
}

export function formatProvenanceMarker(componentKey: string, filePath: string): string {
	const normalizedPath = normalizeRelativePath(filePath);
	return `<!-- source: ${componentKey}/${normalizedPath} -->`;
}

export function aggregateAgentsMd(
	sources: Array<{ componentKey: string; filePath: string; content: string }>,
): string {
	const sorted = sources
		.filter((source) => source.content.trim() !== "")
		.sort(compareAgentsMdSources);
	if (sorted.length === 0) {
		return "";
	}
	const parts: string[] = [AGGREGATED_AGENTS_HEADER];
	for (const s of sorted) {
		parts.push(formatProvenanceMarker(s.componentKey, s.filePath));
		parts.push(s.content.trimEnd());
	}
	return `${parts.join("\n\n").trimEnd()}\n`;
}

export function collectSkills(
	sources: Array<{ componentKey: string; skillId: string; content: string }>,
): Map<string, { content: string; source: string }> {
	const out = new Map<string, { content: string; source: string }>();
	for (const { skillId, componentKey, content } of sources) {
		const winner = out.get(skillId);
		if (!winner || componentKey.localeCompare(winner.source) < 0) {
			out.set(skillId, { content, source: componentKey });
		}
	}
	return out;
}
