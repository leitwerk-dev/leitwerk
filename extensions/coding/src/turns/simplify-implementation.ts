import type { FlowPromptContext, StructuralProcessState } from "@leitwerk-dev/process-sdk";

/** @internal */
export function buildStreamlinedSimplificationPrompt(
	ctx: FlowPromptContext<unknown, StructuralProcessState>,
): string {
	return `Review all uncommitted changes made by this implementation only (staged, unstaged, or untracked). In each checkout, consider only files this implementation created or modified. Ignore pre-existing changes and unrelated code, even in the same file. If ownership is unclear, skip it.
Suggest small changes that make the implementation easier to understand, not just shorter. Name the file for each finding.

Apply this instruction to each checkout: ${ctx.repo
		.all()
		.map((repo) => `${repo.key}: ${repo.fsPath}`)
		.join(
			"; ",
		)}. Label findings by repository. Inspect read-only; do not edit, stage, commit, or push. Publish findings even when there are none.`;
}
