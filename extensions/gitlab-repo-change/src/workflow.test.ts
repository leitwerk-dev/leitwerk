import { expect, it } from "vitest";
import { createGitLabRepoChange } from "./index.js";

it("registers the shared delivery turns and GitLab plan-MR review turns", () => {
	const { process } = createGitLabRepoChange({ docker: false });
	for (const id of [
		"generate_plan",
		"plan_decision",
		"implement",
		"simplify_implementation",
		"apply_simplification",
		"generate_commit_message",
		"deliver_change",
		"revise_from_merge_request_feedback",
		"repair_gitlab_pipeline",
		"ci_operator_action",
		"prepare_gitlab_plan_review",
		"publish_gitlab_plan_review",
		"await_gitlab_plan_review",
		"reconcile_gitlab_plan_review",
		"load_gitlab_plan_feedback",
		"revise_gitlab_plan",
		"import_approved_gitlab_plan",
	])
		expect(process.turns[id]).toBeDefined();
	const review = process.turns.await_gitlab_plan_review;
	expect(review?.kind).toBe("automatic");
	if (review?.kind === "automatic")
		expect(review.externalActions?.gitlab_plan_updated).toBeDefined();
	const turn = process.turns.plan_decision;
	expect(turn?.kind).toBe("human");
	if (turn?.kind === "human")
		expect(Object.keys(turn.actions)).toEqual(["approve_plan", "request_revision"]);
});
