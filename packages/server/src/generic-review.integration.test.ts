import { randomUUID } from "node:crypto";
import { buildExtensionCatalogFromModules } from "@leitwerk-dev/extension-runtime/testing";
import {
	createEmptyStructuralProcessState,
	defineProcess,
	emptyParamsCodec,
	humanTurn,
	type LeitwerkExtensionModule,
	type LlmTurnDefinition,
	llmTurn,
	structuralStateCodec,
} from "@leitwerk-dev/process-sdk";
import { fixtureModelProviders } from "@leitwerk-dev/test-support";
import {
	createIntegrationHarness,
	type IntegrationHarness,
	waitForValue as waitFor,
} from "@leitwerk-dev/test-support/integration";
import { createIpcMessage } from "@leitwerk-dev/worker-protocol";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { withActionOverrides } from "./test-helpers/process-fixtures.js";

function createLlmTurn<TOutcome extends string>(
	id: string,
	outcomes: NonNullable<LlmTurnDefinition<TOutcome>["outcomes"]>,
): LlmTurnDefinition<TOutcome> {
	return llmTurn({
		availableTools: [],
		description: id,
		completionMode: "turn_end",
		branchType: "primary",
		context: "full",
		prompt: async () => id,
		outcomes,
	});
}

const generatePlanTurn: LlmTurnDefinition<"plan_saved"> = {
	...createLlmTurn("generate_plan", {
		plan_saved: {
			description: "plan saved",
			to: "run_llm_review",
			parameters: {
				summary: {
					type: "string",
					description: "summary",
					required: true,
					requiredErrorCode: "summary_required",
				},
				acceptanceCriteria: {
					type: "array",
					description: "criteria",
					items: { type: "string" },
					required: true,
					requiredErrorCode: "acceptance_criteria_required",
					minItems: 1,
					minItemsErrorCode: "acceptance_criteria_required",
				},
				planMarkdown: {
					type: "string",
					description: "plan markdown",
					required: true,
					requiredErrorCode: "plan_markdown_required",
				},
			},
		},
	}),
	resultSemanticRef: "plan",
};

const runLlmReviewTurn: LlmTurnDefinition<"no_issues" | "issues_found"> = {
	...createLlmTurn("run_llm_review", {
		no_issues: {
			description: "no issues",
			parameters: {},
			to: "plan_review",
		},
		issues_found: {
			description: "issues found",
			to: "plan_review",
			parameters: {
				reviewMarkdown: {
					type: "string",
					description: "review",
					required: true,
					requiredErrorCode: "review_markdown_required",
				},
				issueCount: {
					type: "number",
					description: "count",
					minimum: 0,
					minimumErrorCode: "invalid_issue_count",
					invalidErrorCode: "invalid_issue_count",
				},
			},
		},
	}),
	resultSemanticRef: "review",
};

const planReviewTurn = humanTurn({
	description: "Review the generated plan",
	actions: {
		approve_plan: {
			label: "Approve plan",
			acceptanceState: "accepted",
			trigger: "plan_approved",
			to: "implement",
			effect: ({ ctx }) => ({ state: { ...ctx.state } }),
			preview: { kind: "trigger", trigger: "plan_approved" },
			schedulable: true,
		},
		request_revision: {
			label: "Request revision",
			acceptanceState: "requires_changes",
			trigger: "revision_requested",
			to: "generate_plan",
			form: {
				id: "request_revision_form",
				title: "Request revision",
				fields: [
					{
						id: "message",
						label: "Message",
						kind: "textarea",
						primaryPrompt: true,
						required: true,
					},
				],
			},
			effect: ({ input, ctx }) => {
				const message = typeof input.message === "string" ? input.message.trim() : "";
				if (!message) {
					throw new Error("message is required");
				}
				return { state: { ...ctx.state } };
			},
			preview: { kind: "trigger", trigger: "revision_requested" },
			schedulable: true,
		},
		finish_review: {
			label: "Finish review",
			acceptanceState: "accepted",
			complete: true,
		},
		close_review: {
			label: "Close review",
			acceptanceState: "neutral",
			branches: { finish: { complete: true }, abort: { lifecycleStatus: "aborted" } },
			choose: () => "abort" as const,
		},
	},
});

const implementTurn = createLlmTurn("implement", {
	done: {
		description: "done",
		parameters: {
			summary: {
				type: "string",
				description: "summary",
				required: true,
				requiredErrorCode: "summary_required",
			},
		},
	},
});

const sideEffectPlanReviewTurn = humanTurn({
	description: "Review the generated plan with a side-effect execute-only action",
	actions: {
		approve_legacy: {
			label: "Approve plan",
			acceptanceState: "accepted",
			trigger: "legacy_approved",
			to: "legacy_implement",
			preview: { kind: "trigger", trigger: "legacy_approved" },
			schedulable: true,
		},
	},
});

const sideEffectImplementTurn = createLlmTurn("legacy_implement", {
	done: {
		description: "done",
		parameters: {},
	},
});

const genericPlanReviewProcess = defineProcess<
	Record<string, never>,
	ReturnType<typeof createEmptyStructuralProcessState>
>({
	id: "generic_plan_review_process",
	displayName: "Generic Plan Review Test Process",
	entry: "generate_plan",
	turns: {
		generate_plan: generatePlanTurn,
		run_llm_review: runLlmReviewTurn,
		implement: implementTurn,
		plan_review: planReviewTurn,
	},
	paramsCodec: emptyParamsCodec,
	stateCodec: structuralStateCodec,
	initialState() {
		return createEmptyStructuralProcessState();
	},
});

const sideEffectExecuteReviewProcess = defineProcess<
	Record<string, never>,
	ReturnType<typeof createEmptyStructuralProcessState>
>({
	id: "side_effect_execute_review_process",
	displayName: "Side-Effect Execute Review Test Process",
	entry: "legacy_plan_review",
	turns: {
		legacy_plan_review: sideEffectPlanReviewTurn,
		legacy_implement: sideEffectImplementTurn,
	},
	paramsCodec: emptyParamsCodec,
	stateCodec: structuralStateCodec,
	initialState() {
		return createEmptyStructuralProcessState();
	},
});

const genericPlanReviewExtension: LeitwerkExtensionModule = {
	manifest: { id: "generic-plan-review-test", version: "0.1.0" },
	modelProviders: fixtureModelProviders(
		{ id: "anthropic", modelId: "claude-fast" },
		{ id: "ollama", modelId: "local-qwen" },
	),
	setupCatalog(api) {
		api.registerProcess(genericPlanReviewProcess);
		api.registerProcess(sideEffectExecuteReviewProcess);
	},
};

let app: IntegrationHarness;

function futureIso(minutesAhead = 24 * 60): string {
	return new Date(Date.now() + minutesAhead * 60_000).toISOString();
}

function createStartingLlmTurn(input: {
	instanceId: string;
	turnId: string;
	turnRecordId: string;
}) {
	const startRecordId = `tsr_${input.turnRecordId}`;
	return app.ctx.deps.turnStarts.create({
		id: startRecordId,
		instanceId: input.instanceId,
		turnId: input.turnId,
		turnType: "llm",
		proposedTurnRecordId: input.turnRecordId,
		startKind: "selected_turn",
		recoveryTurnRecordId: null,
		continuation: null,
		state: {
			kind: "starting",
			start: {
				kind: "llm",
				model: {
					profileId: "fixture-profile",
					providerId: "fixture-provider",
					modelId: "fixture-model",
					thinkingLevel: "off",
				},
				providerOptions: {},
				providerWorkerConfig: null,
				piResourceSnapshotDigest: "fixture-resource-digest",
				workerRuntimeProfileId: "local",
				piSettings: {},
			},
		},
	});
}

function attachWorkerReceipt(input: {
	instanceId: string;
	workerId: string;
	startRecordId: string;
}) {
	const start = app.ctx.deps.turnStarts.getById(input.startRecordId);
	if (!start || start.state.kind !== "starting" || start.state.start.kind !== "llm") {
		throw new Error(`Expected starting LLM turn '${input.startRecordId}'`);
	}
	const lease = app.ctx.deps.leases.create({
		instanceId: input.instanceId,
		workerId: input.workerId,
		state: "bootstrapping",
	});
	app.ctx.deps.leases.compareAndSetBootstrapReceipt(lease.id, {
		kind: "llm",
		startRecordId: start.id,
		workerLeaseId: lease.id,
		receiptEpoch: `fixture-${start.id}`,
		verifiedResourceSnapshotDigest: start.state.start.piResourceSnapshotDigest,
		credentialRevision: 1,
		loadedResourceIds: [],
		resolvedModel: {
			providerId: start.state.start.model.providerId,
			modelId: start.state.start.model.modelId,
		},
		preparedStart: {
			pathType: "primary",
			contextMode: "full",
			startTarget: { kind: "current_leaf" },
			forkPiEntryId: null,
		},
		readyAt: new Date().toISOString(),
	});
	app.ctx.deps.leases.update(lease.id, { state: "busy" });
	return { lease, start };
}

beforeAll(async () => {
	const catalog = await buildExtensionCatalogFromModules([genericPlanReviewExtension]);
	const processes = new Map(catalog.processes);
	const legacy = processes.get(sideEffectExecuteReviewProcess.id);
	if (!legacy) throw new Error("Missing legacy test process");
	processes.set(
		legacy.id,
		withActionOverrides(legacy, [
			{
				id: "approve_legacy",
				label: "Approve plan",
				executionMode: "side_effect",
				async execute(_input, ctx) {
					await ctx.transition({
						turnId: "legacy_implement",
						trigger: "legacy_approved",
						state: ctx.state,
					});
				},
			},
		]),
	);
	app = await createIntegrationHarness({
		extensionCatalog: { ...catalog, processes },
		configOverride(config) {
			config.workers.shutdown_grace_period = "100ms";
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
		},
	});
});

afterAll(async () => {
	await app.close();
});

describe("generic review integration", () => {
	it("runs planning -> llm_review -> human_review -> implementing through one selected-turn progression", async () => {
		const workerHandles = new Map<
			string,
			{
				workerId: string;
				instanceId: string;
				process: object;
				send(): void;
				kill(): void;
			}
		>();

		const getWorker = vi
			.spyOn(app.ctx.supervisor, "getWorker")
			.mockImplementation((instanceId) => workerHandles.get(instanceId));
		const spawnWorker = vi
			.spyOn(app.ctx.supervisor, "spawnWorker")
			.mockImplementation(async (instanceId) => {
				const handle = {
					workerId: `wkr_${instanceId}_${workerHandles.size + 1}`,
					instanceId,
					process: {} as never,
					send() {},
					kill() {},
				};
				workerHandles.set(instanceId, handle);
				return handle;
			});
		const stopWorker = vi
			.spyOn(app.ctx.supervisor, "stopWorker")
			.mockImplementation(async (instanceId) => {
				workerHandles.delete(instanceId);
			});
		onTestFinished(() => {
			getWorker.mockRestore();
			spawnWorker.mockRestore();
			stopWorker.mockRestore();
		});

		const process = app.ctx.deps.processes.create({
			processId: "generic_plan_review_process",
			lifecycleStatus: "active",
			selectedTurnId: "generate_plan",
			defaultModelProfileId: "claude_fast",
			selectedTurnModelProfileId: "claude_fast",
			selectedTurnModelSource: "instance_default",
		});
		const workerId = "wkr_generic_plan_review";
		workerHandles.set(process.id, {
			workerId,
			instanceId: process.id,
			process: {} as never,
			send() {},
			kill() {},
		});
		const planStart = createStartingLlmTurn({
			instanceId: process.id,
			turnId: "generate_plan",
			turnRecordId: "trn_plan_1",
		});
		app.ctx.deps.processes.update(process.id, {
			currentExecution: { kind: "worker_start", id: planStart.id },
		});
		attachWorkerReceipt({ instanceId: process.id, workerId, startRecordId: planStart.id });

		app.ctx.ipcHandler.handleMessage(
			createIpcMessage({
				type: "worker.turn_started",
				messageId: randomUUID(),
				instanceId: process.id,
				workerId,
				payload: {
					startRecordId: planStart.id,
					proposedTurnRecordId: "trn_plan_1",
				},
			}),
		);
		await waitFor(
			() => app.ctx.deps.turnStarts.getById(planStart.id),
			(start) => start?.state.kind === "accepted",
		);

		app.ctx.ipcHandler.handleMessage(
			createIpcMessage({
				type: "worker.turn_outcome",
				messageId: randomUUID(),
				instanceId: process.id,
				workerId,
				payload: {
					turnRecordId: "trn_plan_1",
					turnId: "generate_plan",
					outcome: "plan_saved",
					pathType: "primary",
					params: {
						summary: "Draft the rollout plan",
						acceptanceCriteria: ["Ship safely"],
						planMarkdown: "## Plan\n\n- Step 1",
					},
				},
			}),
		);

		const llmReviewProcess = await waitFor(
			() => app.ctx.deps.processes.getById(process.id),
			(current) =>
				current?.selectedTurnId === "run_llm_review" &&
				current.currentExecution?.kind === "worker_start",
		);
		const reviewExecution = llmReviewProcess?.currentExecution;
		expect(reviewExecution).toMatchObject({ kind: "worker_start" });
		if (reviewExecution?.kind !== "worker_start") {
			throw new Error("Expected the review LLM turn to have a current worker start");
		}
		const reviewStart = app.ctx.deps.turnStarts.getById(reviewExecution.id);
		if (reviewStart?.state.kind === "preparation_failed") {
			throw new Error(`Review start preparation failed: ${JSON.stringify(reviewStart.state)}`);
		}
		expect(reviewStart).toMatchObject({
			turnId: "run_llm_review",
			proposedTurnRecordId: expect.any(String),
			state: { kind: "starting" },
		});
		if (!reviewStart) throw new Error("Expected a durable review start");
		const oldLease = app.ctx.deps.leases.getByInstance(process.id);
		if (oldLease) {
			app.ctx.deps.leases.update(oldLease.id, {
				state: "exited",
				exitedAt: new Date().toISOString(),
			});
		}
		const reviewWorkerId = workerHandles.get(process.id)?.workerId ?? workerId;
		attachWorkerReceipt({
			instanceId: process.id,
			workerId: reviewWorkerId,
			startRecordId: reviewStart.id,
		});

		app.ctx.ipcHandler.handleMessage(
			createIpcMessage({
				type: "worker.turn_started",
				messageId: randomUUID(),
				instanceId: process.id,
				workerId: reviewWorkerId,
				payload: {
					startRecordId: reviewStart.id,
					proposedTurnRecordId: reviewStart.proposedTurnRecordId,
				},
			}),
		);
		await waitFor(
			() => app.ctx.deps.turnStarts.getById(reviewStart.id),
			(start) => start?.state.kind === "accepted",
		);

		app.ctx.ipcHandler.handleMessage(
			createIpcMessage({
				type: "worker.turn_outcome",
				messageId: randomUUID(),
				instanceId: process.id,
				workerId: reviewWorkerId,
				payload: {
					turnRecordId: reviewStart.proposedTurnRecordId,
					turnId: "run_llm_review",
					outcome: "no_issues",
					pathType: "primary",
					params: {},
				},
			}),
		);

		await waitFor(
			() => app.ctx.deps.processes.getById(process.id),
			(current) => current?.lifecycleStatus === "waiting",
		);
		expect(workerHandles.has(process.id)).toBe(false);

		const response = await fetch(
			`${app.address}/api/processes/${process.id}/actions/approve_plan`,
			{ method: "POST" },
		);
		expect(response.status).toBe(200);

		await waitFor(
			() => app.ctx.deps.processes.getById(process.id),
			(current) => current?.selectedTurnId === "implement",
		);
		expect(workerHandles.has(process.id)).toBe(true);
	});

	it("persists the source of a valid next-turn model override", async () => {
		const process = app.ctx.deps.processes.create({
			processId: "generic_plan_review_process",
			lifecycleStatus: "waiting",
			selectedTurnId: "plan_review",
			stateJson: JSON.stringify({
				...createEmptyStructuralProcessState(),
			}),
		});

		const response = await fetch(
			`${app.address}/api/processes/${process.id}/actions/approve_plan`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ nextTurnModelProfileId: "local_qwen" }),
			},
		);

		expect(response.status).toBe(200);
		expect(app.ctx.deps.processes.getById(process.id)).toMatchObject({
			selectedTurnId: "implement",
			selectedTurnModelProfileId: "local_qwen",
			selectedTurnModelSource: "action_override",
		});
	});

	it("uses the immutable startup policy for next-turn overrides over the HTTP action route", async () => {
		const previousProcessConfigs = app.ctx.config.process_configs;
		app.ctx.config.process_configs = {
			...previousProcessConfigs,
			generic_plan_review_process: {
				allowed_model_profiles: ["local_qwen"],
				turn_configs: {},
			},
		};

		try {
			const process = app.ctx.deps.processes.create({
				processId: "generic_plan_review_process",
				lifecycleStatus: "waiting",
				selectedTurnId: "plan_review",
			});

			const response = await fetch(
				`${app.address}/api/processes/${process.id}/actions/approve_plan`,
				{
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						input: {},
						nextTurnModelProfileId: "claude_fast",
					}),
				},
			);
			const body = await response.json();

			expect(response.status).toBe(200);
			expect(body.process).toMatchObject({
				selectedTurnId: "implement",
				selectedTurnModelProfileId: "claude_fast",
				selectedTurnModelSource: "action_override",
			});
		} finally {
			app.ctx.config.process_configs = previousProcessConfigs;
		}
	});

	it("keeps the startup model policy immutable when config objects are later mutated", async () => {
		const previousProcessConfigs = app.ctx.config.process_configs;
		app.ctx.config.process_configs = {
			...previousProcessConfigs,
			generic_plan_review_process: {
				allowed_model_profiles: ["local_qwen"],
				turn_configs: {},
			},
		};

		try {
			const process = app.ctx.deps.processes.create({
				processId: "generic_plan_review_process",
				lifecycleStatus: "waiting",
				selectedTurnId: "plan_review",
				stateJson: JSON.stringify({
					...createEmptyStructuralProcessState(),
				}),
			});

			const response = await fetch(
				`${app.address}/api/processes/${process.id}/actions/approve_plan`,
				{
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						nextTurnModelProfileId: "claude_fast",
						schedule: {
							mode: "once",
							runAt: futureIso(),
						},
					}),
				},
			);
			const body = await response.json();

			expect(response.status).toBe(201);
			expect(body.kind).toBe("scheduled");
			expect(app.ctx.deps.futureExecutions.getScheduledActionByInstance(process.id)).toMatchObject({
				modelSelection: {
					modelProfileId: "claude_fast",
					provenance: { kind: "explicit", source: "action_override" },
				},
				blockedReason: null,
			});
		} finally {
			app.ctx.config.process_configs = previousProcessConfigs;
		}
	});

	it("re-resolves inherited selection from the immutable startup policy", async () => {
		const previousProcessConfigs = app.ctx.config.process_configs;
		app.ctx.config.process_configs = {
			...previousProcessConfigs,
			generic_plan_review_process: {
				allowed_model_profiles: ["local_qwen"],
				turn_configs: {},
			},
		};

		try {
			const process = app.ctx.deps.processes.create({
				processId: "generic_plan_review_process",
				lifecycleStatus: "waiting",
				selectedTurnId: "plan_review",
				defaultModelProfileId: "claude_fast",
			});

			const response = await fetch(
				`${app.address}/api/processes/${process.id}/actions/approve_plan`,
				{ method: "POST" },
			);
			expect(response.status).toBe(200);
			expect(app.ctx.deps.processes.getById(process.id)).toMatchObject({
				selectedTurnId: "implement",
				defaultModelProfileId: "claude_fast",
				selectedTurnModelProfileId: "claude_fast",
				selectedTurnModelKind: "explicit",
				selectedTurnModelSource: "instance_default",
			});
		} finally {
			app.ctx.config.process_configs = previousProcessConfigs;
		}
	});

	it("includes action capabilities in process detail responses", async () => {
		const process = app.ctx.deps.processes.create({
			processId: "generic_plan_review_process",
			lifecycleStatus: "waiting",
			selectedTurnId: "plan_review",
			stateJson: JSON.stringify({
				...createEmptyStructuralProcessState(),
			}),
		});

		const response = await fetch(`${app.address}/api/processes/${process.id}`);
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.actions).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					id: "approve_plan",
					supportsScheduling: true,
					supportsNextTurnModelOverride: true,
					preview: expect.objectContaining({
						kind: "turn",
						turnId: "implement",
						turnKind: "llm",
					}),
				}),
				expect.objectContaining({
					id: "request_revision",
					form: expect.objectContaining({
						fields: expect.arrayContaining([expect.objectContaining({ required: true })]),
					}),
				}),
				expect.objectContaining({ id: "close_review", destructive: true, preview: null }),
			]),
		);
		expect(
			body.actions.find((action: { id: string }) => action.id === "finish_review"),
		).not.toHaveProperty("destructive");
	});

	it("hides scheduling and model-override capabilities for side-effect execute-only actions", async () => {
		const process = app.ctx.deps.processes.create({
			processId: "side_effect_execute_review_process",
			lifecycleStatus: "waiting",
			selectedTurnId: "legacy_plan_review",
			stateJson: JSON.stringify({
				...createEmptyStructuralProcessState(),
			}),
		});

		const response = await fetch(`${app.address}/api/processes/${process.id}`);
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.actions).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					id: "approve_legacy",
					supportsScheduling: false,
					supportsNextTurnModelOverride: false,
					preview: expect.objectContaining({
						kind: "turn",
						turnId: "legacy_implement",
						turnKind: "llm",
					}),
				}),
			]),
		);
	});

	it("rejects scheduling for side-effect execute-only actions even when declarative scheduling metadata exists", async () => {
		const process = app.ctx.deps.processes.create({
			processId: "side_effect_execute_review_process",
			lifecycleStatus: "waiting",
			selectedTurnId: "legacy_plan_review",
			stateJson: JSON.stringify({
				...createEmptyStructuralProcessState(),
			}),
		});

		const response = await fetch(
			`${app.address}/api/processes/${process.id}/actions/approve_legacy`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					schedule: {
						mode: "once",
						runAt: futureIso(),
					},
				}),
			},
		);
		const body = await response.json();

		expect(response.status).toBe(400);
		expect(body.code).toBe("action_not_schedulable");
		expect(app.ctx.deps.futureExecutions.getScheduledActionByInstance(process.id)).toBeNull();
	});

	it("returns an unavailable live model preview for side-effect execute-only actions", async () => {
		const process = app.ctx.deps.processes.create({
			processId: "side_effect_execute_review_process",
			lifecycleStatus: "waiting",
			selectedTurnId: "legacy_plan_review",
			stateJson: JSON.stringify({
				...createEmptyStructuralProcessState(),
			}),
		});

		const response = await fetch(
			`${app.address}/api/processes/${process.id}/actions/approve_legacy/model-preview`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ input: {} }),
			},
		);
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.preview).toMatchObject({
			kind: "unavailable",
			unavailableReason: "action_failed",
		});
	});

	it("rejects next-turn model overrides for side-effect execute-only actions", async () => {
		const process = app.ctx.deps.processes.create({
			processId: "side_effect_execute_review_process",
			lifecycleStatus: "waiting",
			selectedTurnId: "legacy_plan_review",
			stateJson: JSON.stringify({
				...createEmptyStructuralProcessState(),
			}),
		});

		const response = await fetch(
			`${app.address}/api/processes/${process.id}/actions/approve_legacy`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ nextTurnModelProfileId: "claude_fast" }),
			},
		);
		const body = await response.json();

		expect(response.status).toBe(400);
		expect(body.code).toBe("action_failed");
		expect(app.ctx.deps.processes.getById(process.id)?.selectedTurnId).toBe("legacy_plan_review");
	});

	it("builds live action model previews from the shared pure plan hook", async () => {
		const process = app.ctx.deps.processes.create({
			processId: "generic_plan_review_process",
			lifecycleStatus: "waiting",
			selectedTurnId: "plan_review",
			stateJson: JSON.stringify({
				...createEmptyStructuralProcessState(),
			}),
		});

		const response = await fetch(
			`${app.address}/api/processes/${process.id}/actions/approve_plan/model-preview`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ input: {} }),
			},
		);
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.preview).toMatchObject({
			kind: "llm_turn",
			turnId: "implement",
			resolvedModel: expect.objectContaining({
				status: "resolved",
				modelProfileId: "claude_fast",
			}),
		});
	});

	it.each([
		"immediate",
		"scheduled",
	])("returns the committed %s action when live updates fail", async (mode) => {
		const { app: server, deps } = app.ctx;
		const process = deps.processes.create({
			processId: "generic_plan_review_process",
			lifecycleStatus: "waiting",
			selectedTurnId: "plan_review",
			stateJson: JSON.stringify(createEmptyStructuralProcessState()),
		});
		const original = deps.broadcaster.broadcast;
		const broadcast = vi.spyOn(deps.broadcaster, "broadcast").mockImplementation((frame) => {
			if (
				frame.instanceId === process.id &&
				(frame.type === "future.updated" || frame.type === "process.updated")
			)
				throw new Error("private-transport-diagnostic");
			original(frame);
		});
		onTestFinished(() => broadcast.mockRestore());
		const url = `/api/processes/${process.id}/actions`;
		let submitUrl = `${url}/finish_review`;
		if (mode === "scheduled") {
			const scheduled = await server.inject({
				method: "POST",
				url: `${url}/approve_plan`,
				payload: { schedule: { mode: "once", runAt: futureIso() } },
			});
			const execution = deps.futureExecutions.getScheduledActionByInstance(process.id);
			expect(execution).not.toBeNull();
			expect(scheduled.statusCode).toBe(200);
			expect(scheduled.json()).toMatchObject({
				kind: "scheduled",
				scheduledAction: { id: execution?.id },
				code: "broadcast_failed",
				error: expect.stringMatching(/^Schedule saved\..*Refresh/),
			});
			expect(scheduled.body).not.toContain("private-transport-diagnostic");
			submitUrl = `/api/future-executions/${execution?.id}/action`;
		}
		const response = await server.inject({
			method: mode === "scheduled" ? "PUT" : "POST",
			url: submitUrl,
			payload: { schedule: { mode: "now" } },
		});
		expect(deps.futureExecutions.getScheduledActionByInstance(process.id)).toBeNull();
		expect(response.statusCode).toBe(200);
		expect(response.json()).toMatchObject({
			process: { id: process.id, selectedTurnId: mode === "scheduled" ? "implement" : null },
			code: mode === "scheduled" ? "post_commit_failed" : "broadcast_failed",
			error: expect.stringMatching(/^Action recorded\..*Refresh/),
		});
		expect(response.body).not.toContain("private-transport-diagnostic");
		expect(deps.turnAnnotations.listByInstance(process.id)).toHaveLength(1);
	});

	it("schedules plan approval actions and rejects duplicates", async () => {
		const process = app.ctx.deps.processes.create({
			processId: "generic_plan_review_process",
			lifecycleStatus: "waiting",
			selectedTurnId: "plan_review",
			stateJson: JSON.stringify({
				...createEmptyStructuralProcessState(),
			}),
		});
		const firstRunAt = futureIso();
		const secondRunAt = futureIso(25 * 60);

		const firstResponse = await fetch(
			`${app.address}/api/processes/${process.id}/actions/approve_plan`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					schedule: {
						mode: "once",
						runAt: firstRunAt,
					},
				}),
			},
		);
		const firstBody = await firstResponse.json();
		expect(firstResponse.status).toBe(201);
		expect(firstBody.scheduledAction).toMatchObject({
			actionId: "approve_plan",
			action: {
				supportsScheduling: true,
				supportsNextTurnModelOverride: true,
				preview: expect.objectContaining({ turnId: "implement", turnKind: "llm" }),
			},
		});

		const secondResponse = await fetch(
			`${app.address}/api/processes/${process.id}/actions/approve_plan`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					schedule: {
						mode: "once",
						runAt: secondRunAt,
					},
				}),
			},
		);
		const secondBody = await secondResponse.json();
		expect(secondResponse.status).toBe(409);
		expect(secondBody.code).toBe("action_locked_by_schedule");
		expect(app.ctx.deps.futureExecutions.getById(firstBody.scheduledAction.id)).toMatchObject({
			nextRunAt: firstRunAt,
		});
		expect(app.ctx.deps.processes.getById(process.id)?.selectedTurnId).toBe("plan_review");
	});

	it("rejects unknown schedule modes for process actions", async () => {
		const process = app.ctx.deps.processes.create({
			processId: "generic_plan_review_process",
			lifecycleStatus: "waiting",
			selectedTurnId: "plan_review",
			stateJson: JSON.stringify({
				...createEmptyStructuralProcessState(),
			}),
		});

		const response = await fetch(
			`${app.address}/api/processes/${process.id}/actions/approve_plan`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					schedule: { mode: "later", runAt: futureIso() },
				}),
			},
		);
		const body = await response.json();

		expect(response.status).toBe(400);
		expect(body.code).toBe("invalid_schedule");
		expect(app.ctx.deps.futureExecutions.getScheduledActionByInstance(process.id)).toBeNull();
		expect(app.ctx.deps.processes.getById(process.id)?.selectedTurnId).toBe("plan_review");
	});

	it("uses the stored scheduled action input when running now without resubmitting the form", async () => {
		const process = app.ctx.deps.processes.create({
			processId: "generic_plan_review_process",
			lifecycleStatus: "waiting",
			selectedTurnId: "plan_review",
			stateJson: JSON.stringify({
				...createEmptyStructuralProcessState(),
			}),
		});
		const runAt = futureIso();
		const scheduledResponse = await fetch(
			`${app.address}/api/processes/${process.id}/actions/request_revision`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					input: { message: "Please expand the rollback plan." },
					schedule: { mode: "once", runAt },
				}),
			},
		);
		const scheduledBody = await scheduledResponse.json();
		expect(scheduledResponse.status).toBe(201);

		const runNowResponse = await fetch(
			`${app.address}/api/future-executions/${scheduledBody.scheduledAction.id}/action`,
			{
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ schedule: { mode: "now" } }),
			},
		);
		const runNowBody = await runNowResponse.json();

		expect(runNowResponse.status).toBe(200);
		expect(runNowBody.process).toMatchObject({ selectedTurnId: "generate_plan" });
		expect(app.ctx.deps.turnAnnotations.listByInstance(process.id)).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					payload: expect.objectContaining({
						actionId: "request_revision",
						submittedFields: [
							{
								fieldId: "message",
								label: "Message",
								value: "Please expand the rollback plan.",
							},
						],
					}),
				}),
			]),
		);
		expect(app.ctx.deps.futureExecutions.getById(scheduledBody.scheduledAction.id)).toBeNull();
	});

	it("keeps the existing schedule when updating a scheduled action without resubmitting schedule", async () => {
		const process = app.ctx.deps.processes.create({
			processId: "generic_plan_review_process",
			lifecycleStatus: "waiting",
			selectedTurnId: "plan_review",
			stateJson: JSON.stringify({
				...createEmptyStructuralProcessState(),
			}),
		});
		const runAt = futureIso();
		const scheduledResponse = await fetch(
			`${app.address}/api/processes/${process.id}/actions/request_revision`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					input: { message: "Please expand the rollback plan." },
					schedule: { mode: "once", runAt },
				}),
			},
		);
		const scheduledBody = await scheduledResponse.json();
		expect(scheduledResponse.status).toBe(201);

		const updateResponse = await fetch(
			`${app.address}/api/future-executions/${scheduledBody.scheduledAction.id}/action`,
			{
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					input: { message: "Please tighten the rollback section even more." },
				}),
			},
		);
		const updateBody = await updateResponse.json();

		expect(updateResponse.status).toBe(200);
		expect(updateBody.scheduledAction).toMatchObject({
			id: scheduledBody.scheduledAction.id,
			nextRunAt: runAt,
			actionId: "request_revision",
		});
		expect(
			JSON.parse(
				app.ctx.deps.futureExecutions.getById(scheduledBody.scheduledAction.id)?.payloadJson ??
					"null",
			),
		).toMatchObject({ input: { message: "Please tighten the rollback section even more." } });
		expect(app.ctx.deps.turnAnnotations.listByInstance(process.id)).toEqual([]);
		expect(app.ctx.deps.futureExecutions.getById(scheduledBody.scheduledAction.id)).not.toBeNull();
	});

	it("omits scheduled action details when the stored payload is invalid", async () => {
		const process = app.ctx.deps.processes.create({
			processId: "generic_plan_review_process",
			lifecycleStatus: "waiting",
			selectedTurnId: "plan_review",
			stateJson: JSON.stringify({
				...createEmptyStructuralProcessState(),
			}),
		});
		const scheduled = app.ctx.deps.futureExecutions.create({
			kind: "action",
			scheduleKind: "once",
			processId: process.processId,
			instanceId: process.id,
			actionId: "approve_plan",
			payloadJson: "{",
			nextRunAt: futureIso(),
		});

		try {
			const response = await fetch(`${app.address}/api/processes/${process.id}`);
			const body = await response.json();

			expect(response.status).toBe(200);
			expect(body.scheduledAction).toBeNull();
		} finally {
			app.ctx.deps.futureExecutions.delete(scheduled.id);
		}
	});

	it("fills scheduled action details from the current action when label metadata is omitted", async () => {
		const process = app.ctx.deps.processes.create({
			processId: "generic_plan_review_process",
			lifecycleStatus: "waiting",
			selectedTurnId: "plan_review",
			stateJson: JSON.stringify({
				...createEmptyStructuralProcessState(),
			}),
		});
		const scheduled = app.ctx.deps.futureExecutions.create({
			kind: "action",
			scheduleKind: "once",
			processId: process.processId,
			instanceId: process.id,
			actionId: "approve_plan",
			payloadJson: JSON.stringify({ input: {}, nextTurnModelProfileId: null }),
			nextRunAt: futureIso(),
		});

		try {
			const response = await fetch(`${app.address}/api/processes/${process.id}`);
			const body = await response.json();

			expect(response.status).toBe(200);
			expect(body.scheduledAction?.id).toBe(scheduled.id);
			expect(body.scheduledAction?.actionId).toBe("approve_plan");
			expect(body.scheduledAction?.actionLabel).toBe("Approve plan");
			expect(body.scheduledAction?.action.label).toBe("Approve plan");
		} finally {
			app.ctx.deps.futureExecutions.delete(scheduled.id);
		}
	});

	it("keeps a scheduled action when running it now fails before commit", async () => {
		const process = app.ctx.deps.processes.create({
			processId: "generic_plan_review_process",
			lifecycleStatus: "waiting",
			selectedTurnId: "plan_review",
			stateJson: JSON.stringify({
				...createEmptyStructuralProcessState(),
			}),
		});
		const scheduled = app.ctx.deps.futureExecutions.create({
			kind: "action",
			scheduleKind: "once",
			processId: process.processId,
			instanceId: process.id,
			actionId: "approve_plan",
			payloadJson: JSON.stringify({
				input: {},
				nextTurnModelProfileId: null,
				actionLabel: "Approve plan",
			}),
			nextRunAt: "2099-04-26T09:00:00.000Z",
		});
		app.ctx.deps.processes.update(process.id, {
			selectedTurnId: "implement",
			lifecycleStatus: "active",
			stateJson: JSON.stringify({
				...createEmptyStructuralProcessState(),
			}),
		});

		const response = await fetch(`${app.address}/api/future-executions/${scheduled.id}/action`, {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ schedule: { mode: "now" } }),
		});
		const body = await response.json();
		expect(response.status).toBe(409);
		expect(body.code).toBe("action_not_visible");
		expect(app.ctx.deps.futureExecutions.getById(scheduled.id)).not.toBeNull();
	});
});
