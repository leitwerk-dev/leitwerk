import { describe, expect, it, vi } from "vitest";
import { pullRequestPublicationDefaults } from "./pull-request-publication-internal.js";
import type {
	PublicationContext,
	PublicationParams,
	PublicationState,
} from "./repository-change-publication.js";

type TestParams = PublicationParams & {
	issueNumber?: number;
	issueUrl?: string;
	triggerLabel?: string;
	doneLabel?: string;
};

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
						triggerLabel: params.triggerLabel ?? "use-leitwerk",
						doneLabel: params.doneLabel ?? "done",
					}
				: undefined,
		"name",
		{
			id: "repair_github_checks",
			label: "GitHub checks",
			tools: ["github_get_ci_diagnostics"],
			prompt: () => "Repair CI",
		},
		updatePullRequestTool ? { updatePullRequestTool } : undefined,
	);
}

describe("pullRequestPublicationDefaults", () => {
	it("uses generated PR title and description above the issue/process footer", async () => {
		const { adapter } = makeDefaults("github_update_pull_request");
		const callIntegrationTool = vi.fn().mockResolvedValue({
			number: 42,
			html_url: "https://github.com/acme/repo/pull/42",
			merged: false,
		});
		const ctx = {
			process: { id: "agt_123", title: "Fallback process title" },
			params: {
				owner: "acme",
				repo: "repo",
				workBranch: "leitwerk/issue-1",
				baseBranch: "main",
				issueNumber: 1,
				issueUrl: "https://github.com/acme/repo/issues/1",
			},
			state: {
				finalization: {
					generatedCommitMessage: null,
					pullRequestTitles: { repo: "feat(ui): add one-click approval" },
					pullRequestDescriptions: {
						repo: "## Summary\n\nAdds one-click approval with optional settings.",
					},
				},
			},
			repo: {
				get: () => ({ key: "repo", workBranch: "leitwerk/issue-1", baseBranch: "main" }),
			},
			callIntegrationTool,
		} as unknown as PublicationContext<never>;

		await adapter.ensureRequest(ctx);

		expect(callIntegrationTool).toHaveBeenCalledWith("github_ensure_pull_request", {
			projectKey: "repo",
			title: "feat(ui): add one-click approval",
			body: "## Summary\n\nAdds one-click approval with optional settings.\n\nImplements https://github.com/acme/repo/issues/1\n\nLeitwerk process: agt_123",
			head: "leitwerk/issue-1",
			base: "main",
		});
	});

	it("falls back to process title and footer when generated PR copy is absent", async () => {
		const { adapter } = makeDefaults();
		const callIntegrationTool = vi.fn().mockResolvedValue({
			number: 43,
			html_url: "https://github.com/acme/repo/pull/43",
			merged: false,
		});
		const ctx = {
			process: { id: "agt_456", title: "Fallback process title" },
			params: {
				owner: "acme",
				repo: "repo",
				workBranch: "leitwerk/change",
				baseBranch: "main",
			},
			state: { finalization: { generatedCommitMessage: null } },
			repo: {
				get: () => ({ key: "repo", workBranch: "leitwerk/change", baseBranch: "main" }),
			},
			callIntegrationTool,
		} as unknown as PublicationContext<never>;

		await adapter.ensureRequest(ctx);

		expect(callIntegrationTool).toHaveBeenCalledWith("github_ensure_pull_request", {
			projectKey: "repo",
			title: "Fallback process title",
			body: "Leitwerk process: agt_456",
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
