import { describe, expect, it } from "vitest";
import { repositoryChangeStateCodec } from "./repository-change-state-internal.js";

describe("repositoryChangeStateCodec", () => {
	it("keeps the generated commit message and drops retired finalization fields", () => {
		const state = repositoryChangeStateCodec.parse({
			finalization: {
				generatedCommitMessage: "feat: publish change",
				expectedPostConflictHeadSha: "obsolete",
				usedConflictResolution: true,
				finalizedHeadSha: "obsolete",
			},
		});

		expect(state.finalization).toEqual({ generatedCommitMessage: "feat: publish change" });
	});

	it("preserves per-repository pull request titles and descriptions", () => {
		const state = repositoryChangeStateCodec.parse({
			finalization: {
				generatedCommitMessage: null,
				commitMessages: { repo: "feat: ship" },
				pullRequestTitles: { repo: "feat: ship" },
				pullRequestDescriptions: { repo: "Summary of changes." },
			},
		});

		expect(state.finalization).toEqual({
			generatedCommitMessage: null,
			commitMessages: { repo: "feat: ship" },
			pullRequestTitles: { repo: "feat: ship" },
			pullRequestDescriptions: { repo: "Summary of changes." },
		});
	});
});
