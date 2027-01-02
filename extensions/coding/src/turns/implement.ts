import type { FlowPromptContext, StructuralProcessState } from "@leitwerk-dev/process-sdk";

/** @internal */
export function buildImplementPrompt(
	ctx: Pick<
		FlowPromptContext<unknown, StructuralProcessState, "plan">,
		"prompts" | "input" | "repo"
	>,
	checkPlanFit = false,
): string {
	return `Implement this requested change:
${ctx.prompts.initial}

Repository checkouts: ${ctx.repo
		.all()
		.map((repo) => `${repo.key}: ${repo.fsPath}`)
		.join("; ")}

Follow this plan:
${ctx.input.plan}

Rules:
- ${checkPlanFit ? "Before editing, check the plan against the current checkout. Adapt without expanding the approved scope, or stop and explain why if the plan no longer fits. If it fits, " : ""}keep going until the change is complete; do any necessary additional passes without asking
- fix root causes rather than surface workarounds, match existing codebase style, and do not fix unrelated bugs or pre-existing test failures (mention them in the implementation summary instead)
- make repository changes only inside the current working directory
- run file edits, Git commands, and checks in the appropriate checkout
- follow each repository’s instructions: iterate with the narrowest relevant check first, then run every affected repository’s required validation checks before finishing; add or update focused tests following existing repository patterns without introducing new test frameworks or formatters
- leave changes uncommitted; delivery owns commits and pushes
- do not read from or write to any original source repository path outside the process workspace
- keep the number of changed files small
- when documenting, be sparse. Do not narrate the implementation or maintain a prose inventory of tests, helpers, internal environment variables, or cleanup mechanics.
- publish the implementation summary when done, reporting the checks run and their outcomes for each affected repository and noting any skipped check with its reason; never claim a check passed without running it`;
}
