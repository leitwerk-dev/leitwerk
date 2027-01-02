import { execFileSync, type spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type LaunchRun, SYSTEM_ACTOR } from "@leitwerk-dev/domain";
import { buildExtensionCatalogFromModules } from "@leitwerk-dev/extension-runtime/testing";
import { type Codec, defineProcess, type LeitwerkExtensionModule } from "@leitwerk-dev/process-sdk";
import { parseFutureLaunchPayloadJson, serializeFutureLaunchPayload } from "@leitwerk-dev/protocol";
import { getDefaultConfig } from "@leitwerk-dev/server";
import { fixtureModelProviders } from "@leitwerk-dev/test-support";
import {
	createIntegrationHarness,
	createTestAppContext,
	type IntegrationHarness,
	waitForValue as waitFor,
} from "@leitwerk-dev/test-support/integration";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { MAX_PROCESS_TITLE_LENGTH } from "./process-launch-plan.js";
import { installTestSkill } from "./test-helpers/skill-fixtures.js";

function parseFutureLaunchPayloadOrThrow(payloadJson: string) {
	const parsed = parseFutureLaunchPayloadJson(payloadJson);
	if (!parsed.ok) {
		throw new Error(parsed.error);
	}
	return parsed.value;
}

interface LauncherTestParams {
	repoPath: string;
	baseBranch: string;
	prompt: string;
}

interface LauncherTestState {
	launchedFrom: string;
}

const launcherPlanTurn = {
	id: "launcher_plan_turn",
	description: "Launcher setup turn",
	availableTools: [],
	kind: "llm" as const,
	completionMode: "turn_end" as const,
	branchType: "primary" as const,
	context: "fresh" as const,
	prompt: async () => "Plan the work",
	outcomes: {},
	turnEnd: { outcome: "completed" as const, params: {}, complete: true },
};

const launcherTestParamsCodec: Codec<LauncherTestParams> = {
	parse(value) {
		const record = typeof value === "object" && value !== null ? value : {};
		return {
			repoPath:
				typeof (record as { repoPath?: unknown }).repoPath === "string"
					? (record as { repoPath: string }).repoPath
					: "",
			baseBranch:
				typeof (record as { baseBranch?: unknown }).baseBranch === "string"
					? (record as { baseBranch: string }).baseBranch
					: "main",
			prompt:
				typeof (record as { prompt?: unknown }).prompt === "string"
					? (record as { prompt: string }).prompt
					: "",
		};
	},
	serialize(value) {
		return value;
	},
};

const launcherTestStateCodec: Codec<LauncherTestState> = {
	parse(value) {
		const record = typeof value === "object" && value !== null ? value : {};
		return {
			launchedFrom:
				typeof (record as { launchedFrom?: unknown }).launchedFrom === "string"
					? (record as { launchedFrom: string }).launchedFrom
					: "",
		};
	},
	serialize(value) {
		return value;
	},
};

function parseLauncherTestInput(input: Record<string, unknown>) {
	const repoPath = typeof input.repoPath === "string" ? input.repoPath.trim() : "";
	const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
	const missing = !repoPath ? "repoPath" : !prompt ? "prompt" : null;
	if (missing) {
		return {
			ok: false as const,
			errors: [{ code: "required", fieldId: missing, message: `${missing} is required` }],
		};
	}
	return { ok: true as const, repoPath, prompt };
}

const readinessChecks = vi.fn();

const launcherTestProcess = defineProcess<LauncherTestParams, LauncherTestState>({
	id: "launcher_test_process",
	displayName: "Launcher Test Process",
	entry: launcherPlanTurn.id,
	turns: { [launcherPlanTurn.id]: launcherPlanTurn },
	paramsCodec: launcherTestParamsCodec,
	stateCodec: launcherTestStateCodec,
	initialState(params) {
		return { launchedFrom: params.repoPath };
	},
	launchers: [
		{
			id: "launcher_test_process.readiness_ui",
			label: "Readiness",
			description: "Local readiness test",
			visibility: "ui",
			ui: {
				card: {},
				launchConfigSchema: { id: "readiness", title: "Readiness", fields: [] },
				readiness(input) {
					readinessChecks(input);
					return input.prompt === "usable"
						? { status: "ready", issues: [] }
						: {
								status: input.prompt ? "blocked" : "partial",
								issues: [
									{
										code: "profile_missing",
										summary: "Required profile is missing.",
										remediation: "Configure the profile and restart.",
									},
								],
							};
				},
				resolveLaunchConfig: () => ({
					ok: true,
					launchConfig: {
						processId: "launcher_test_process",
						params: { repoPath: "", baseBranch: "main", prompt: "test" },
					},
				}),
			},
		},
		{
			id: "launcher_test_process.local_repo_ui",
			label: "Local Repo Flow",
			description: "Launch from a local repository",
			visibility: "ui",
			ui: {
				card: {},
				launchConfigSchema: {
					id: "local_repo_flow_form",
					title: "Local Repo Flow",
					fields: [
						{
							id: "repoPath",
							label: "Repo",
							kind: "text",
							required: true,
							rememberRecentValues: true,
						},
						{ id: "prompt", label: "Prompt", kind: "textarea", required: true },
						{ id: "baseBranch", label: "Base Branch", kind: "text" },
						{ id: "startNow", label: "Start Now", kind: "boolean" },
					],
					submitLabel: "Launch",
				},
				resolveDefaults() {
					return { repoPath: "/tmp/project", baseBranch: "main", prompt: "Ship it" };
				},
				resolveOptions(input) {
					const baseBranch =
						typeof input.baseBranch === "string" && input.baseBranch.trim() !== ""
							? input.baseBranch
							: "main";
					return {
						baseBranch: [
							{ value: baseBranch, label: `Use ${baseBranch}` },
							{ value: "develop", label: "Use develop" },
						],
					};
				},
				resolveLaunchConfig(input) {
					const parsed = parseLauncherTestInput(input);
					if (!parsed.ok) return parsed;
					const { repoPath, prompt } = parsed;
					const baseBranch =
						typeof input.baseBranch === "string" && input.baseBranch.trim() !== ""
							? input.baseBranch.trim()
							: "main";
					return {
						ok: true,
						launchConfig: {
							processId: "launcher_test_process",
							params: { repoPath, baseBranch, prompt },
							titleSourceFields: [{ label: "Prompt", value: prompt }],
							metadata: { requestedBy: "integration-test" },
							...(typeof input.initialModelProfileId === "string" &&
							input.initialModelProfileId.trim() !== ""
								? { defaultModelProfileId: input.initialModelProfileId.trim() }
								: {}),
							...(input.startNow === true ? { startTurnId: "launcher_plan_turn" as const } : {}),
							projects: [
								{
									key: "repo",
									repoLocator: repoPath,
									baseBranch,
									workBranch: "feature/test",
									externalId: "42",
									externalUrl: "https://example.invalid/repos/42",
									metadata: { source: "ui" },
								},
							],
						},
					};
				},
			},
		},
		{
			id: "launcher_test_process.partial_defaults_ui",
			label: "Partial Defaults Flow",
			description: "Launch from a form that starts with intentionally blank required fields",
			visibility: "ui",
			ui: {
				card: {},
				launchConfigSchema: {
					id: "partial_defaults_flow_form",
					title: "Partial Defaults Flow",
					fields: [
						{ id: "repoPath", label: "Repo", kind: "text", required: true },
						{ id: "prompt", label: "Prompt", kind: "textarea", required: true },
					],
					submitLabel: "Launch",
				},
				resolveDefaults() {
					return { repoPath: "", prompt: "" };
				},
				resolveLaunchConfig(input) {
					const parsed = parseLauncherTestInput(input);
					if (!parsed.ok) return parsed;
					const { repoPath, prompt } = parsed;
					return {
						ok: true,
						launchConfig: {
							processId: "launcher_test_process",
							params: { repoPath, baseBranch: "main", prompt },
							titleSourceFields: [{ label: "Prompt", value: prompt }],
						},
					};
				},
			},
		},
		{
			id: "launcher_test_process.prefilled_model_ui",
			label: "Prefilled Model Flow",
			description: "Launch with a prefilled instance model config",
			visibility: "ui",
			ui: {
				card: {},
				launchConfigSchema: {
					id: "prefilled_model_flow_form",
					title: "Prefilled Model Flow",
					fields: [
						{ id: "repoPath", label: "Repo", kind: "text", required: true },
						{ id: "prompt", label: "Prompt", kind: "textarea", required: true },
						{ id: "baseBranch", label: "Base Branch", kind: "text" },
					],
					submitLabel: "Launch",
				},
				resolveDefaults() {
					return { repoPath: "/tmp/prefilled-model", baseBranch: "main", prompt: "Ship it" };
				},
				resolveLaunchConfig(input) {
					const parsed = parseLauncherTestInput(input);
					if (!parsed.ok) return parsed;
					const { repoPath, prompt } = parsed;
					const baseBranch =
						typeof input.baseBranch === "string" && input.baseBranch.trim() !== ""
							? input.baseBranch.trim()
							: "main";
					return {
						ok: true,
						launchConfig: {
							processId: "launcher_test_process",
							params: { repoPath, baseBranch, prompt },
							titleSourceFields: [{ label: "Prompt", value: prompt }],
							defaultModelProfileId: "local_qwen",
							turnConfigs: {
								launcher_plan_turn: { modelProfileId: "claude_fast" },
							},
						},
					};
				},
			},
		},
	],
});

const launcherTestExtension: LeitwerkExtensionModule = {
	manifest: { id: "launcher-http-test", version: "0.1.0" },
	modelProviders: fixtureModelProviders(
		{ id: "anthropic", modelId: "claude-fast" },
		{ id: "ollama", modelId: "local-qwen" },
	),
	setupCatalog(api) {
		api.registerProcess(launcherTestProcess);
	},
};

function applyLauncherModelConfig(config: ReturnType<typeof getDefaultConfig>) {
	config.pi.default_model_profile = "claude_fast";
	config.pi.model_profiles = [
		{
			id: "claude_fast",
			provider: "anthropic",
			model_id: "claude-fast",
			thinking_level: "medium",
		},
		{
			id: "local_qwen",
			provider: "ollama",
			model_id: "local-qwen",
			thinking_level: "low",
		},
	];
}

const fixedModelTurn = {
	id: "fixed_model_turn",
	description: "Fixed model turn",
	availableTools: [],
	kind: "llm" as const,
	completionMode: "turn_end" as const,
	branchType: "primary" as const,
	context: "fresh" as const,
	prompt: async () => "Plan the work",
	outcomes: {},
	turnEnd: { outcome: "completed" as const, params: {}, complete: true },
};

const fixedModelLauncherProcess = defineProcess<LauncherTestParams, LauncherTestState>({
	id: "fixed_model_launcher_process",
	displayName: "Fixed Model Launcher Process",
	entry: fixedModelTurn.id,
	turns: { [fixedModelTurn.id]: fixedModelTurn },
	paramsCodec: launcherTestParamsCodec,
	stateCodec: launcherTestStateCodec,
	initialState(params) {
		return { launchedFrom: params.repoPath };
	},
	launchers: [
		{
			id: "fixed_model_launcher_process.local_repo_ui",
			label: "Fixed Model Flow",
			description: "Launch into a process with a fixed turn model",
			visibility: "ui",
			ui: {
				card: {},
				launchConfigSchema: {
					id: "fixed_model_flow_form",
					title: "Fixed Model Flow",
					fields: [
						{ id: "repoPath", label: "Repo", kind: "text", required: true },
						{ id: "prompt", label: "Prompt", kind: "textarea", required: true },
					],
					submitLabel: "Launch",
				},
				resolveLaunchConfig(input) {
					const parsed = parseLauncherTestInput(input);
					if (!parsed.ok) return parsed;
					const { repoPath, prompt } = parsed;
					return {
						ok: true,
						launchConfig: {
							processId: "fixed_model_launcher_process",
							params: { repoPath, baseBranch: "main", prompt },
							titleSourceFields: [{ label: "Prompt", value: prompt }],
							startTurnId: "fixed_model_turn",
						},
					};
				},
			},
		},
	],
});

const fixedModelLauncherExtension: LeitwerkExtensionModule = {
	manifest: { id: "launcher-http-fixed-model-test", version: "0.1.0" },
	setupCatalog(api) {
		api.registerProcess(fixedModelLauncherProcess);
	},
};

let harness: IntegrationHarness;

function futureIso(minutesAhead = 24 * 60): string {
	return new Date(Date.now() + minutesAhead * 60_000).toISOString();
}

async function submitImmediateLaunch(url: string, init: RequestInit): Promise<Response> {
	return fetch(url, {
		...init,
		headers: {
			...Object.fromEntries(new Headers(init.headers).entries()),
			"idempotency-key": crypto.randomUUID(),
		},
	});
}

async function readLaunchRun(response: Response, expectedStatus: "completed" | "failed") {
	expect(response.status, await response.clone().text()).toBe(202);
	const admission = (await response.json()) as { launchRunId: string };
	expect(admission.launchRunId).toEqual(expect.any(String));
	let lastRun: LaunchRun | undefined;
	try {
		lastRun = await waitFor(
			async () => {
				const runResponse = await fetch(
					`${new URL(response.url).origin}/api/launch-runs/${admission.launchRunId}`,
				);
				expect(runResponse.status).toBe(200);
				lastRun = ((await runResponse.json()) as { launchRun: LaunchRun }).launchRun;
				return lastRun;
			},
			(run) => ["completed", "failed", "cancelled"].includes(run.status),
		);
	} catch (error) {
		throw new Error(`Launch did not reach its expected outcome: ${JSON.stringify(lastRun)}`, {
			cause: error,
		});
	}
	expect(lastRun.id).toBe(admission.launchRunId);
	expect(lastRun.status).toBe(expectedStatus);
	return lastRun;
}

async function readLaunchProcess(url: string, launchRun: LaunchRun) {
	expect(launchRun.instanceId).toEqual(expect.any(String));
	const detailResponse = await fetch(
		`${new URL(url).origin}/api/processes/${launchRun.instanceId}`,
	);
	expect(detailResponse.status).toBe(200);
	const detail = await detailResponse.json();
	expect(detail.process.id).toBe(launchRun.instanceId);
	return detail;
}

async function readCompletedLaunch(response: Response) {
	return readLaunchProcess(response.url, await readLaunchRun(response, "completed"));
}

async function createTitleTestHarness(
	titleOrResolver:
		| string
		| ((launchPlan: { titleSourceFields?: readonly { label: string; value: string }[] }) => string),
) {
	const resolveTitle =
		typeof titleOrResolver === "function" ? titleOrResolver : () => titleOrResolver;
	const queueCounts = {
		process: 0,
		future: 0,
	};
	const shouldQueueTitleGeneration = (launchPlan: {
		processInput: { title?: string | null };
		titleSourceFields?: readonly { label: string; value: string }[];
	}) =>
		(!launchPlan.processInput.title || launchPlan.processInput.title.trim() === "") &&
		(launchPlan.titleSourceFields?.length ?? 0) > 0;
	let ctx: Awaited<ReturnType<typeof createTestAppContext>> | null = null;
	const config = getDefaultConfig();
	applyLauncherModelConfig(config);
	ctx = await createTestAppContext({
		logger: false,
		config,
		extensionCatalog: buildExtensionCatalogFromModules([launcherTestExtension]),
		processTitleGenerator: {
			queueProcessTitleGeneration({ processId, launchPlan }) {
				if (!shouldQueueTitleGeneration(launchPlan)) {
					return;
				}
				queueCounts.process += 1;
				const handle = setImmediate(() => {
					ctx?.deps.processes.update(processId, { title: resolveTitle(launchPlan) });
				});
				handle.unref?.();
			},
			queueFutureExecutionTitleGeneration({ futureExecutionId, launchPlan, expectedPayloadJson }) {
				if (!shouldQueueTitleGeneration(launchPlan)) {
					return;
				}
				queueCounts.future += 1;
				const handle = setImmediate(() => {
					const current = ctx?.deps.futureExecutions.getById(futureExecutionId);
					const title = resolveTitle(launchPlan);
					if (
						!current ||
						(expectedPayloadJson !== undefined && current.payloadJson !== expectedPayloadJson)
					) {
						return;
					}
					const payload = parseFutureLaunchPayloadOrThrow(current.payloadJson);
					ctx?.deps.futureExecutions.update(futureExecutionId, {
						payloadJson: serializeFutureLaunchPayload({
							...payload,
							launchPlan: {
								...payload.launchPlan,
								processInput: {
									...payload.launchPlan.processInput,
									title,
								},
							},
						}),
					});
				});
				handle.unref?.();
			},
		},
	});
	await ctx.app.listen({ host: "127.0.0.1", port: 0 });
	const info = ctx.app.server.address();
	const port = typeof info === "object" && info ? info.port : 0;
	return {
		ctx,
		address: `http://127.0.0.1:${port}`,
		getQueueCounts() {
			return { ...queueCounts };
		},
		async close() {
			await ctx?.close();
		},
	};
}

const json = (value: unknown) => ({
	method: "POST",
	headers: { "content-type": "application/json" },
	body: JSON.stringify(value),
});

beforeAll(async () => {
	harness = await createIntegrationHarness({
		extensionCatalog: buildExtensionCatalogFromModules([launcherTestExtension]),
		inProcessWorkers: false,
		configOverride: applyLauncherModelConfig,
	});
});

afterAll(async () => {
	await harness.close();
});

describe("launcher HTTP routes", () => {
	it("retains the saved schedule, cancellation and created processes when notifications fail", async () => {
		const isolated = await createIntegrationHarness({
			extensionCatalog: buildExtensionCatalogFromModules([launcherTestExtension]),
			inProcessWorkers: false,
			configOverride: applyLauncherModelConfig,
		});
		onTestFinished(() => isolated.close());
		const { app, deps } = isolated.ctx;
		const original = deps.broadcaster.broadcast;
		const broadcast = vi.spyOn(deps.broadcaster, "broadcast").mockImplementation((frame) => {
			if (frame.type === "future.updated" || frame.type === "process.created")
				throw new Error("private-transport-diagnostic");
			original(frame);
		});
		onTestFinished(() => broadcast.mockRestore());
		const base = "/api/launchers/launcher_test_process.local_repo_ui";
		const request = {
			title: "Notification test",
			launcherInput: { repoPath: "/tmp/notifications", prompt: "Review" },
		};
		const schedule = async () => {
			const response = await app.inject({
				url: `${base}/future-launches`,
				method: "POST",
				payload: { ...request, schedule: { mode: "once", runAt: futureIso() } },
			});
			expect(response.statusCode).toBe(200);
			expect(response.body).not.toContain("private-transport-diagnostic");
			expect(response.json()).toMatchObject({
				kind: "scheduled",
				code: "broadcast_failed",
				error: expect.stringMatching(/^Schedule saved\..*Refresh/),
			});
			const id = response.json().futureExecution.id;
			expect(deps.futureExecutions.getById(id)?.kind).toBe("launch");
			return id;
		};
		const id = await schedule();
		const url = `/api/future-executions/${id}/launch`;
		const edit = await app.inject({ url, method: "PUT", payload: { title: "Updated" } });
		expect(edit.statusCode).toBe(200);
		expect(edit.json()).toMatchObject({
			futureExecution: { id, launchTitle: "Updated" },
			code: "broadcast_failed",
			error: expect.stringMatching(/^Schedule saved\..*Refresh/),
		});
		const run = await app.inject({ url, method: "PUT", payload: { schedule: { mode: "now" } } });
		expect(run.statusCode).toBe(200);
		expect(run.json()).toMatchObject({
			process: { title: "Updated" },
			projects: [{ key: "repo" }],
			code: "broadcast_failed",
			error: expect.stringMatching(/^Process created\..*Refresh/),
		});
		expect(deps.futureExecutions.getById(id)).toBeNull();
		expect(deps.processes.getById(run.json().process.id)?.title).toBe("Updated");

		const cancelId = await schedule();
		const cancel = await app.inject({
			url: `/api/future-executions/${cancelId}`,
			method: "DELETE",
		});
		expect(cancel.statusCode).toBe(200);
		expect(cancel.json()).toMatchObject({
			ok: true,
			code: "broadcast_failed",
			error: expect.stringMatching(/^Schedule canceled\..*Refresh/),
		});
		expect(deps.futureExecutions.getById(cancelId)).toBeNull();

		const immediate = await submitImmediateLaunch(
			`${isolated.address}${base}/launch-runs`,
			json(request),
		);
		const checklist = await readLaunchRun(immediate, "completed");
		expect(checklist.steps.find((step) => step.id === "create_process")).toMatchObject({
			status: "completed",
			safeSummary: expect.stringMatching(/^Process created\..*Refresh/),
		});
		expect(checklist.instanceId).toBeTruthy();
		expect(JSON.stringify([checklist, edit.json(), run.json(), cancel.json()])).not.toContain(
			"private-transport-diagnostic",
		);
	});

	it("checks repository credentials exactly at execution for immediate, Run Now and due launches", async () => {
		let missing = true;
		const credentials = vi.fn(() =>
			missing
				? [
						{
							projectKey: "repo",
							kind: "git_https" as const,
							credentialRef: "missing-test-credential",
						},
					]
				: [],
		);
		const checked = await createIntegrationHarness({
			extensionCatalog: buildExtensionCatalogFromModules([
				{
					...launcherTestExtension,
					setupCatalog(api) {
						api.registerProcess({ ...launcherTestProcess, repositoryCredentials: credentials });
					},
				},
			]),
			inProcessWorkers: false,
			configOverride: applyLauncherModelConfig,
		});
		onTestFinished(() => checked.close());
		const { deps } = checked.ctx;
		const base = `${checked.address}/api/launchers/launcher_test_process.local_repo_ui`;
		const launcherInput = { repoPath: "https://example.invalid/repo", prompt: "Review" };
		const title = "Check access";
		const immediate = () =>
			submitImmediateLaunch(
				`${base}/launch-runs`,
				json({ title, launcherInput, schedule: { mode: "now" } }),
			);
		const schedule = async () => {
			const response = await fetch(
				`${base}/future-launches`,
				json({ title, launcherInput, schedule: { mode: "once", runAt: futureIso() } }),
			);
			expect(response.status).toBe(201);
			return deps.futureExecutions.listAll()[0];
		};
		const runNow = (id: string) =>
			fetch(`${checked.address}/api/future-executions/${id}/launch`, {
				...json({ schedule: { mode: "now" } }),
				method: "PUT",
			});

		const failed = await readLaunchRun(await immediate(), "failed");
		expect(failed.instanceId).toBeNull();
		expect(failed.steps.find((step) => step.status === "failed")?.id).toBe("create_process");
		expect(JSON.stringify(failed)).not.toContain("missing-test-credential");
		const saved = await schedule();
		expect(credentials).toHaveBeenCalledTimes(1);
		const rejected = await runNow(saved.id);
		expect(rejected.status).toBe(400);
		expect(await rejected.text()).not.toContain("missing-test-credential");
		expect(deps.futureExecutions.getById(saved.id)).toEqual(saved);
		expect(credentials).toHaveBeenCalledTimes(2);

		const lifecycle = deps.futureExecutionLifecycle;
		// Both sweeps can see the same unblocked occurrence before either takes the lock.
		const sweeps = await Promise.all([
			lifecycle.runDueWork(saved.nextRunAt),
			lifecycle.runDueWork(saved.nextRunAt),
		]);
		expect(
			sweeps.flatMap((sweep) => sweep.items).filter((item) => item.kind !== "no_work"),
		).toEqual([{ futureExecutionId: saved.id, kind: "blocked" }]);
		expect(deps.processes.listAll()).toHaveLength(0);
		expect(deps.futureExecutions.getById(saved.id)?.blockedReason?.code).toBe(
			"repository_credentials_unavailable",
		);
		await lifecycle.reconcileModelAvailability({
			availability: checked.ctx.modelStatusCache.snapshot(),
		});
		expect((await lifecycle.runDueWork(futureIso(2 * 24 * 60))).items).toEqual([]);
		expect(credentials).toHaveBeenCalledTimes(3);

		missing = false;
		expect((await runNow(saved.id)).status).toBe(200);
		expect(deps.futureExecutions.getById(saved.id)).toBeNull();
		await readLaunchRun(await immediate(), "completed");
		const valid = await schedule();
		expect((await lifecycle.runDueWork(valid.nextRunAt)).items).toEqual([
			{ futureExecutionId: valid.id, kind: "durable_work_committed" },
		]);
		expect(credentials).toHaveBeenCalledTimes(6);
		expect(deps.processes.listAll()).toHaveLength(3);
		expect(deps.futureExecutions.listAll()).toHaveLength(0);
	});

	it("checks declared LLM turns at UI and programmatic admission even without a selected entry", async () => {
		const blocked = await createIntegrationHarness({
			extensionCatalog: buildExtensionCatalogFromModules([launcherTestExtension]),
			inProcessWorkers: false,
			configOverride(config) {
				applyLauncherModelConfig(config);
				config.process_configs = {
					launcher_test_process: {
						turn_configs: {
							launcher_plan_turn: {
								model_requirements: { labels: { all_of: ["unconfigured-classification"] } },
							},
						},
					},
				};
			},
		});
		onTestFinished(() => blocked.close());
		const base = `${blocked.address}/api/launchers/launcher_test_process.local_repo_ui`;
		const launcherInput = { repoPath: "/tmp/blocked-policy", prompt: "Review changes" };
		for (const schedule of [{ mode: "now" }, { mode: "once", runAt: futureIso() }]) {
			const response = await fetch(`${base}/validate`, json({ launcherInput, schedule }));
			expect(await response.json()).toMatchObject({
				errors: [
					expect.objectContaining({ message: expect.stringContaining("launcher_plan_turn") }),
				],
			});
		}
		const draft = await fetch(`${base}/draft`, json({ launcherInput }));
		expect(await draft.json()).toMatchObject({
			errors: [{ code: "model_not_ready" }],
			preview: {
				turns: [{ turnId: "launcher_plan_turn", effective: { error: expect.any(String) } }],
			},
		});
		const response = await fetch(
			`${base}/future-launches`,
			json({ launcherInput, schedule: { mode: "once", runAt: futureIso() } }),
		);
		expect(response.status).toBe(400);
		expect(blocked.ctx.deps.futureExecutions.listAll()).toEqual([]);
		const result = await blocked.ctx.deps.launchCoordinator.startProgrammatic(
			{ launcherId: "launcher_test_process.local_repo_ui", launcherInput },
			{ actor: SYSTEM_ACTOR, idempotencyKey: "blocked-model-policy" },
		);
		expect(result.process).toBeNull();
		expect(result.error).toBeTruthy();
	});
	it("applies default skills and validates schedule edits against pinned revisions", async () => {
		const skillHarness = await createIntegrationHarness({
			extensionCatalog: buildExtensionCatalogFromModules([launcherTestExtension]),
			inProcessWorkers: false,
			configOverride(config) {
				applyLauncherModelConfig(config);
				config.default_skills = ["shared"];
			},
		});
		onTestFinished(() => skillHarness.close());
		const deps = skillHarness.ctx.deps;
		const pinned = installTestSkill(deps, "shared");
		const base = `${skillHarness.address}/api/launchers/launcher_test_process.local_repo_ui`;
		const body = {
			launcherInput: { repoPath: "/tmp/skill-launch", prompt: "Review changes" },
			modelConfig: { defaultModelProfileId: "local_qwen" },
			skillIds: [],
			schedule: { mode: "once", runAt: futureIso() },
		};
		const response = await fetch(`${base}/future-launches`, json(body));
		expect(response.status, await response.clone().text()).toBe(201);
		const [execution] = deps.futureExecutions.listAll();
		if (!execution) throw new Error("Expected a schedule");
		expect(parseFutureLaunchPayloadOrThrow(execution.payloadJson).resourceSelections).toEqual(
			pinned,
		);
		deps.skills.remove("shared");
		const preview = await fetch(`${base}/validate?futureExecutionId=${execution.id}`, json(body));
		expect(preview.status).toBe(200);
		expect(await preview.json()).toEqual({ errors: [] });
		const draftUrl = `${base}/draft?futureExecutionId=${execution.id}`;
		const draft = await fetch(draftUrl, json({ title: "Only the title changed" }));
		expect(await draft.json()).toMatchObject({
			errors: [],
			preview: { defaultModel: { source: "instance_default", profile: { id: "local_qwen" } } },
		});
		const cleared = await fetch(draftUrl, json({ modelConfig: {} }));
		expect(await cleared.json()).toMatchObject({
			errors: [],
			preview: { defaultModel: { source: "catalog_default", profile: { id: "claude_fast" } } },
		});
		const changed = await fetch(draftUrl, json({ skillIds: ["missing"] }));
		expect(await changed.json()).toMatchObject({
			errors: [{ code: "invalid_skill_selection" }],
			preview: { defaultModel: { profile: { id: "local_qwen" } } },
		});
		expect(deps.futureExecutions.getById(execution.id)).toEqual(execution);
		const updated = await fetch(
			`${skillHarness.address}/api/future-executions/${execution.id}/launch`,
			{ ...json({ ...body, title: "Updated title" }), method: "PUT" },
		);
		expect(updated.status).toBe(200);
		expect(
			parseFutureLaunchPayloadOrThrow(
				deps.futureExecutions.getById(execution.id)?.payloadJson ?? "",
			).resourceSelections,
		).toEqual(pinned);
		const freshPreview = await fetch(`${base}/validate`, json(body));
		expect(await freshPreview.json()).toMatchObject({
			errors: [{ code: "invalid_skill_selection", message: expect.stringContaining("shared") }],
		});
		const unavailable = await fetch(`${base}/future-launches`, json(body));
		expect(unavailable.status).toBe(400);
		expect(deps.futureExecutions.listAll()).toHaveLength(1);
		const malformed = await fetch(`${base}/validate?futureExecutionId=`, json(body));
		expect(malformed.status).toBe(400);
		expect((await fetch(`${base}/draft?futureExecutionId=`, json(body))).status).toBe(400);
		expect((await fetch(`${base}/draft?futureExecutionId=missing`, json(body))).status).toBe(404);
		const wrongLauncher = await fetch(
			`${skillHarness.address}/api/launchers/launcher_test_process.prefilled_model_ui/validate?futureExecutionId=${execution.id}`,
			json(body),
		);
		expect(await wrongLauncher.json()).toMatchObject({ errors: [{ code: "invalid_schedule" }] });
	});

	it.each([
		"now",
		"once",
		"cron",
	] as const)("validates %s requests without starting or saving work", async (mode) => {
		const launchRuns = vi.spyOn(harness.ctx.deps.launchRuns, "create");
		const recents = vi.spyOn(harness.ctx.deps.launcherRecentValues, "record");
		const checks = vi.spyOn(harness.ctx.deps.launcherService, "resolvePreparationChecks");
		onTestFinished(() => {
			launchRuns.mockRestore();
			recents.mockRestore();
			checks.mockRestore();
		});
		const processCount = harness.ctx.deps.processes.listAll().length;
		const futureCount = harness.ctx.deps.futureExecutions.listAll().length;
		const response = await fetch(
			`${harness.address}/api/launchers/launcher_test_process.local_repo_ui/validate`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					title: null,
					launcherInput: { repoPath: "/tmp/validate-only", prompt: "Ship it" },
					modelConfig: {},
					skillIds: [],
					schedule: { mode, runAt: futureIso(), cronExpression: "0 9 * * *" },
				}),
			},
		);
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ errors: [] });
		expect(launchRuns).not.toHaveBeenCalled();
		expect(recents).not.toHaveBeenCalled();
		expect(checks).not.toHaveBeenCalled();
		expect(harness.ctx.deps.processes.listAll()).toHaveLength(processCount);
		expect(harness.ctx.deps.futureExecutions.listAll()).toHaveLength(futureCount);
	});

	it.each([
		{ payload: { launcherInput: {} }, code: "required", fieldId: "repoPath", status: 200 },
		{
			payload: {
				launcherInput: { repoPath: "/tmp/check", prompt: "Ship it" },
				modelConfig: { defaultModelProfileId: "missing-model" },
			},
			code: "invalid_model_config",
			status: 200,
		},
		{
			payload: {
				launcherInput: { repoPath: "/tmp/check", prompt: "Ship it" },
				skillIds: ["missing-skill"],
			},
			code: "invalid_skill_selection",
			status: 200,
		},
		{
			payload: {
				launcherInput: { repoPath: "/tmp/check", prompt: "Ship it" },
				schedule: { mode: "cron", cronExpression: "invalid" },
			},
			code: "invalid_schedule",
			status: 200,
		},
		{
			payload: { launcherInput: {}, schedule: { mode: "once", runAt: null } },
			code: "invalid_schedule",
			status: 400,
		},
	])("returns $code before launch", async ({ payload, code, fieldId, status }) => {
		const response = await fetch(
			`${harness.address}/api/launchers/launcher_test_process.local_repo_ui/validate`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(payload),
			},
		);
		expect(response.status).toBe(status);
		expect(await response.json()).toMatchObject({
			errors: [expect.objectContaining({ code, ...(fieldId ? { fieldId } : {}) })],
		});
	});

	it("rejects unknown launchers and malformed validation requests", async () => {
		for (const [id, body, status] of [
			["missing", {}, 404],
			["launcher_test_process.local_repo_ui", { launcherInput: [] }, 400],
		] as const) {
			const response = await fetch(`${harness.address}/api/launchers/${id}/validate`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			});
			expect(response.status).toBe(status);
		}
	});

	it("removes the multiplexed blocking launch route", async () => {
		const response = await globalThis.fetch(
			`${harness.address}/api/launchers/launcher_test_process.local_repo_ui/launch`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ launcherInput: {}, schedule: { mode: "now" } }),
			},
		);
		expect(response.status).toBe(404);
	});

	it("rejects immediate submissions on the future-launch route", async () => {
		const response = await globalThis.fetch(
			`${harness.address}/api/launchers/launcher_test_process.local_repo_ui/future-launches`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ launcherInput: {}, schedule: { mode: "now" } }),
			},
		);
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			errors: [{ code: "invalid_schedule" }],
		});
	});

	it.each([
		{ mode: "once", runAt: "2027-04-25T09:00:00.000Z" },
		{ mode: "cron", cronExpression: "0 9 * * *" },
	])("rejects $mode schedules before immediate launch admission", async (schedule) => {
		const idempotencyKey = crypto.randomUUID();
		const response = await globalThis.fetch(
			`${harness.address}/api/launchers/launcher_test_process.local_repo_ui/launch-runs`,
			{
				method: "POST",
				headers: { "content-type": "application/json", "idempotency-key": idempotencyKey },
				body: JSON.stringify({ launcherInput: {}, schedule }),
			},
		);
		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({
			errors: [
				{
					code: "invalid_schedule",
					message: "Immediate launches require schedule mode 'now'",
				},
			],
		});
		expect(harness.ctx.deps.launchRuns.getByIdempotencyKey(idempotencyKey)).toBeNull();
	});

	it("lists UI-visible launchers with model-config schema metadata", async () => {
		const response = await fetch(`${harness.address}/api/launchers`);
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.launchers).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					id: "launcher_test_process.local_repo_ui",
					processId: "launcher_test_process",
					label: "Local Repo Flow",
					launchConfigSchema: expect.objectContaining({
						fields: expect.arrayContaining([
							expect.objectContaining({
								id: "repoPath",
								rememberRecentValues: true,
							}),
						]),
					}),
					modelConfigSchema: expect.objectContaining({
						profilesByTurn: {
							launcher_plan_turn: [
								expect.objectContaining({ id: "claude_fast" }),
								expect.objectContaining({ id: "local_qwen" }),
							],
						},
						availableProfiles: [
							expect.objectContaining({ id: "claude_fast", availability: "available" }),
							expect.objectContaining({ id: "local_qwen", availability: "available" }),
						],
						llmTurns: [{ turnId: "launcher_plan_turn", description: "Launcher setup turn" }],
					}),
				}),
				expect.objectContaining({
					id: "launcher_test_process.prefilled_model_ui",
					processId: "launcher_test_process",
					label: "Prefilled Model Flow",
				}),
			]),
		);
	});

	it("reads launcher metadata and schedule labels without running readiness hooks", async () => {
		const { app } = harness.ctx;
		const base = "/api/launchers/launcher_test_process.readiness_ui";
		const launcherInput = { prompt: "usable" };
		const schedule = await app.inject({
			url: `${base}/future-launches`,
			method: "POST",
			payload: {
				launcherInput,
				title: "Future review",
				schedule: { mode: "once", runAt: futureIso() },
			},
		});
		expect(schedule.statusCode).toBe(201);
		const detail = `/api/future-executions/${schedule.json().futureExecution.id}`;
		onTestFinished(async () => {
			await app.inject({ url: detail, method: "DELETE" });
		});
		readinessChecks.mockClear();
		for (const url of [
			`${base}/defaults`,
			`${base}/recent-values`,
			"/api/processes/overview",
			"/api/processes/browse?status=scheduled&query=readiness",
			"/api/processes/sidebar/launcher_test_process",
		]) {
			expect((await app.inject({ url })).statusCode, url).toBe(200);
		}
		expect((await app.inject({ url: detail })).json().launcherLabel).toBe("Readiness");
		for (const path of ["model-config-preview", "draft"]) {
			const response = await app.inject({
				url: `${base}/${path}`,
				method: "POST",
				payload: { launcherInput },
			});
			expect(response.statusCode).toBe(200);
		}
		expect(readinessChecks).not.toHaveBeenCalled();
		await app.inject({ url: "/api/launchers" });
		await app.inject({ url: `${base}/readiness`, method: "POST", payload: { launcherInput } });
		expect(readinessChecks.mock.calls).toEqual([[{}], [launcherInput]]);
	});

	it("shares local readiness between the gallery, selected input endpoint and launch admission", async () => {
		const base = `${harness.address}/api/launchers/launcher_test_process.readiness_ui`;
		const overview = await (await fetch(`${harness.address}/api/launchers`)).json();
		const launcher = overview.launchers.find(
			(item: { id: string }) => item.id === "launcher_test_process.readiness_ui",
		);
		expect(launcher.readiness.status).toBe("partial");
		for (const [prompt, status] of [
			["missing", "blocked"],
			["usable", "ready"],
		]) {
			const response = await fetch(`${base}/readiness`, json({ launcherInput: { prompt } }));
			expect(response.status).toBe(200);
			const body = await response.json();
			expect(body.readiness.status).toBe(status);
			if (status === "blocked") expect(body.readiness.issues).toEqual(launcher.readiness.issues);
		}
		const response = await submitImmediateLaunch(
			`${base}/launch-runs`,
			json({ launcherInput: { prompt: "missing" }, schedule: { mode: "now" } }),
		);
		const run = await readLaunchRun(response, "failed");
		expect(run.instanceId).toBeNull();
		expect(JSON.stringify(run)).toContain(
			"Required profile is missing. Configure the profile and restart.",
		);
		const validResponse = await submitImmediateLaunch(
			`${base}/launch-runs`,
			json({ launcherInput: { prompt: "usable" }, schedule: { mode: "now" } }),
		);
		const validRun = await readLaunchRun(validResponse, "completed");
		expect(validRun.instanceId).not.toBeNull();
		const unknown = await fetch(`${harness.address}/api/launchers/missing/readiness`, json({}));
		expect(unknown.status).toBe(404);
	});

	it("resolves launcher defaults and options", async () => {
		const defaultsResponse = await fetch(
			`${harness.address}/api/launchers/launcher_test_process.local_repo_ui/defaults`,
		);
		const defaultsBody = await defaultsResponse.json();
		expect(defaultsResponse.status).toBe(200);
		expect(defaultsBody.defaults).toEqual({
			repoPath: "/tmp/project",
			baseBranch: "main",
			prompt: "Ship it",
		});

		const optionsResponse = await fetch(
			`${harness.address}/api/launchers/launcher_test_process.local_repo_ui/options`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ launcherInput: { baseBranch: "release" } }),
			},
		);
		const optionsBody = await optionsResponse.json();
		expect(optionsResponse.status).toBe(200);
		expect(optionsBody.options).toEqual({
			baseBranch: [
				{ value: "release", label: "Use release" },
				{ value: "develop", label: "Use develop" },
			],
		});
	});

	it("does not surface field-validation warnings for incomplete launcher defaults", async () => {
		const response = await fetch(
			`${harness.address}/api/launchers/launcher_test_process.partial_defaults_ui/defaults`,
		);
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.defaults).toEqual({ repoPath: "", prompt: "" });
		expect(body.warnings).toBeUndefined();
	});

	it("prefills launcher-provided model config in launcher defaults", async () => {
		const response = await fetch(
			`${harness.address}/api/launchers/launcher_test_process.prefilled_model_ui/defaults`,
		);
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.defaults).toEqual({
			repoPath: "/tmp/prefilled-model",
			baseBranch: "main",
			prompt: "Ship it",
		});
		expect(body.modelConfig).toEqual({
			defaultModelProfileId: "local_qwen",
			turnConfigs: {
				launcher_plan_turn: { modelProfileId: "claude_fast" },
			},
		});
	});

	it("retains invalid launcher-prefilled choices and returns warnings for correction", async () => {
		const restrictedHarness = await createIntegrationHarness({
			extensionCatalog: buildExtensionCatalogFromModules([launcherTestExtension]),
			inProcessWorkers: false,
			configOverride(config) {
				applyLauncherModelConfig(config);
				config.process_configs = {
					launcher_test_process: {
						allowed_model_profiles: ["local_qwen"],
						turn_configs: {},
					},
				};
			},
		});

		try {
			const response = await fetch(
				`${restrictedHarness.address}/api/launchers/launcher_test_process.prefilled_model_ui/defaults`,
			);
			const body = await response.json();

			expect(response.status).toBe(200);
			expect(body.modelConfig).toEqual({
				defaultModelProfileId: "local_qwen",
				turnConfigs: { launcher_plan_turn: { modelProfileId: "claude_fast" } },
			});
			expect(body.warnings).toEqual([
				expect.objectContaining({
					code: "invalid_model_config",
					message:
						"Model profile 'claude_fast' is not allowed for process 'launcher_test_process' (turn 'launcher_plan_turn')",
				}),
			]);
		} finally {
			await restrictedHarness.close();
		}
	});

	it("lets launch requests clear a prefilled launcher model config", async () => {
		const response = await submitImmediateLaunch(
			`${harness.address}/api/launchers/launcher_test_process.prefilled_model_ui/launch-runs`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					launcherInput: {
						repoPath: "/tmp/prefilled-model",
						baseBranch: "main",
						prompt: "Ship it",
					},
					modelConfig: {},
				}),
			},
		);
		const body = await readCompletedLaunch(response);

		expect(body.process).toMatchObject({
			defaultModelProfileId: null,
			turnConfigsJson: null,
		});
	});

	it("resolves one non-executable draft for validation, model choices and settings", async () => {
		const { app, deps } = harness.ctx;
		const preview = vi.spyOn(deps.launcherService, "resolveUiLauncherPreview");
		const launch = vi.spyOn(deps.launcherService, "resolveUiLauncher");
		onTestFinished(() => {
			preview.mockRestore();
			launch.mockRestore();
		});
		const url = "/api/launchers/launcher_test_process.local_repo_ui/draft";
		const launcherInput = {
			repoPath: "/tmp/draft",
			prompt: "Review",
			initialModelProfileId: "local_qwen",
		};
		const draft = async (payload: Record<string, unknown>) => {
			preview.mockClear();
			const response = await app.inject({ url, method: "POST", payload });
			expect(response.statusCode).toBe(200);
			expect(preview).toHaveBeenCalledTimes(1);
			expect(launch).not.toHaveBeenCalled();
			return response.json();
		};
		expect(await draft({ launcherInput })).toMatchObject({
			errors: [],
			preview: {
				defaultModel: { source: "instance_default", profile: { id: "local_qwen" } },
				settingsSubjectId: expect.any(String),
				settingsExplanations: expect.any(Array),
			},
		});
		expect(await draft({ launcherInput, modelConfig: {} })).toMatchObject({
			errors: [],
			preview: { defaultModel: { source: "catalog_default", profile: { id: "claude_fast" } } },
		});
		expect(
			await draft({ launcherInput: {}, modelConfig: { defaultModelProfileId: "local_qwen" } }),
		).toMatchObject({
			errors: [{ code: "required", fieldId: "repoPath" }],
			preview: { defaultModel: { profile: { id: "local_qwen" } } },
		});
		expect(
			await draft({ launcherInput, schedule: { mode: "cron", cronExpression: "invalid" } }),
		).toMatchObject({
			errors: [{ code: "invalid_schedule" }],
			preview: { defaultModel: { profile: { id: "local_qwen" } } },
		});
		expect(
			await draft({ launcherInput, modelConfig: { defaultModelProfileId: "missing" } }),
		).toMatchObject({
			errors: [{ code: "invalid_model_config" }],
			preview: null,
		});
	});

	it("builds a model preview from launcher input, config defaults, and turn selectors", async () => {
		const response = await fetch(
			`${harness.address}/api/launchers/launcher_test_process.local_repo_ui/model-config-preview`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					launcherInput: {
						repoPath: "/tmp/project",
						baseBranch: "main",
						prompt: "Ship it",
					},
					modelConfig: {},
				}),
			},
		);
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.preview).toMatchObject({
			defaultModel: {
				source: "catalog_default",
				profile: { id: "claude_fast" },
			},
			turns: [
				{
					turnId: "launcher_plan_turn",
					effective: {
						source: "catalog_default",
						profile: { id: "claude_fast" },
					},
				},
			],
		});
	});

	it("previews the launcher-input-derived model used by the actual launch", async () => {
		const request = {
			launcherInput: {
				repoPath: "/tmp/repo",
				baseBranch: "main",
				prompt: "Ship it",
				initialModelProfileId: "local_qwen",
			},
		};
		const previewResponse = await fetch(
			`${harness.address}/api/launchers/launcher_test_process.local_repo_ui/model-config-preview`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(request),
			},
		);
		const previewBody = await previewResponse.json();

		expect(previewResponse.status).toBe(200);
		expect(previewBody.preview.defaultModel).toMatchObject({
			source: "instance_default",
			profile: { id: "local_qwen" },
		});

		const launchResponse = await submitImmediateLaunch(
			`${harness.address}/api/launchers/launcher_test_process.local_repo_ui/launch-runs`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(request),
			},
		);
		const launchBody = await readCompletedLaunch(launchResponse);

		expect(launchBody.process.defaultModelProfileId).toBe("local_qwen");
	});

	it("uses process-config defaults and turn settings in the model preview", async () => {
		const configuredHarness = await createIntegrationHarness({
			extensionCatalog: buildExtensionCatalogFromModules([launcherTestExtension]),
			inProcessWorkers: false,
			configOverride(config) {
				applyLauncherModelConfig(config);
				config.process_configs = {
					launcher_test_process: {
						default_model_profile: "claude_fast",
						turn_configs: {
							launcher_plan_turn: { model_profile: "local_qwen" },
						},
					},
				};
			},
		});

		try {
			const response = await fetch(
				`${configuredHarness.address}/api/launchers/launcher_test_process.local_repo_ui/model-config-preview`,
				{
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						launcherInput: {
							repoPath: "/tmp/project",
							baseBranch: "main",
							prompt: "Ship it",
						},
						modelConfig: {},
					}),
				},
			);
			const body = await response.json();

			expect(response.status).toBe(200);
			expect(body.preview).toMatchObject({
				defaultModel: {
					source: "process_config_default",
					profile: { id: "claude_fast" },
				},
				turns: [
					{
						turnId: "launcher_plan_turn",
						effective: {
							source: "process_config_turn",
							profile: { id: "local_qwen" },
						},
					},
				],
			});
		} finally {
			await configuredHarness.close();
		}
	});

	it("treats selected launch-time defaults as instance-level preview inputs", async () => {
		const response = await fetch(
			`${harness.address}/api/launchers/launcher_test_process.local_repo_ui/model-config-preview`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					launcherInput: {
						repoPath: "/tmp/project",
						baseBranch: "main",
						prompt: "Ship it",
					},
					modelConfig: {
						defaultModelProfileId: "local_qwen",
						turnConfigs: {
							launcher_plan_turn: { modelProfileId: "claude_fast" },
						},
					},
				}),
			},
		);
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.preview).toMatchObject({
			defaultModel: {
				source: "instance_default",
				profile: { id: "local_qwen" },
			},
			turns: [
				{
					turnId: "launcher_plan_turn",
					effective: {
						source: "instance_turn_config",
						profile: { id: "claude_fast" },
					},
				},
			],
		});
	});

	it("rejects invalid model-config preview requests", async () => {
		const response = await fetch(
			`${harness.address}/api/launchers/launcher_test_process.local_repo_ui/model-config-preview`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					launcherInput: {
						repoPath: "/tmp/project",
						baseBranch: "main",
						prompt: "Ship it",
					},
					modelConfig: { defaultModelProfileId: "missing-model" },
				}),
			},
		);
		const body = await response.json();

		expect(response.status).toBe(400);
		expect(body.errors).toEqual(
			expect.arrayContaining([expect.objectContaining({ code: "invalid_model_config" })]),
		);
	});

	it("returns 404 for unknown launcher ids", async () => {
		const response = await fetch(`${harness.address}/api/launchers/unknown-launcher/defaults`);
		const body = await response.json();

		expect(response.status).toBe(404);
		expect(body).toEqual({ error: "Launcher not found" });
	});

	it("returns 400 for non-object launcher options input", async () => {
		const response = await fetch(
			`${harness.address}/api/launchers/launcher_test_process.local_repo_ui/options`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify("hello"),
			},
		);
		const body = await response.json();

		expect(response.status).toBe(400);
		expect(body).toEqual({ error: "launcher request body must be an object" });
	});

	it("rejects mixed flat and wrapped launcher request bodies", async () => {
		const response = await submitImmediateLaunch(
			`${harness.address}/api/launchers/launcher_test_process.local_repo_ui/launch-runs`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					prompt: "Ship it",
					modelConfig: { defaultModelProfileId: "claude_fast" },
				}),
			},
		);
		const body = await response.json();

		expect(response.status).toBe(400);
		expect(body.error).toContain("launcher request body must use");
	});

	it("records validation failure for admitted invalid launch input", async () => {
		const response = await submitImmediateLaunch(
			`${harness.address}/api/launchers/launcher_test_process.local_repo_ui/launch-runs`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ launcherInput: { prompt: "Ship it" } }),
			},
		);
		const launchRun = await readLaunchRun(response, "failed");

		expect(launchRun.instanceId).toBeNull();
		expect(launchRun.steps.filter((step) => step.status === "failed")).toMatchObject([
			{
				id: "validate_request",
				safeSummary: "Review the highlighted launcher fields and try again.",
			},
		]);
	});

	it("rejects launcher-resolved model defaults outside the process allowlist", async () => {
		const restrictedHarness = await createIntegrationHarness({
			extensionCatalog: buildExtensionCatalogFromModules([launcherTestExtension]),
			inProcessWorkers: false,
			configOverride(config) {
				applyLauncherModelConfig(config);
				config.process_configs = {
					launcher_test_process: {
						allowed_model_profiles: ["local_qwen"],
						turn_configs: {},
					},
				};
			},
		});

		try {
			const response = await submitImmediateLaunch(
				`${restrictedHarness.address}/api/launchers/launcher_test_process.local_repo_ui/launch-runs`,
				{
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						launcherInput: {
							repoPath: "/tmp/repo-restricted",
							prompt: "Use restricted model",
							initialModelProfileId: "claude_fast",
						},
					}),
				},
			);
			const launchRun = await readLaunchRun(response, "failed");

			expect(launchRun.instanceId).toBeNull();
			expect(launchRun.steps.filter((step) => step.status === "failed")).toMatchObject([
				{
					id: "resolve_models_skills",
					safeSummary: "Review the launch configuration and try again.",
				},
			]);
			expect(restrictedHarness.ctx.deps.processes.listAll()).toEqual([]);
		} finally {
			await restrictedHarness.close();
		}
	});

	it("rejects disallowed launch-request turn-model overrides before persisting a started process", async () => {
		const restrictedHarness = await createIntegrationHarness({
			extensionCatalog: buildExtensionCatalogFromModules([
				fixedModelLauncherExtension,
				launcherTestExtension,
			]),
			inProcessWorkers: false,
			configOverride(config) {
				applyLauncherModelConfig(config);
				config.process_configs = {
					fixed_model_launcher_process: {
						allowed_model_profiles: ["local_qwen"],
						turn_configs: {},
					},
				};
			},
		});

		try {
			const response = await submitImmediateLaunch(
				`${restrictedHarness.address}/api/launchers/fixed_model_launcher_process.local_repo_ui/launch-runs`,
				{
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						launcherInput: {
							repoPath: "/tmp/fixed-model-repo",
							prompt: "Validate fixed model selection",
						},
						modelConfig: {
							turnConfigs: {
								fixed_model_turn: { modelProfileId: "claude_fast" },
							},
						},
					}),
				},
			);
			const launchRun = await readLaunchRun(response, "failed");

			expect(launchRun.instanceId).toBeNull();
			expect(launchRun.steps.filter((step) => step.status === "failed")).toMatchObject([
				{
					id: "resolve_models_skills",
					safeSummary: "Review the launch configuration and try again.",
				},
			]);
			expect(restrictedHarness.ctx.deps.processes.listAll()).toEqual([]);
		} finally {
			await restrictedHarness.close();
		}
	});

	it("creates a process instance and projects from a resolved launcher", async () => {
		const response = await submitImmediateLaunch(
			`${harness.address}/api/launchers/launcher_test_process.local_repo_ui/launch-runs`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					launcherInput: {
						repoPath: "/tmp/repo",
						prompt: "Implement the change",
						baseBranch: "develop",
					},
				}),
			},
		);
		const body = await readCompletedLaunch(response);

		expect(body.process).toMatchObject({
			processId: "launcher_test_process",
			lifecycleStatus: "discovered",
			metadata: {
				requestedBy: "integration-test",
				launcherId: "launcher_test_process.local_repo_ui",
			},
		});
		expect(body.projects).toEqual([
			expect.objectContaining({
				key: "repo",
				repoLocator: "/tmp/repo",
				baseBranch: "develop",
				workBranch: "feature/test",
				externalId: "42",
				externalUrl: "https://example.invalid/repos/42",
				metadata: expect.objectContaining({ source: "ui" }),
			}),
		]);

		const persistedProcess = harness.ctx.deps.processes.getById(body.process.id);
		const persistedProjects = harness.ctx.deps.projects.listByInstance(body.process.id);
		expect(persistedProcess?.paramsJson).toBe(
			JSON.stringify({
				repoPath: "/tmp/repo",
				baseBranch: "develop",
				prompt: "Implement the change",
			}),
		);
		expect(persistedProcess?.stateJson).toBe(JSON.stringify({ launchedFrom: "/tmp/repo" }));
		expect(persistedProjects).toHaveLength(1);
		expect(persistedProjects[0]?.metadata).toEqual(expect.objectContaining({ source: "ui" }));

		const detailResponse = await fetch(`${harness.address}/api/processes/${body.process.id}`);
		const detailBody = await detailResponse.json();
		expect(detailResponse.status).toBe(200);
		expect(detailBody.launchConfiguration).toMatchObject({
			launcherId: "launcher_test_process.local_repo_ui",
			launcherLabel: "Local Repo Flow",
			launcherSchemaTitle: "Local Repo Flow",
			paramsParseError: null,
			parameters: [
				{ fieldId: "repoPath", label: "Repo", value: "/tmp/repo" },
				{ fieldId: "prompt", label: "Prompt", value: "Implement the change" },
				{ fieldId: "baseBranch", label: "Base Branch", value: "develop" },
			],
			projects: [
				{
					key: "repo",
					repoLocator: "/tmp/repo",
					repoLocatorKind: "local_path",
					baseBranch: "develop",
					workBranch: "feature/test",
					externalId: "42",
					externalUrl: "https://example.invalid/repos/42",
					pipelineStatus: null,
				},
			],
		});

		const recentsResponse = await fetch(
			`${harness.address}/api/launchers/launcher_test_process.local_repo_ui/recent-values`,
		);
		const recentsBody = await recentsResponse.json();
		expect(recentsResponse.status).toBe(200);
		expect(recentsBody.values).toEqual({ repoPath: ["/tmp/repo"] });
	});

	it("persists a generated process title for immediate launches", async () => {
		const titledHarness = await createTitleTestHarness("Generated immediate title");
		try {
			const response = await submitImmediateLaunch(
				`${titledHarness.address}/api/launchers/launcher_test_process.local_repo_ui/launch-runs`,
				{
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						launcherInput: {
							repoPath: "/tmp/repo",
							baseBranch: "develop",
							prompt: "Implement the change",
						},
					}),
				},
			);
			const body = await readCompletedLaunch(response);

			expect([null, "Generated immediate title"]).toContain(body.process.title);
			await waitFor(
				() => titledHarness.ctx.deps.processes.getById(body.process.id)?.title,
				(value) => value === "Generated immediate title",
			);
		} finally {
			await titledHarness.close();
		}
	});

	it("normalizes explicitly submitted process titles before persistence", async () => {
		const titledHarness = await createTitleTestHarness("Generated immediate title");
		try {
			const response = await submitImmediateLaunch(
				`${titledHarness.address}/api/launchers/launcher_test_process.local_repo_ui/launch-runs`,
				{
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						title: "  Explicit\n launch title  ",
						launcherInput: {
							repoPath: "/tmp/repo",
							baseBranch: "develop",
							prompt: "Implement the change",
						},
					}),
				},
			);
			const body = await readCompletedLaunch(response);

			expect(body.process.title).toBe("Explicit launch title");
		} finally {
			await titledHarness.close();
		}
	});

	it("returns the submitted title in retry config for launched UI processes", async () => {
		const titledHarness = await createTitleTestHarness("Generated retry title");
		try {
			const launchResponse = await submitImmediateLaunch(
				`${titledHarness.address}/api/launchers/launcher_test_process.local_repo_ui/launch-runs`,
				{
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						title: "Retry this title",
						launcherInput: {
							repoPath: "/tmp/retry-repo",
							baseBranch: "develop",
							prompt: "Implement the change",
						},
					}),
				},
			);
			const launchBody = await readCompletedLaunch(launchResponse);

			const retryResponse = await fetch(
				`${titledHarness.address}/api/processes/${launchBody.process.id}/retry-config`,
			);
			const retryBody = await retryResponse.json();

			expect(retryResponse.status).toBe(200);
			expect(retryBody).toMatchObject({
				launcherId: "launcher_test_process.local_repo_ui",
				title: "Retry this title",
				launcherInput: {
					repoPath: "/tmp/retry-repo",
					baseBranch: "develop",
					prompt: "Implement the change",
				},
			});
		} finally {
			await titledHarness.close();
		}
	});

	it("stores the generated process title on scheduled launches", async () => {
		const titledHarness = await createTitleTestHarness("Generated scheduled title");
		try {
			const runAt = futureIso();
			const response = await fetch(
				`${titledHarness.address}/api/launchers/launcher_test_process.local_repo_ui/future-launches`,
				{
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						launcherInput: {
							repoPath: "/tmp/scheduled-repo",
							prompt: "Implement later",
						},
						schedule: {
							mode: "once",
							runAt,
						},
					}),
				},
			);
			const body = await response.json();
			const storedExecution = titledHarness.ctx.deps.futureExecutions.getById(
				body.futureExecution.id,
			);

			expect(response.status).toBe(201);
			expect(body.futureExecution.title).toBe("Local Repo Flow");
			expect(storedExecution).not.toBeNull();
			await waitFor(
				() => {
					const updated = titledHarness.ctx.deps.futureExecutions.getById(body.futureExecution.id);
					return updated
						? parseFutureLaunchPayloadOrThrow(updated.payloadJson).launchPlan.processInput.title
						: null;
				},
				(value) => value === "Generated scheduled title",
			);
		} finally {
			await titledHarness.close();
		}
	});

	it("preserves an explicitly submitted title in scheduled launch requests", async () => {
		const titledHarness = await createTitleTestHarness("Generated scheduled title");
		try {
			const runAt = futureIso();
			const response = await fetch(
				`${titledHarness.address}/api/launchers/launcher_test_process.local_repo_ui/future-launches`,
				{
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						title: "Explicit scheduled title",
						launcherInput: {
							repoPath: "/tmp/scheduled-repo",
							prompt: "Implement later",
						},
						schedule: {
							mode: "once",
							runAt,
						},
					}),
				},
			);
			const body = await response.json();
			const storedExecution = titledHarness.ctx.deps.futureExecutions.getById(
				body.futureExecution.id,
			);

			expect(response.status).toBe(201);
			expect(body.futureExecution.title).toBe("Explicit scheduled title");
			expect(body.futureExecution.launchTitle).toBe("Explicit scheduled title");
			expect(
				storedExecution
					? parseFutureLaunchPayloadOrThrow(storedExecution.payloadJson).launchPlan.processInput
							.title
					: null,
			).toBe("Explicit scheduled title");
		} finally {
			await titledHarness.close();
		}
	});

	it("caps explicitly submitted scheduled titles before storing the future execution", async () => {
		const titledHarness = await createTitleTestHarness("Generated scheduled title");
		try {
			const runAt = futureIso();
			const response = await fetch(
				`${titledHarness.address}/api/launchers/launcher_test_process.local_repo_ui/future-launches`,
				{
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						title:
							"Explicit scheduled title that keeps rambling far beyond what should be shown to operators in compact list views",
						launcherInput: {
							repoPath: "/tmp/scheduled-repo",
							prompt: "Implement later",
						},
						schedule: {
							mode: "once",
							runAt,
						},
					}),
				},
			);
			const body = await response.json();
			const storedExecution = titledHarness.ctx.deps.futureExecutions.getById(
				body.futureExecution.id,
			);
			const storedTitle = storedExecution
				? parseFutureLaunchPayloadOrThrow(storedExecution.payloadJson).launchPlan.processInput.title
				: null;

			expect(response.status).toBe(201);
			expect(body.futureExecution.launchTitle?.length).toBeLessThanOrEqual(
				MAX_PROCESS_TITLE_LENGTH,
			);
			expect(storedTitle).toContain("Explicit scheduled title that keeps rambling");
			expect(body.futureExecution.launchTitle).toBe(storedTitle);
			expect(storedTitle?.length).toBeLessThanOrEqual(MAX_PROCESS_TITLE_LENGTH);
		} finally {
			await titledHarness.close();
		}
	});

	it("creates a scheduled future launch instead of an immediate process when requested", async () => {
		const initialProcessCount = harness.ctx.deps.processes.listAll().length;
		const initialFutureCount = harness.ctx.deps.futureExecutions.listAll().length;
		const runAt = futureIso();
		const response = await fetch(
			`${harness.address}/api/launchers/launcher_test_process.local_repo_ui/future-launches`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					launcherInput: {
						repoPath: "/tmp/scheduled-repo",
						prompt: "Implement later",
					},
					schedule: {
						mode: "once",
						runAt,
					},
				}),
			},
		);
		const body = await response.json();

		expect(response.status).toBe(201);
		expect(body.futureExecution).toMatchObject({
			kind: "launch",
			scheduleKind: "once",
			launcherId: "launcher_test_process.local_repo_ui",
			nextRunAt: runAt,
		});
		expect(harness.ctx.deps.processes.listAll()).toHaveLength(initialProcessCount);
		expect(harness.ctx.deps.futureExecutions.listAll()).toHaveLength(initialFutureCount + 1);
	});

	it("rejects unknown schedule modes instead of treating them as immediate launches", async () => {
		const initialProcessCount = harness.ctx.deps.processes.listAll().length;
		const initialFutureCount = harness.ctx.deps.futureExecutions.listAll().length;
		const response = await fetch(
			`${harness.address}/api/launchers/launcher_test_process.local_repo_ui/future-launches`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					launcherInput: {
						repoPath: "/tmp/invalid-mode-repo",
						prompt: "Do not launch",
					},
					schedule: {
						mode: "later",
						runAt: futureIso(),
					},
				}),
			},
		);
		const body = await response.json();

		expect(response.status).toBe(400);
		expect(body.errors).toEqual(
			expect.arrayContaining([expect.objectContaining({ code: "invalid_schedule" })]),
		);
		expect(harness.ctx.deps.processes.listAll()).toHaveLength(initialProcessCount);
		expect(harness.ctx.deps.futureExecutions.listAll()).toHaveLength(initialFutureCount);
	});

	it("keeps invalid scheduled launches visible in the process list", async () => {
		const execution = harness.ctx.deps.futureExecutions.create({
			kind: "launch",
			scheduleKind: "once",
			processId: "launcher_test_process",
			launcherId: "launcher_test_process.local_repo_ui",
			payloadJson: "{",
			nextRunAt: "2026-04-26T09:00:00.000Z",
		});

		try {
			const response = await fetch(`${harness.address}/api/processes`);
			const body = await response.json();

			expect(response.status).toBe(200);
			expect(body.futureExecutions).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						id: execution.id,
						kind: "launch",
						launcherId: "launcher_test_process.local_repo_ui",
						subtitle: expect.stringContaining("invalid"),
					}),
				]),
			);
		} finally {
			harness.ctx.deps.futureExecutions.delete(execution.id);
		}
	});

	it("previews the next weekday cron run in UTC after Friday's occurrence", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		onTestFinished(() => vi.useRealTimers());
		vi.setSystemTime("2026-04-24T10:00:00.000Z");
		const response = await fetch(`${harness.address}/api/future-executions/cron-preview`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ expression: "0 9 * * 1-5" }),
		});
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.nextRunAt).toBe("2026-04-27T09:00:00.000Z");
	});

	it("keeps the existing schedule when updating a scheduled launch without resubmitting schedule", async () => {
		const initialProcessCount = harness.ctx.deps.processes.listAll().length;
		const runAt = futureIso();
		const scheduledResponse = await fetch(
			`${harness.address}/api/launchers/launcher_test_process.local_repo_ui/future-launches`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					launcherInput: {
						repoPath: "/tmp/original-scheduled-repo",
						prompt: "Implement later",
					},
					schedule: {
						mode: "once",
						runAt,
					},
				}),
			},
		);
		const scheduledBody = await scheduledResponse.json();
		expect(scheduledResponse.status).toBe(201);

		const updateResponse = await fetch(
			`${harness.address}/api/future-executions/${scheduledBody.futureExecution.id}/launch`,
			{
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					launcherInput: {
						repoPath: "/tmp/updated-scheduled-repo",
						prompt: "Implement later with edits",
					},
				}),
			},
		);
		const updateBody = await updateResponse.json();

		expect(updateResponse.status).toBe(200);
		expect(updateBody.futureExecution).toMatchObject({
			id: scheduledBody.futureExecution.id,
			nextRunAt: runAt,
			scheduleKind: "once",
		});
		const retained = harness.ctx.deps.futureExecutions.getById(scheduledBody.futureExecution.id);
		expect(parseFutureLaunchPayloadOrThrow(retained?.payloadJson ?? "").launcherInput).toEqual({
			repoPath: "/tmp/updated-scheduled-repo",
			prompt: "Implement later with edits",
		});
		expect(harness.ctx.deps.processes.listAll()).toHaveLength(initialProcessCount);
	});

	it("keeps the submitted title when updating only the schedule", async () => {
		const titledHarness = await createTitleTestHarness("Generated scheduled title");
		try {
			const scheduledResponse = await fetch(
				`${titledHarness.address}/api/launchers/launcher_test_process.local_repo_ui/future-launches`,
				{
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						launcherInput: {
							repoPath: "/tmp/title-preserve-repo",
							prompt: "Original prompt",
						},
						schedule: {
							mode: "once",
							runAt: futureIso(),
						},
					}),
				},
			);
			const scheduledBody = await scheduledResponse.json();
			expect(scheduledResponse.status).toBe(201);
			await waitFor(
				() => {
					const updated = titledHarness.ctx.deps.futureExecutions.getById(
						scheduledBody.futureExecution.id,
					);
					return updated
						? parseFutureLaunchPayloadOrThrow(updated.payloadJson).launchPlan.processInput.title
						: null;
				},
				(value) => value === "Generated scheduled title",
			);

			const updatedRunAt = futureIso(48 * 60);
			const updateResponse = await fetch(
				`${titledHarness.address}/api/future-executions/${scheduledBody.futureExecution.id}/launch`,
				{
					method: "PUT",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						title: "Generated scheduled title",
						schedule: {
							mode: "once",
							runAt: updatedRunAt,
						},
					}),
				},
			);
			const updateBody = await updateResponse.json();

			expect(updateResponse.status).toBe(200);
			expect(updateBody.futureExecution.title).toBe("Generated scheduled title");
			expect(updateBody.futureExecution.nextRunAt).toBe(updatedRunAt);
			expect(
				parseFutureLaunchPayloadOrThrow(
					titledHarness.ctx.deps.futureExecutions.getById(scheduledBody.futureExecution.id)
						?.payloadJson ?? "",
				).launchPlan.processInput.title,
			).toBe("Generated scheduled title");
			expect(titledHarness.getQueueCounts().future).toBe(1);
		} finally {
			await titledHarness.close();
		}
	});

	it("regenerates the scheduled title when launcher input changes and the submitted title is blank", async () => {
		const titledHarness = await createTitleTestHarness(
			(launchPlan) => `Generated: ${launchPlan.titleSourceFields?.[0]?.value ?? "missing"}`,
		);
		try {
			const scheduledResponse = await fetch(
				`${titledHarness.address}/api/launchers/launcher_test_process.local_repo_ui/future-launches`,
				{
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						launcherInput: {
							repoPath: "/tmp/title-refresh-repo",
							prompt: "Original prompt",
						},
						schedule: {
							mode: "once",
							runAt: futureIso(),
						},
					}),
				},
			);
			const scheduledBody = await scheduledResponse.json();
			expect(scheduledResponse.status).toBe(201);
			await waitFor(
				() => {
					const updated = titledHarness.ctx.deps.futureExecutions.getById(
						scheduledBody.futureExecution.id,
					);
					return updated
						? parseFutureLaunchPayloadOrThrow(updated.payloadJson).launchPlan.processInput.title
						: null;
				},
				(value) => value === "Generated: Original prompt",
			);

			const updateResponse = await fetch(
				`${titledHarness.address}/api/future-executions/${scheduledBody.futureExecution.id}/launch`,
				{
					method: "PUT",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						title: null,
						launcherInput: {
							repoPath: "/tmp/title-refresh-repo",
							prompt: "Updated prompt",
						},
						modelConfig: {},
						schedule: {
							mode: "once",
							runAt: futureIso(72 * 60),
						},
					}),
				},
			);
			await updateResponse.json();
			const updatedPayload = parseFutureLaunchPayloadOrThrow(
				titledHarness.ctx.deps.futureExecutions.getById(scheduledBody.futureExecution.id)
					?.payloadJson ?? "",
			);

			expect(updateResponse.status).toBe(200);
			expect(updatedPayload.launcherInput).toMatchObject({
				repoPath: "/tmp/title-refresh-repo",
				prompt: "Updated prompt",
			});
			await waitFor(
				() => {
					const updated = titledHarness.ctx.deps.futureExecutions.getById(
						scheduledBody.futureExecution.id,
					);
					return updated
						? parseFutureLaunchPayloadOrThrow(updated.payloadJson).launchPlan.processInput.title
						: null;
				},
				(value) => value === "Generated: Updated prompt",
			);
			expect(titledHarness.getQueueCounts().future).toBe(2);
		} finally {
			await titledHarness.close();
		}
	});

	it("uses the stored launcher payload when a scheduled launch is run now without resubmitting fields", async () => {
		const runAt = futureIso();
		const scheduledResponse = await fetch(
			`${harness.address}/api/launchers/launcher_test_process.local_repo_ui/future-launches`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					launcherInput: {
						repoPath: "/tmp/repo-run-now-from-stored-payload",
						prompt: "Use the original payload",
						baseBranch: "develop",
					},
					modelConfig: {
						defaultModelProfileId: "local_qwen",
					},
					schedule: {
						mode: "once",
						runAt,
					},
				}),
			},
		);
		const scheduledBody = await scheduledResponse.json();
		expect(scheduledResponse.status).toBe(201);

		const runNowResponse = await fetch(
			`${harness.address}/api/future-executions/${scheduledBody.futureExecution.id}/launch`,
			{
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ schedule: { mode: "now" } }),
			},
		);
		const runNowBody = await runNowResponse.json();

		expect(runNowResponse.status).toBe(200);
		expect(runNowBody.process).toMatchObject({
			processId: "launcher_test_process",
			defaultModelProfileId: "local_qwen",
		});
		expect(
			JSON.parse(harness.ctx.deps.processes.getById(runNowBody.process.id)?.paramsJson ?? "{}"),
		).toMatchObject({
			prompt: "Use the original payload",
			repoPath: "/tmp/repo-run-now-from-stored-payload",
			baseBranch: "develop",
		});
		expect(runNowBody.projects).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					repoLocator: "/tmp/repo-run-now-from-stored-payload",
					baseBranch: "develop",
				}),
			]),
		);
		expect(harness.ctx.deps.futureExecutions.getById(scheduledBody.futureExecution.id)).toBeNull();
	});

	it("regenerates the process title when running a scheduled launch now with updated fields and a blank submitted title", async () => {
		const titledHarness = await createTitleTestHarness(
			(launchPlan) => `Generated: ${launchPlan.titleSourceFields?.[0]?.value ?? "missing"}`,
		);
		try {
			const scheduledResponse = await fetch(
				`${titledHarness.address}/api/launchers/launcher_test_process.local_repo_ui/future-launches`,
				{
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						launcherInput: {
							repoPath: "/tmp/run-now-title-repo",
							prompt: "Original prompt",
						},
						schedule: {
							mode: "once",
							runAt: futureIso(),
						},
					}),
				},
			);
			const scheduledBody = await scheduledResponse.json();
			expect(scheduledResponse.status).toBe(201);
			await waitFor(
				() => {
					const updated = titledHarness.ctx.deps.futureExecutions.getById(
						scheduledBody.futureExecution.id,
					);
					return updated
						? parseFutureLaunchPayloadOrThrow(updated.payloadJson).launchPlan.processInput.title
						: null;
				},
				(value) => value === "Generated: Original prompt",
			);

			const runNowResponse = await fetch(
				`${titledHarness.address}/api/future-executions/${scheduledBody.futureExecution.id}/launch`,
				{
					method: "PUT",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						title: null,
						launcherInput: {
							repoPath: "/tmp/run-now-title-repo",
							prompt: "Updated prompt",
						},
						modelConfig: {},
						schedule: { mode: "now" },
					}),
				},
			);
			const runNowBody = await runNowResponse.json();

			expect(runNowResponse.status).toBe(200);
			expect(runNowBody.process.title).toBeNull();
			await waitFor(
				() => titledHarness.ctx.deps.processes.getById(runNowBody.process.id)?.title,
				(value) => value === "Generated: Updated prompt",
			);
			expect(
				titledHarness.ctx.deps.futureExecutions.getById(scheduledBody.futureExecution.id),
			).toBeNull();
			expect(titledHarness.getQueueCounts()).toEqual({ process: 1, future: 1 });
		} finally {
			await titledHarness.close();
		}
	});

	it("keeps consuming a scheduled launch when running it now partially succeeds", async () => {
		const failingSpawn = (() => {
			throw new Error("spawn failed intentionally");
		}) as typeof spawn;
		const failingHarness = await createIntegrationHarness({
			extensionCatalog: buildExtensionCatalogFromModules([launcherTestExtension]),
			inProcessWorkers: false,
			appOverrides: { localWorkerSpawnImpl: failingSpawn },
			configOverride: applyLauncherModelConfig,
		});

		try {
			const runAt = futureIso();
			const scheduledResponse = await fetch(
				`${failingHarness.address}/api/launchers/launcher_test_process.local_repo_ui/future-launches`,
				{
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						launcherInput: {
							repoPath: "/tmp/repo-run-now-fail",
							prompt: "Run now later",
							startNow: true,
						},
						schedule: {
							mode: "once",
							runAt,
						},
					}),
				},
			);
			const scheduledBody = await scheduledResponse.json();
			expect(scheduledResponse.status).toBe(201);

			const runNowResponse = await fetch(
				`${failingHarness.address}/api/future-executions/${scheduledBody.futureExecution.id}/launch`,
				{
					method: "PUT",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						launcherInput: {
							repoPath: "/tmp/repo-run-now-fail",
							prompt: "Run now later",
							startNow: true,
						},
						schedule: { mode: "now" },
					}),
				},
			);
			const runNowBody = await runNowResponse.json();
			expect(runNowResponse.status).toBe(200);
			expect(runNowBody.process.processId).toBe("launcher_test_process");
			await waitFor(
				() => failingHarness.ctx.deps.processes.getById(runNowBody.process.id)?.lifecycleStatus,
				(status) => status === "error",
			);
			expect(
				failingHarness.ctx.deps.futureExecutions.getById(scheduledBody.futureExecution.id),
			).toBeNull();
		} finally {
			await failingHarness.close();
		}
	});

	it("retains the process and failed launch step when worker start fails after admission", async () => {
		const failingSpawn = (() => {
			throw new Error("spawn failed intentionally");
		}) as typeof spawn;
		const failingHarness = await createIntegrationHarness({
			extensionCatalog: buildExtensionCatalogFromModules([launcherTestExtension]),
			inProcessWorkers: false,
			appOverrides: { localWorkerSpawnImpl: failingSpawn },
			configOverride: applyLauncherModelConfig,
		});

		try {
			const response = await submitImmediateLaunch(
				`${failingHarness.address}/api/launchers/launcher_test_process.local_repo_ui/launch-runs`,
				{
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						launcherInput: {
							repoPath: "/tmp/repo-start-fail",
							prompt: "Start but fail",
							startNow: true,
						},
					}),
				},
			);
			const launchRun = await readLaunchRun(response, "failed");
			const body = await readLaunchProcess(response.url, launchRun);

			expect(launchRun.steps.filter((step) => step.status === "failed")).toMatchObject([
				{ id: "start_worker" },
			]);
			expect(body.process).toMatchObject({
				processId: "launcher_test_process",
				selectedTurnId: "launcher_plan_turn",
				lifecycleStatus: "error",
			});
			expect(body.projects).toEqual([
				expect.objectContaining({
					key: "repo",
					repoLocator: "/tmp/repo-start-fail",
				}),
			]);

			const persistedProcess = failingHarness.ctx.deps.processes.getById(body.process.id);
			const persistedProjects = failingHarness.ctx.deps.projects.listByInstance(body.process.id);
			expect(persistedProcess).toMatchObject({
				selectedTurnId: "launcher_plan_turn",
				lifecycleStatus: "error",
			});
			const failedStart =
				persistedProcess?.currentExecution?.kind === "worker_start"
					? failingHarness.ctx.deps.turnStarts.getById(persistedProcess.currentExecution.id)
					: null;
			expect(failedStart?.state).toMatchObject({
				kind: "bootstrap_failed",
				code: "worker_spawn_failed",
			});
			expect(persistedProjects).toHaveLength(1);
		} finally {
			await failingHarness.close();
		}
	});

	it("supports launchers that start the new process instance immediately", async () => {
		const repoPath = await mkdtemp(join(tmpdir(), "leitwerk-launcher-start-"));
		let startHarness: IntegrationHarness | undefined;
		try {
			execFileSync("git", ["init", "--initial-branch=main", repoPath]);
			execFileSync("git", [
				"-C",
				repoPath,
				"-c",
				"core.hooksPath=/dev/null",
				"-c",
				"user.name=Launcher Test",
				"-c",
				"user.email=launcher@example.invalid",
				"-c",
				"commit.gpgsign=false",
				"commit",
				"--allow-empty",
				"-m",
				"Initial commit",
			]);
			startHarness = await createIntegrationHarness({
				extensionCatalog: buildExtensionCatalogFromModules([launcherTestExtension]),
				inProcessWorkers: true,
				configOverride: applyLauncherModelConfig,
			});
			const { ctx } = startHarness;
			const response = await submitImmediateLaunch(
				`${startHarness.address}/api/launchers/launcher_test_process.local_repo_ui/launch-runs`,
				{
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						launcherInput: {
							repoPath,
							prompt: "Start immediately",
							startNow: true,
						},
					}),
				},
			);
			const body = await readCompletedLaunch(response);

			expect(body.process).toMatchObject({
				processId: "launcher_test_process",
			});

			// Admission is not startup acceptance. Wait for execution, not a transient
			// active state or a lease that can exist before workspace preparation fails.
			const process = await waitFor(
				() => ctx.deps.processes.getById(body.process.id),
				(value) => value?.lifecycleStatus === "completed" || value?.lifecycleStatus === "error",
			);
			const detail = await globalThis.fetch(
				`${startHarness.address}/api/processes/${body.process.id}`,
			);
			expect(process, await detail.text()).toMatchObject({ lifecycleStatus: "completed" });
			expect(ctx.deps.turnRecords.listByInstance(body.process.id)).toEqual([
				expect.objectContaining({ turnId: "launcher_plan_turn" }),
			]);
		} finally {
			try {
				await startHarness?.close();
			} finally {
				await rm(repoPath, { recursive: true, force: true });
			}
		}
	});
});
