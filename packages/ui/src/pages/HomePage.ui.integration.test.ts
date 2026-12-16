// @vitest-environment jsdom

import type { UiLauncherSummary } from "@leitwerk-dev/protocol/http-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	fetchLauncherDefaults,
	fetchLauncherModelConfigPreview,
	fetchLauncherOptions,
	fetchLaunchers,
	fetchProcessSidebar,
	launchLauncher,
	previewCronExpression,
	updateScheduledLaunch,
} from "../lib/api.js";
import { consumePendingRetryConfig } from "../lib/retry-config.svelte.js";
import { buildCreateProcessPath, navigate } from "../lib/router.svelte";
import { mountTest, unmountTests } from "../test-support/mount.js";
import { flushUi as flush, waitForSelector } from "../test-support/wait.js";
import HomePage from "./HomePage.svelte";

const launcherModelConfigSchema = {
	availableProfiles: [
		{
			id: "claude_fast",
			label: "claude_fast — anthropic/claude-sonnet-4-20250514",
			description: "Thinking level: medium",
			availability: "available",
		},
		{
			id: "local_qwen",
			label: "local_qwen — ollama/qwen2.5-coder:14b",
			description: "Thinking level: low",
			availability: "available",
		},
	],
	llmTurns: [{ turnId: "draft_plan", description: "Draft plan" }],
} as const;

const launcherProcessFlow = {
	processId: "test-process",
	entryTurnIds: ["draft_plan"],
	spine: ["draft_plan", "commit"],
	nodes: [
		{
			turnId: "draft_plan",
			description: "Draft plan",
			turnType: "llm" as const,
			role: "spine" as const,
			spineIndex: 0,
			anchorTurnId: null,
			isEntry: true,
		},
		{
			turnId: "commit",
			description: "Commit",
			turnType: "automatic" as const,
			role: "spine" as const,
			spineIndex: 1,
			anchorTurnId: null,
			isEntry: false,
		},
	],
	edges: [
		{
			from: "draft_plan",
			to: "commit",
			lifecycleStatus: null,
			kind: "forward" as const,
			label: "plan_saved",
		},
		{
			from: "commit",
			to: null,
			lifecycleStatus: "completed" as const,
			kind: "terminal" as const,
			label: null,
		},
	],
	endStates: [
		{ lifecycleStatus: "aborted" as const, synthetic: true },
		{ lifecycleStatus: "completed" as const, synthetic: false },
	],
} as const;

const launchers: UiLauncherSummary[] = [
	{
		id: "launcher-a",
		processId: "test-process",
		displayName: "Test Process",
		label: "Launcher A",
		description: "Primary launcher",
		card: { title: "Launcher A", description: "Primary launcher" },
		launchConfigSchema: {
			id: "launcher-a-form",
			title: "Launcher A",
			fields: [{ id: "repoPath", label: "Repo Path", kind: "text", required: true }],
			submitLabel: "Launch",
		},
		modelConfigSchema: launcherModelConfigSchema,
		processFlow: launcherProcessFlow,
		skills: [{ id: "review", label: "Review", description: "Review the change" }],
	},
	{
		id: "launcher-b",
		processId: "test-process",
		displayName: "Test Process",
		label: "Launcher B",
		description: "Secondary launcher",
		card: { title: "Launcher B", description: "Secondary launcher" },
		launchConfigSchema: {
			id: "launcher-b-form",
			title: "Launcher B",
			fields: [{ id: "repoPath", label: "Repo Path", kind: "text", required: true }],
			submitLabel: "Launch",
		},
	},
];

vi.mock("../lib/api.js", () => ({
	fetchLaunchers: vi.fn(),
	fetchProcessSidebar: vi.fn().mockResolvedValue({ types: [] }),
	fetchLauncherDefaults: vi.fn(),
	fetchLauncherModelConfigPreview: vi.fn(),
	fetchLauncherOptions: vi.fn(),
	launchLauncher: vi.fn(),
	fetchLaunchRun: vi.fn().mockResolvedValue({ status: "preparing", steps: [] }),
	previewCronExpression: vi.fn(),
	updateScheduledLaunch: vi.fn(),
	validateLauncher: vi.fn().mockResolvedValue([]),
}));

vi.mock("../lib/retry-config.svelte.js", () => ({
	consumePendingRetryConfig: vi.fn(),
}));

vi.mock("../lib/router.svelte", () => ({
	buildFutureLaunchPath: vi.fn(
		(futureExecutionId: string) => `/future-launches/${futureExecutionId}`,
	),
	buildCreateProcessPath: vi.fn((launcherId?: string | null) =>
		launcherId ? `/processes/new?launcher=${launcherId}` : "/processes/new",
	),
	buildProcessPath: vi.fn((instanceId: string) => `/processes/${instanceId}`),
	navigate: vi.fn(),
}));

vi.mock("../lib/process-launch-notices.svelte", () => ({
	queueProcessLaunchNotice: vi.fn(),
}));

vi.mock("../lib/ws.svelte", () => ({
	wsStore: {
		subscribe(run: (value: { reconnectCount: number }) => void) {
			run({ reconnectCount: 0 });
			return () => {};
		},
	},
}));

function resetDefaultMocks() {
	vi.mocked(fetchLaunchers).mockResolvedValue(launchers.map((launcher) => ({ ...launcher })));
	vi.mocked(fetchLauncherDefaults).mockImplementation(async (launcherId: string) => ({
		title: launcherId === "launcher-a" ? "Default Title A" : "Default Title B",
		defaults: {
			repoPath: launcherId === "launcher-a" ? "/default/a" : "/default/b",
		},
		modelConfig: {},
	}));
	vi.mocked(fetchLauncherModelConfigPreview).mockResolvedValue({
		defaultModel: {
			source: "catalog_default",
			profile: launcherModelConfigSchema.availableProfiles[0],
		},
		turns: [
			{
				turnId: "draft_plan",
				description: "Draft plan",
				effective: {
					source: "catalog_default",
					profile: launcherModelConfigSchema.availableProfiles[0],
				},
			},
		],
	});
	vi.mocked(fetchLauncherOptions).mockResolvedValue({});
	vi.mocked(previewCronExpression).mockResolvedValue(new Date().toISOString());
	vi.mocked(updateScheduledLaunch).mockResolvedValue({
		kind: "failure",
		status: 500,
		error: "not implemented in test",
	});
	vi.mocked(launchLauncher).mockResolvedValue({
		kind: "failure",
		status: 500,
		error: "not implemented in test",
	});
	vi.mocked(consumePendingRetryConfig).mockReturnValue(null);
}

resetDefaultMocks();

function setInputValue(input: HTMLInputElement, value: string) {
	input.value = value;
	input.dispatchEvent(new Event("input", { bubbles: true }));
}

function setSelectValue(select: HTMLSelectElement, value: string) {
	select.value = value;
	select.dispatchEvent(new Event("change", { bubbles: true }));
}

afterEach(async () => {
	await unmountTests();
	vi.mocked(navigate).mockReset();
	vi.clearAllMocks();
	resetDefaultMocks();
});

describe("HomePage", () => {
	it("surfaces configuration blockers in the gallery before a process exists", async () => {
		vi.mocked(fetchLaunchers).mockResolvedValueOnce([
			{
				...launchers[0],
				readiness: {
					status: "partial",
					issues: [
						{
							code: "missing_profile",
							summary: "One installation is not configured.",
							remediation: "Configure its profile and restart the server.",
						},
					],
				},
			},
		]);
		const { target } = mountTest(HomePage, { launcherId: null });
		await flush();
		expect(target.textContent).toContain("Some selections need configuration");
		expect(target.textContent).toContain("Configure its profile and restart the server.");
		expect(target.querySelector<HTMLButtonElement>("[data-process-card-id]")?.disabled).toBe(false);
		expect(launchLauncher).not.toHaveBeenCalled();
	});
	it("renders the process gallery at the root start route", async () => {
		const { target } = mountTest(HomePage, { launcherId: null });
		await flush();

		expect(target.querySelector('[data-section="process-gallery"]')).not.toBeNull();
		expect(target.querySelector('[data-section="launcher-form"]')).toBeNull();
		expect(target.querySelectorAll("[data-process-card-id]").length).toBe(2);
	});

	it("renders launcher setup from a deep link and includes the process flow", async () => {
		const { target } = mountTest(HomePage, { launcherId: "launcher-a" });
		await flush();

		expect(target.querySelector('[data-section="process-configure"]')).not.toBeNull();
		expect(target.querySelector('[data-section="launcher-form"]')).not.toBeNull();
		const flow = target.querySelector('[data-section="process-flow-diagram"]');
		expect(flow).not.toBeNull();
		expect(flow?.querySelector('[data-flow-turn-id="draft_plan"]')).not.toBeNull();
	});

	it("falls back to the gallery when a deep-linked launcher is unavailable", async () => {
		const { target } = mountTest(HomePage, { launcherId: "missing-launcher" });
		await flush();

		expect(target.querySelector('[data-section="process-gallery"]')).not.toBeNull();
		expect(target.querySelector('[data-state="launcher-unavailable"]')).not.toBeNull();
		expect(target.querySelector('[data-section="launcher-form"]')).toBeNull();
	});

	it("selecting a gallery card navigates to that launcher setup", async () => {
		const { target } = mountTest(HomePage, { launcherId: null });
		await flush();

		(target.querySelector('[data-launcher-id="launcher-a"]') as HTMLButtonElement | null)?.click();
		await flush();

		expect(buildCreateProcessPath).toHaveBeenCalledWith("launcher-a");
		expect(navigate).toHaveBeenCalledWith("/processes/new?launcher=launcher-a");
	});

	it("refreshes the sidebar and navigates to the detail route after scheduling a launch", async () => {
		const scheduledLaunch = {
			id: "fut_scheduled_1",
			kind: "launch" as const,
			scheduleKind: "once" as const,
			processId: "test-process",
			nextRunAt: "2026-01-01T13:05:00.000Z",
			cronExpression: null,
			title: "Scheduled process",
			subtitle: "Scheduled start",
			launcherId: "launcher-a",
			launcherLabel: "Launcher A",
			launchTitle: "Scheduled process",
			launcherInput: { repoPath: "/work/repo" },
			skillIds: [],
			modelConfig: {},
		};
		vi.mocked(launchLauncher).mockResolvedValue({
			kind: "scheduled",
			futureExecution: scheduledLaunch,
		});

		const { target } = mountTest(HomePage, { launcherId: "launcher-a" });
		await flush();

		setInputValue(
			(await waitForSelector(target, "#launcher-a-form-repoPath")) as HTMLInputElement,
			"/work/repo",
		);
		(await waitForSelector(target, 'input[type="radio"][value="once"]')).click();
		await flush();
		setInputValue(
			(await waitForSelector(target, "#launcher-a-form-schedule-date")) as HTMLInputElement,
			"2026-01-01",
		);
		setSelectValue(
			(await waitForSelector(target, "#launcher-a-form-schedule-hour")) as HTMLSelectElement,
			"13",
		);
		setSelectValue(
			(await waitForSelector(target, "#launcher-a-form-schedule-minute")) as HTMLSelectElement,
			"05",
		);

		await flush();
		target
			.querySelector("form")
			?.dispatchEvent(new SubmitEvent("submit", { bubbles: true, cancelable: true }));
		await flush();

		expect(fetchProcessSidebar).toHaveBeenCalledOnce();
		expect(navigate).toHaveBeenCalledWith("/future-launches/fut_scheduled_1");
	});

	it("retires an unchanged draft in the gallery when its submission finishes after navigation", async () => {
		const pending = Promise.withResolvers<Awaited<ReturnType<typeof launchLauncher>>>();
		vi.mocked(launchLauncher).mockReturnValueOnce(pending.promise);
		const { target } = mountTest(HomePage, {});
		const card = '[data-process-card-id="launcher-a"]';
		(await waitForSelector(target, card)).click();
		const title = (await waitForSelector(
			target,
			"#launcher-a-form-process-title",
		)) as HTMLInputElement;
		setInputValue(title, "Review deployment");
		title.dispatchEvent(new Event("blur"));
		await flush();
		(await waitForSelector(target, 'button[type="submit"]:enabled')).click();
		expect(launchLauncher).toHaveBeenCalledOnce();
		(await waitForSelector(target, ".page-header-button")).click();
		(await waitForSelector(target, card)).click();
		expect(
			((await waitForSelector(target, "#launcher-a-form-process-title")) as HTMLInputElement).value,
		).toBe("Review deployment");
		(await waitForSelector(target, ".page-header-button")).click();
		expect((await waitForSelector(target, card)).textContent).toContain("Resume draft");
		pending.resolve({ kind: "launch_started", launchRunId: "accepted" });
		await flush();
		expect((await waitForSelector(target, card)).textContent).not.toContain("Resume draft");
	});

	it("resumes a separate draft for each launcher and clears only an accepted draft", async () => {
		const { target } = mountTest(HomePage, {});
		const click = async (selector: string) => {
			((await waitForSelector(target, selector)) as HTMLButtonElement).click();
			await flush();
		};
		const input = async (id: string) =>
			(await waitForSelector(target, `#launcher-a-form-${id}`)) as HTMLInputElement;
		await click('[data-process-card-id="launcher-a"]');
		setInputValue(await input("repoPath"), "/work/repo");
		setInputValue(await input("process-title"), "Release notes");
		await click('[data-section="launcher-skills"] input[value="review"]');
		await click('[data-action="toggle-model-config-editor"]');
		setSelectValue(
			(await waitForSelector(
				target,
				"#launcher-a-form-draft_plan-model-profile",
			)) as HTMLSelectElement,
			"local_qwen",
		);
		await click('input[type="radio"][value="cron"]');
		setInputValue(await input("schedule-cron"), "0 6 * * 2");
		await click(".page-header-button");
		await click('[data-process-card-id="launcher-b"]');
		const other = (await waitForSelector(target, "#launcher-b-form-repoPath")) as HTMLInputElement;
		expect(other.value).toBe("/default/b");
		setInputValue(other, "/work/another");
		await click(".page-header-button");
		await click('[data-process-card-id="launcher-a"]');
		expect((await input("repoPath")).value).toBe("/work/repo");
		expect((await input("process-title")).value).toBe("Release notes");
		expect((await input("schedule-cron")).value).toBe("0 6 * * 2");
		expect(target.querySelector<HTMLInputElement>('[value="review"]')?.checked).toBe(true);
		await click('[data-action="toggle-model-config-editor"]');
		expect((await input("draft_plan-model-profile")).value).toBe("local_qwen");
		await click('button[type="submit"]:enabled');
		expect(target.textContent).toContain("not implemented in test");
		await click(".page-header-button");
		expect(target.querySelector('[data-process-card-id="launcher-a"]')?.textContent).toContain(
			"Resume draft",
		);
		await click('[data-process-card-id="launcher-a"]');
		await click('input[type="radio"][value="now"]');
		vi.mocked(launchLauncher).mockResolvedValueOnce({
			kind: "launch_started",
			launchRunId: "launch-accepted",
		});
		await click('button[type="submit"]:enabled');
		await click(".page-header-button");
		expect(target.querySelector('[data-process-card-id="launcher-a"]')?.textContent).not.toContain(
			"Resume draft",
		);
		expect(target.querySelector('[data-process-card-id="launcher-b"]')?.textContent).toContain(
			"Resume draft",
		);
	});

	it("clears retry prefill state when backing out and choosing another launcher", async () => {
		vi.mocked(consumePendingRetryConfig)
			.mockReset()
			.mockReturnValueOnce({
				launcherId: "launcher-a",
				title: "Retry Title",
				launcherInput: { repoPath: "/retry/a" },
				skillIds: ["review"],
				modelConfig: {},
			})
			.mockReturnValue(null);
		const { target } = mountTest(HomePage, {});
		await flush();

		const initialInput = (await waitForSelector(
			target,
			"#launcher-a-form-repoPath",
		)) as HTMLInputElement;
		const initialTitleInput = (await waitForSelector(
			target,
			"#launcher-a-form-process-title",
		)) as HTMLInputElement;
		expect(initialInput.value).toBe("/retry/a");
		expect(initialTitleInput.value).toBe("Retry Title");
		expect(
			target.querySelector<HTMLInputElement>(
				'[data-section="launcher-skills"] input[value="review"]',
			)?.checked,
		).toBe(true);
		expect(buildCreateProcessPath).toHaveBeenCalledWith("launcher-a");

		(target.querySelector(".page-header-button") as HTMLButtonElement | null)?.click();
		await flush();
		expect(target.querySelector('[data-section="process-gallery"]')).not.toBeNull();

		(target.querySelector('[data-launcher-id="launcher-b"]') as HTMLButtonElement | null)?.click();
		await flush();

		const secondLauncherInput = (await waitForSelector(
			target,
			"#launcher-b-form-repoPath",
		)) as HTMLInputElement;
		const secondLauncherTitleInput = (await waitForSelector(
			target,
			"#launcher-b-form-process-title",
		)) as HTMLInputElement;
		expect(secondLauncherInput.value).toBe("/default/b");
		expect(secondLauncherTitleInput.value).toBe("Default Title B");

		(target.querySelector(".page-header-button") as HTMLButtonElement | null)?.click();
		await flush();
		(target.querySelector('[data-launcher-id="launcher-a"]') as HTMLButtonElement | null)?.click();
		await flush();

		const returnedInput = (await waitForSelector(
			target,
			"#launcher-a-form-repoPath",
		)) as HTMLInputElement;
		const returnedTitleInput = (await waitForSelector(
			target,
			"#launcher-a-form-process-title",
		)) as HTMLInputElement;
		expect(returnedInput.value).toBe("/default/a");
		expect(returnedInput.value).not.toBe("/retry/a");
		expect(returnedTitleInput.value).toBe("Default Title A");
	});

	it.each([
		{
			name: "auto-opens advanced model config when retry state includes turn overrides",
			modelConfig: { turnConfigs: { draft_plan: { modelProfileId: "local_qwen" } } },
			defaultSource: "catalog_default",
			turnSource: "instance_turn_config",
			editing: true,
		},
		{
			name: "keeps per-step settings collapsed when retry state only changes the process default",
			modelConfig: { defaultModelProfileId: "local_qwen" },
			defaultSource: "instance_default",
			turnSource: "instance_default",
			editing: false,
		},
	] as const)("$name", async ({ modelConfig, defaultSource, turnSource, editing }) => {
		vi.mocked(consumePendingRetryConfig)
			.mockReset()
			.mockReturnValueOnce({
				launcherId: "launcher-a",
				title: "Retry Title",
				launcherInput: { repoPath: "/retry/a" },
				skillIds: [],
				modelConfig,
			})
			.mockReturnValue(null);
		vi.mocked(fetchLauncherModelConfigPreview).mockResolvedValue({
			defaultModel: {
				source: defaultSource,
				profile: launcherModelConfigSchema.availableProfiles[editing ? 0 : 1],
			},
			turns: [
				{
					turnId: "draft_plan",
					description: "Draft plan",
					effective: {
						source: turnSource,
						profile: launcherModelConfigSchema.availableProfiles[1],
					},
				},
			],
		});

		const { target } = mountTest(HomePage, {});
		await flush();

		const summaryCard = await waitForSelector(
			target,
			'[data-section="launcher-model-config-summary"]',
		);
		const modelGroup = await waitForSelector(
			target,
			editing
				? '[data-section="launcher-model-config-turn-list"] [data-turn-id="draft_plan"]'
				: '[data-section="launcher-model-config-default"]',
		);
		expect(summaryCard.dataset.editing).toBe(String(editing));
		expect(modelGroup.dataset.effectiveSource).toBe(turnSource);
		expect(modelGroup.dataset.effectiveProfileId).toBe("local_qwen");
		if (editing) {
			const turnList = await waitForSelector(
				target,
				'[data-section="launcher-model-config-turn-list"]',
			);
			expect(turnList.querySelector('[aria-label="Draft plan model"]')).not.toBeNull();
			expect(turnList.dataset.overrideCount).toBe("1");
		} else expect(summaryCard.dataset.customizationMode).toBe("default_only");
	});
});
