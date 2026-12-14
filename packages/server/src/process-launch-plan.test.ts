import {
	BUILT_IN_COMMIT_MESSAGE_RULES,
	COMMIT_MESSAGE_PROJECT_METADATA_KEY,
	type ProcessLaunchConfig,
	type ProcessLaunchPlan,
} from "@leitwerk-dev/process-sdk";
import { describe, expect, it } from "vitest";
import type { CommitMessageConfig } from "./config/config-types.js";
import {
	applySubmittedProcessTitleToLaunchPlan,
	buildProcessLaunchPlan,
	MAX_PROCESS_TITLE_LENGTH,
	normalizeProcessTitleInput,
	normalizeSubmittedProcessTitle,
	scheduledLaunchOccurrenceKey,
	watcherAdmissionKey,
	withWatcherHandoffDedupKey,
} from "./process-launch-plan.js";
import { createFixtureProcess } from "./test-helpers/process-fixtures.js";

const processDef = createFixtureProcess({ id: "test", entry: "run" });
const commitMessages: CommitMessageConfig = {
	templates: {
		conventional: { rules: "Use Conventional Commits.", signoff: true },
		concise: { rules: "Use a short subject.", signoff: false },
	},
	default_template: "concise",
	repositories: { "  https://example.test/repo.git///": "conventional" },
};

function projectMetadata(repoLocator: string, config?: CommitMessageConfig) {
	const launchConfig: ProcessLaunchConfig = {
		processId: "test",
		params: {},
		projects: [{ key: "repo", repoLocator, baseBranch: "main" }],
	};
	return buildProcessLaunchPlan({
		processDef,
		launchConfig,
		launcherId: "test.launcher",
		commitMessages: config,
	}).projectInputs[0]?.metadata?.[COMMIT_MESSAGE_PROJECT_METADATA_KEY];
}

describe("process launch commit-message policy", () => {
	it.each([
		{
			name: "normalized repository override",
			locator: "https://example.test/repo.git/",
			config: commitMessages,
			expected: { templateId: "conventional", rules: "Use Conventional Commits.", signoff: true },
		},
		{
			name: "default template",
			locator: "https://example.test/other.git",
			config: commitMessages,
			expected: { templateId: "concise", rules: "Use a short subject." },
		},
		{
			name: "built-in rules",
			locator: "https://example.test/other.git",
			config: undefined,
			expected: { templateId: null, rules: BUILT_IN_COMMIT_MESSAGE_RULES },
		},
	])("pins $name", ({ locator, config, expected }) => {
		expect(projectMetadata(locator, config)).toEqual(expected);
	});
});

function createTitleLaunchPlan(title: string | null = null): ProcessLaunchPlan {
	return {
		launcherId: "test.launcher",
		processId: "test_process",
		processInput: {
			processId: "test_process",
			selectedTurnId: null,
			lifecycleStatus: "discovered",
			title,
			externalId: null,
			externalUrl: null,
			metadata: null,
			paramsJson: "{}",
			stateJson: "{}",
		},
		projectInputs: [],
		startTurnId: null,
	};
}

describe("normalizeProcessTitleInput", () => {
	it("returns null for non-string and blank values", () => {
		expect(normalizeProcessTitleInput(undefined)).toBeNull();
		expect(normalizeProcessTitleInput(null)).toBeNull();
		expect(normalizeProcessTitleInput("   ")).toBeNull();
	});

	it("trims and flattens whitespace for explicit titles", () => {
		expect(normalizeSubmittedProcessTitle("Implement sidebar")).toBe("Implement sidebar");
		expect(normalizeSubmittedProcessTitle("  Implement\n sidebar  ")).toBe("Implement sidebar");
	});

	it("caps overly long titles at the shared process-title limit", () => {
		const title = normalizeProcessTitleInput(
			"Implement a very long process title that keeps rambling past what should be persisted in compact operator-facing process lists",
		);
		expect(title).toContain("Implement a very long process title that keeps rambling");
		expect(title?.length).toBeLessThanOrEqual(MAX_PROCESS_TITLE_LENGTH);
		expect(title?.endsWith("…")).toBe(true);
	});
});

describe("applySubmittedProcessTitleToLaunchPlan", () => {
	it("keeps the existing launch plan title when no submitted title was provided", () => {
		const launchPlan = createTitleLaunchPlan("Existing title");
		expect(
			applySubmittedProcessTitleToLaunchPlan(launchPlan, {
				title: "New title",
				titleProvided: false,
			}),
		).toBe(launchPlan);
	});

	it("replaces the launch plan title when a submitted title is provided", () => {
		const launchPlan = createTitleLaunchPlan("Existing title");
		expect(
			applySubmittedProcessTitleToLaunchPlan(launchPlan, {
				title: "Submitted title",
				titleProvided: true,
			}),
		).toMatchObject({
			processInput: {
				title: "Submitted title",
			},
		});
	});

	it("clears the launch plan title when a blank submitted title normalized to null is provided", () => {
		const launchPlan = createTitleLaunchPlan("Existing title");
		expect(
			applySubmittedProcessTitleToLaunchPlan(launchPlan, {
				title: null,
				titleProvided: true,
			}),
		).toMatchObject({
			processInput: {
				title: null,
			},
		});
	});
});

describe("launch idempotency keys", () => {
	it("keeps watcher admission and process handoff keys equal but independently applied", () => {
		const key = watcherAdmissionKey(" source:event:1 ");
		const plan = withWatcherHandoffDedupKey({ processId: "demo" } as never, key);

		expect(key).toBe("source:event:1");
		expect(plan).toMatchObject({ handoffDedupKey: "source:event:1" });
	});

	it("identifies a scheduled occurrence without mutable row revision data", () => {
		expect(
			scheduledLaunchOccurrenceKey({
				futureExecutionId: "fut_1",
				nextRunAt: "2027-04-25T09:00:00.000Z",
			}),
		).toBe("scheduled:fut_1:2027-04-25T09:00:00.000Z");
	});

	it("rejects empty watcher keys", () => {
		expect(() => watcherAdmissionKey("  ")).toThrow("must not be empty");
	});
});
