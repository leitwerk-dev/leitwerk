import type { LaunchModelConfigInput } from "@leitwerk-dev/domain";
import type {
	LauncherDefaultsResponseBody,
	LauncherModelConfigPreviewResponseBody,
	LauncherOptionsResponseBody,
	LauncherReadinessResponseBody,
	LauncherRecentValuesResponseBody,
	LaunchersResponseBody,
	LauncherValidationResponseBody,
	LaunchRunResponseBody,
	ProcessLaunchRunsResponseBody,
	StartLaunchRunResponseBody,
	UiLauncherSummary,
} from "@leitwerk-dev/protocol/http-contracts";
import type { FastifyInstance, FastifyReply, FastifyRequest, FastifySchema } from "fastify";
import type {
	FutureExecutionLifecycle,
	NormalizedScheduledLaunchInput,
} from "../future-execution/index.js";
import { buildProcessFlowViewForProcess } from "../process-graph.js";
import { presentLaunchPlanPreparationIssues } from "../process-model-policy/index.js";
import { buildLauncherModelConfigPreviewForLauncher } from "../process-model-selection.js";
import {
	buildLauncherModelConfigSchema,
	normalizeLauncherRequest,
	type RouteDeps,
	resolveActor,
	sendLauncherLookupFailure,
	sendLauncherMutationResponse,
	sendLauncherRequestNormalizationError,
} from "./process-route-helpers.js";

function invalidSchedule(reply: FastifyReply, message: string) {
	return reply.code(400).send({ errors: [{ code: "invalid_schedule", message }] });
}

export function registerLauncherRoutes(
	app: FastifyInstance,
	deps: RouteDeps,
	futureExecutionLifecycle: FutureExecutionLifecycle,
) {
	app.get("/api/launchers", async () => {
		const launchers: UiLauncherSummary[] = deps.launcherService
			.listUiLaunchers()
			.map((launcher) => ({
				...launcher,
				modelConfigSchema: buildLauncherModelConfigSchema(deps, launcher.processId),
				processFlow: buildProcessFlowViewForProcess(deps.processGraphs, launcher.processId),
				skills: deps.skills.listAvailable(),
			}));
		const body = { launchers } satisfies LaunchersResponseBody;
		return body;
	});

	app.get<{ Params: { launcherId: string } }>(
		"/api/launchers/:launcherId/defaults",
		async (req, reply) => {
			try {
				const defaults = await deps.launcherService.resolveUiDefaults(req.params.launcherId);
				const launcher = deps.launcherService
					.listUiLaunchers()
					.find((candidate) => candidate.id === req.params.launcherId);
				let title: string | null = null;
				let modelConfig: LaunchModelConfigInput = launcher
					? { defaultModelProfileId: null, turnConfigs: {} }
					: {};
				const warnings: Array<{ code: string; message: string; fieldId?: string }> = [];
				if (launcher) {
					const resolved = await deps.launcherService.resolveUiLauncherPreview(
						req.params.launcherId,
						defaults,
					);
					if (resolved.ok) {
						title = resolved.launcher.launchPlan.processInput.title ?? null;
						const preparedLaunchPlan = deps.processModelPolicy.prepareLaunchPlan(
							resolved.launcher.launchPlan,
							{ invalidModelConfig: "retain" },
						);
						if (!preparedLaunchPlan.ok) {
							warnings.push(...presentLaunchPlanPreparationIssues(preparedLaunchPlan.errors));
							modelConfig = {};
						} else {
							warnings.push(...presentLaunchPlanPreparationIssues(preparedLaunchPlan.warnings));
							modelConfig = preparedLaunchPlan.modelConfig;
						}
					}
				}
				const body = {
					defaults,
					title,
					modelConfig,
					...(warnings.length > 0 ? { warnings } : {}),
				} satisfies LauncherDefaultsResponseBody;
				return body;
			} catch (error) {
				if (sendLauncherLookupFailure(reply, error)) {
					return;
				}
				throw error;
			}
		},
	);

	app.get<{ Params: { launcherId: string } }>(
		"/api/launchers/:launcherId/recent-values",
		async (req, reply) => {
			const launcher = deps.launcherService
				.listUiLaunchers()
				.find((candidate) => candidate.id === req.params.launcherId);
			if (!launcher) {
				return reply.code(404).send({ error: "Launcher not found" });
			}
			const body = {
				values: deps.launcherRecentValues.list(req.params.launcherId),
			} satisfies LauncherRecentValuesResponseBody;
			return body;
		},
	);

	type LauncherPost = {
		Params: { launcherId: string };
		Querystring: { futureExecutionId?: string };
		Body: unknown;
	};

	function postLauncherInput(
		path: string,
		resolve: (
			input: NormalizedScheduledLaunchInput,
			req: FastifyRequest<LauncherPost>,
			reply: FastifyReply,
		) => unknown,
		schema?: FastifySchema,
	) {
		app.post<LauncherPost>(`/api/launchers/:launcherId/${path}`, { schema }, async (req, reply) => {
			const normalized = normalizeLauncherRequest(req.body);
			if (!normalized.ok) return sendLauncherRequestNormalizationError(reply, normalized.error);
			try {
				return await resolve(normalized.request, req, reply);
			} catch (error) {
				if (sendLauncherLookupFailure(reply, error)) return;
				throw error;
			}
		});
	}

	postLauncherInput(
		"validate",
		async (input, req, reply) => {
			const resolved = await deps.launcherService.resolveUiLauncherPreview(
				req.params.launcherId,
				input.launcherInput,
			);
			if (!resolved.ok) return { errors: resolved.errors } satisfies LauncherValidationResponseBody;
			// Submission resolves the executable configuration again.
			const result = await futureExecutionLifecycle.prepareLaunch(req.params.launcherId, input, {
				resolvedLauncher: resolved.launcher,
				futureExecutionId: req.query.futureExecutionId,
			});
			if (result.ok) return { errors: [] } satisfies LauncherValidationResponseBody;
			if (result.outcome.kind === "invalid")
				return { errors: result.outcome.issues } satisfies LauncherValidationResponseBody;
			return sendLauncherMutationResponse(reply, deps, result.outcome);
		},
		{
			querystring: {
				type: "object",
				properties: { futureExecutionId: { type: "string", minLength: 1, pattern: "\\S" } },
			},
		},
	);

	postLauncherInput("model-config-preview", async (input, req, reply) => {
		const result = await buildLauncherModelConfigPreviewForLauncher({
			launcherService: deps.launcherService,
			scopedSettingsService: deps.scopedSettingsService,
			launcherId: req.params.launcherId,
			launcherInput: input.launcherInput,
			modelConfig: input.modelConfig,
			replaceModelConfig: input.modelConfigProvided,
			processModelPolicy: deps.processModelPolicy,
			modelStatusCache: deps.modelStatusCache,
		});
		if (!result) return reply.code(404).send({ error: "Launcher not found" });
		if (!result.ok)
			return reply.code(400).send({ errors: presentLaunchPlanPreparationIssues(result.errors) });
		return { preview: result.preview } satisfies LauncherModelConfigPreviewResponseBody;
	});

	postLauncherInput(
		"readiness",
		({ launcherInput }, { params }) =>
			({
				readiness: deps.launcherService.resolveUiReadiness?.(params.launcherId, launcherInput) ?? {
					status: "ready",
					issues: [],
				},
			}) satisfies LauncherReadinessResponseBody,
	);
	postLauncherInput(
		"options",
		async ({ launcherInput }, { params }) =>
			({
				options: await deps.launcherService.resolveUiOptions(params.launcherId, launcherInput),
			}) satisfies LauncherOptionsResponseBody,
	);

	app.post<{ Params: { launcherId: string }; Body: unknown }>(
		"/api/launchers/:launcherId/launch-runs",
		async (req, reply) => {
			const normalized = normalizeLauncherRequest(req.body);
			if (!normalized.ok) {
				return sendLauncherRequestNormalizationError(reply, normalized.error);
			}
			if (normalized.request.schedule.mode !== "now")
				return invalidSchedule(reply, "Immediate launches require schedule mode 'now'");
			const idempotencyKey = req.headers["idempotency-key"];
			const started = await deps.launchCoordinator.start({
				launcherId: req.params.launcherId,
				idempotencyKey: typeof idempotencyKey === "string" ? idempotencyKey : null,
				request: normalized.request,
				actor: resolveActor(req),
			});
			const body = {
				launchRunId: started.launchRunId,
				instanceId: null,
			} satisfies StartLaunchRunResponseBody;
			return reply.code(202).send(body);
		},
	);

	app.get<{ Params: { launchRunId: string } }>(
		"/api/launch-runs/:launchRunId",
		async (req, reply) => {
			const launchRun = deps.launchCoordinator.get(req.params.launchRunId);
			if (!launchRun) return reply.code(404).send({ error: "Launch run not found" });
			return { launchRun } satisfies LaunchRunResponseBody;
		},
	);

	app.get<{ Params: { instanceId: string } }>(
		"/api/processes/:instanceId/launch-runs",
		async (req) =>
			({
				launchRuns: deps.launchRuns.listByInstance(req.params.instanceId),
			}) satisfies ProcessLaunchRunsResponseBody,
	);

	postLauncherInput("future-launches", async (input, req, reply) => {
		if (input.schedule.mode === "now")
			return invalidSchedule(reply, "Future launches require schedule mode 'once' or 'cron'");
		const prepared = await futureExecutionLifecycle.prepareLaunch(req.params.launcherId, input);
		const result = prepared.ok
			? await futureExecutionLifecycle.commitPreparedLaunch(prepared.prepared, {
					actor: resolveActor(req),
				})
			: prepared.outcome;
		return sendLauncherMutationResponse(reply, deps, result);
	});
}
