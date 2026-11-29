import { describe, expect, it, vi } from "vitest";
import { pullRequestPublicationDefaults } from "./pull-request-publication-internal.js";
import type {
	PublicationContext,
	PublicationParams,
	PublicationState,
} from "./repository-change-publication.js";

type TestParams = PublicationParams & { issueNumber?: number; issueUrl?: string };

function makeDefaults(updatePullRequestTool?: string) {
	const stubSource = vi.fn() as never;
	return pullRequestPublicationDefaults<TestParams>(
		"github",
		"GitHub",
		{
			pullRequestFeedback: stubSource,
			pullRequestTerminal: stubSource,
			issueCancelled: stubSource,
		},
		() => "default",
		(params) =>
			params.issueNumber && params.issueUrl
				? {
						origin: "issue",
						issueNumber: params.issueNumber,
						issueUrl: params.issueUrl,
						triggerLabel: "use-leitwerk",
						doneLabel: "done",
					}
				: undefined,
		"name",
		{
			id: "repair_github_checks",
			label: "GitHub checks",
			tools: ["github_get_ci_diagnostics"],
			prompt: () => "Repair CI",
		},
		{ updatePullRequestTool },
	);
}

describe("pullRequestPublicationDefaults", () => {
	it.each([
		{
			name: "uses generated copy above the issue/process footer",
			issue: { issueNumber: 1, issueUrl: "https://github.com/acme/repo/issues/1" },
			pullRequests: {
				repo: {
					title: "feat(ui): add one-click approval",
					description: "## Summary\n\nAdds one-click approval.",
				},
			},
			title: "feat(ui): add one-click approval",
			body: "## Summary\n\nAdds one-click approval.\n\nImplements https://github.com/acme/repo/issues/1\n\nLeitwerk process: agt_123",
		},
		{
			name: "falls back to the process title and footer without generated copy",
			title: "Fallback process title",
			body: "Leitwerk process: agt_123",
		},
	])("$name", async ({ issue, pullRequests, title, body }) => {
		const { adapter } = makeDefaults();
		const callIntegrationTool = vi.fn().mockResolvedValue({
			number: 42,
			html_url: "https://github.com/acme/repo/pull/42",
			merged: false,
		});
		const project = { key: "repo", workBranch: "leitwerk/change", baseBranch: "main" };
		const ctx = {
			process: { id: "agt_123", title: "Fallback process title" },
			params: { owner: "acme", repo: "repo", ...project, ...issue },
			state: { finalization: { generatedCommitMessage: null, pullRequests } },
			repo: { get: () => project },
			callIntegrationTool,
		} as unknown as PublicationContext<TestParams>;
		await adapter.ensureRequest(ctx);
		expect(callIntegrationTool).toHaveBeenCalledWith("github_ensure_pull_request", {
			projectKey: "repo",
			title,
			body,
			head: "leitwerk/change",
			base: "main",
		});
	});

	it("wires updatePullRequestTool into feedback tools and prompt only when provided", () => {
		const withUpdate = makeDefaults("github_update_pull_request").adapter;
		const withoutUpdate = makeDefaults().adapter;
		const state = { prNumber: 9, feedbackIds: [{ kind: "review", id: 1 }] } as PublicationState;

		expect(withUpdate.tools.feedback).toContain("github_update_pull_request");
		expect(withUpdate.prompt("feedback", state)).toContain("github_update_pull_request");
		expect(withUpdate.prompt("feedback", state)).toContain("refresh the PR description");

		expect(withoutUpdate.tools.feedback).not.toContain("github_update_pull_request");
		expect(withoutUpdate.prompt("feedback", state)).not.toContain("refresh the PR description");
	});
});
