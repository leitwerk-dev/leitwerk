import {
	type Actor,
	type FutureExecution,
	type ProcessInstance,
	type ProcessProject,
	SYSTEM_ACTOR,
} from "@leitwerk-dev/domain";
import {
	findUiLauncherById,
	type ProcessLauncherService,
	type ProcessLaunchPlan,
	type ResolvedProcessLauncher,
} from "@leitwerk-dev/process-sdk";
import {
	type FutureLaunchPayload,
	type LauncherValidationError,
	type ParsedLauncherRequestBody,
	parseFutureLaunchPayloadJson,
	type SkillSelection,
	serializeFutureLaunchPayload,
	validateScheduleRequestInput,
} from "@leitwerk-dev/protocol";
import { nextCronOccurrenceUtc } from "../domain-logic/cron.js";
import { bindLaunchPreparationChecks, type LaunchPipeline } from "../launch-pipeline.js";
import type { LauncherRecentValuesService } from "../launcher-recent-values-service.js";
import type { ModelStatusCache } from "../model-providers/model-status-cache.js";
import { createNotifications } from "../post-commit.js";
import {
	type PreparedResolvedLaunch,
	type ProcessLaunchExecutionResult,
	type ProcessLaunchExecutorDeps,
	prepareResolvedLaunch,
	recordLauncherRecentsBestEffort,
} from "../process-launch-executor.js";
import { normalizeProcessTitleInput } from "../process-launch-plan.js";
import type { ServerProcessModelPolicy } from "../process-model-policy/index.js";
import type { LauncherModelProjection } from "../process-model-selection.js";
import type { ProcessOperationCoordinator } from "../process-operation-coordinator.js";
import { projectLaunchPlanModelState } from "./model-projection.js";
import {
	futureUpdatedFrame,
	publishFutureUpdates,
	resolveStoredScheduleRequest,
	runFutureExecutionExclusive,
} from "./support.js";

/** @internal */
export interface FutureExecutionIssue extends LauncherValidationError {}

/** @internal */
export type LaunchFailure =
	| {
			/** @internal */
			kind: "invalid";
			/** @internal */
			issues: readonly FutureExecutionIssue[];
	  }
	| {
			/** @internal */
			kind: "not_found";
			/** @internal */
			target: "future_execution" | "launch" | "action" | "process";
	  }
	| {
			/** @internal */
			kind: "conflict";
			/** @internal */
			issue: FutureExecutionIssue;
	  }
	| {
			/** @internal */
			kind: "unavailable";
			/** @internal */
			reason: string;
	  }
	| {
			/** @internal */
			kind: "failed";
			/** @internal */
			issue: FutureExecutionIssue;
	  };

/** @internal */
export type LaunchMutationOutcome =
	| {
			/** @internal */
			kind: "scheduled";
			/** @internal */
			execution: FutureExecution;
			/** @internal */
			operation: "created" | "updated";
	  }
	| {
			/** @internal */
			kind: "launched";
			/** @internal */
			process: ProcessInstance;
			/** @internal */
			projects: ProcessProject[];
			/** @internal */
			operation: "created" | "updated";
	  }
	| {
			/** @internal */
			kind: "committed_with_reaction_error";
			/** @internal */
			process: ProcessInstance;
			/** @internal */
			projects: ProcessProject[];
			/** @internal */
			error: string;
			/** @internal */
			code?: string;
	  }
	| {
			/** @internal */
			kind: "committed_with_reaction_error";
			/** @internal */
			execution: FutureExecution;
			/** @internal */
			operation: "created" | "updated";
			/** @internal */
			error: string;
			/** @internal */
			code: string;
	  }
	| LaunchFailure;

/** @internal */
export interface NormalizedScheduledLaunchInput extends ParsedLauncherRequestBody {}

/** @internal */
export type ValidatedLaunchSchedule = Extract<
	ReturnType<typeof validateScheduleRequestInput>,
	{ ok: true }
>["value"];

/** @internal */
export interface PreparedLaunch extends PreparedResolvedLaunch {
	schedule: ValidatedLaunchSchedule;
}

/** @internal */
export type PreparedLaunchResult =
	| {
			/** @internal */
			ok: true;
			/** @internal */
			prepared: PreparedLaunch;
			/** @internal */
			projection: LauncherModelProjection;
	  }
	| {
			/** @internal */
			ok: false;
			/** @internal */
			outcome: LaunchMutationOutcome;
			/** @internal */
			projection?: LauncherModelProjection;
	  };

/** @internal */
export interface FutureLaunchLifecycleDeps
	extends Pick<
		ProcessLaunchExecutorDeps,
		"futureExecutions" | "skills" | "skillDefaults" | "broadcaster" | "logger" | "processTitles"
	> {
	launcherService?: ProcessLauncherService;
	processOperations: ProcessOperationCoordinator;
	launcherRecentValues?: LauncherRecentValuesService;
	launchPipeline: LaunchPipeline;
	processModelPolicy: ServerProcessModelPolicy;
	modelStatusCache: Pick<ModelStatusCache, "snapshot">;
}

function invalidOutcome(
	code: string,
	message: string,
): Extract<LaunchFailure, { kind: "invalid" }> {
	return { kind: "invalid", issues: [{ code, message }] };
}

function launcherResolutionFailure(
	result: Extract<Awaited<ReturnType<ProcessLauncherService["resolveUiLauncher"]>>, { ok: false }>,
): Extract<LaunchFailure, { kind: "invalid" }> {
	return {
		kind: "invalid",
		issues: result.errors.map((issue) => ({
			code: issue.code,
			message: issue.message,
			...(issue.fieldId !== undefined ? { fieldId: issue.fieldId } : {}),
		})),
	};
}

function launchFailureOutcome(
	result: Exclude<ProcessLaunchExecutionResult, { ok: true }>,
): LaunchMutationOutcome {
	const issue = {
		code: typeof result.body.code === "string" ? result.body.code : "process_launch_failed",
		message: typeof result.body.error === "string" ? result.body.error : "Failed to launch process",
	};
	if (result.stage === "pre_commit" && result.status === 400)
		return invalidOutcome(issue.code, issue.message);
	return result.stage === "post_commit"
		? {
				kind: "committed_with_reaction_error",
				process: result.process,
				projects: result.projects,
				error: issue.message,
				code: issue.code,
			}
		: { kind: "failed", issue };
}

function preservedScheduleSkills(
	payload: FutureLaunchPayload,
	selectedSkillIds: readonly string[] | undefined,
): readonly SkillSelection[] | undefined {
	if (selectedSkillIds === undefined) return payload.resourceSelections;
	const previous = new Set(payload.selectedSkillIds);
	const selected = new Set(selectedSkillIds);
	return previous.size === selected.size && [...selected].every((id) => previous.has(id))
		? payload.resourceSelections
		: undefined;
}

function normalizeScheduledLaunchUpdate(
	execution: FutureExecution,
	request: NormalizedScheduledLaunchInput,
	expectedLauncherId?: string,
) {
	const parsed = parseFutureLaunchPayloadJson(execution.payloadJson);
	if (!parsed.ok)
		return {
			ok: false as const,
			outcome: invalidOutcome("invalid_payload", "Scheduled launch payload is invalid"),
		};
	const payload = parsed.value;
	const launcherId = execution.launcherId ?? payload.launchPlan.launcherId;
	if (expectedLauncherId !== undefined && launcherId !== expectedLauncherId)
		return {
			ok: false as const,
			outcome: invalidOutcome("invalid_schedule", "Schedule belongs to another launcher"),
		};
	const schedule = request.scheduleProvided
		? ({ ok: true, value: request.schedule } as const)
		: resolveStoredScheduleRequest(execution);
	if (!schedule.ok)
		return { ok: false as const, outcome: { kind: "invalid" as const, issues: [schedule.issue] } };
	return {
		ok: true as const,
		value: {
			launcherId,
			request: {
				title: request.titleProvided ? request.title : payload.launchPlan.processInput.title,
				titleProvided: true,
				launcherInput: request.launcherInputProvided
					? request.launcherInput
					: payload.launcherInput,
				launcherInputProvided: true,
				skillIds: request.skillIds ?? payload.selectedSkillIds,
				modelConfig: request.modelConfigProvided ? request.modelConfig : payload.modelConfig,
				modelConfigProvided: request.modelConfigProvided,
				schedule: schedule.value,
				scheduleProvided: true,
				actor: payload.actor,
			},
			baseLaunchPlan: payload.launchPlan,
			resourceSelections: preservedScheduleSkills(payload, request.skillIds),
		},
	};
}

export function createFutureLaunchLifecycle(
	deps: FutureLaunchLifecycleDeps,
	options: { now?: () => Date } = {},
) {
	const now = options.now ?? (() => new Date());

	async function persistPreparedLaunch(
		input: PreparedLaunch & { existing?: FutureExecution; actor: Actor; operationTime?: Date },
	): Promise<LaunchMutationOutcome> {
		if (input.launchPlan.preview) throw new Error("Launcher previews cannot be committed");
		if (input.schedule.mode === "now") throw new Error("Immediate launches cannot be persisted");
		const modelState = projectLaunchPlanModelState(input.launchPlan, {
			policy: deps.processModelPolicy,
			availability: input.availability,
			detectedAt: (input.operationTime ?? now()).toISOString(),
		});
		const values = {
			scheduleKind: input.schedule.mode,
			processId: input.processId,
			launcherId: input.launcherId,
			payloadJson: serializeFutureLaunchPayload({
				launcherInput: input.launcherInput,
				modelConfig: input.modelConfig,
				actor: input.actor,
				selectedSkillIds: input.selectedSkillIds,
				resourceSelections: input.resourceSelections,
				launchPlan: input.launchPlan,
			}),
			cronExpression: input.schedule.cronExpression,
			nextRunAt: input.schedule.nextRunAt,
			...modelState,
		};
		const execution = input.existing
			? deps.futureExecutions.update(input.existing.id, values)
			: deps.futureExecutions.create({ kind: "launch", ...values });
		if (!execution) return { kind: "not_found", target: "launch" };
		const operation = input.existing ? "updated" : "created";
		const notifications = createNotifications(deps.broadcaster);
		await notifications.broadcast(futureUpdatedFrame(execution, operation));
		await notifications.attempt("queue_future_execution_title_failed", () =>
			deps.processTitles?.queueFutureExecutionTitleGeneration({
				futureExecutionId: execution.id,
				launchPlan: input.launchPlan,
				expectedPayloadJson: execution.payloadJson,
			}),
		);
		const reaction = notifications.result;
		recordLauncherRecentsBestEffort(deps, input.launcherId, input.launcherInput);
		return reaction.ok
			? { kind: "scheduled", execution, operation }
			: {
					kind: "committed_with_reaction_error",
					execution,
					operation,
					error: reaction.message,
					code: reaction.code,
				};
	}

	async function prepareLaunchInternal(input: {
		launcherId: string;
		request: NormalizedScheduledLaunchInput;
		baseLaunchPlan?: ProcessLaunchPlan;
		resourceSelections?: readonly SkillSelection[];
		operationTime?: Date;
		resolvedLauncher?: ResolvedProcessLauncher;
		preview?: boolean;
	}): Promise<PreparedLaunchResult> {
		if (!deps.launcherService)
			return {
				ok: false,
				outcome: { kind: "unavailable", reason: "Launcher service is not available" },
			};
		const resolved = input.resolvedLauncher
			? { ok: true as const, launcher: input.resolvedLauncher }
			: input.preview
				? await deps.launcherService.resolveUiLauncherPreview(
						input.launcherId,
						input.request.launcherInput,
					)
				: await deps.launcherService.resolveUiLauncher(
						input.launcherId,
						input.request.launcherInput,
					);
		if (!resolved.ok) {
			const outcome = launcherResolutionFailure(resolved);
			// Incomplete fields can prevent a plan without invalidating the model choices.
			const launcher = input.preview && findUiLauncherById(deps.launcherService, input.launcherId);
			if (!launcher) return { ok: false, outcome };
			const preview = deps.processModelPolicy.project({
				kind: "launcher_preview",
				processId: launcher.processId,
				modelConfig: input.request.modelConfig,
				availability: deps.modelStatusCache.snapshot(),
			});
			return { ok: false, outcome, projection: { preview } };
		}
		const operationTime = input.operationTime ?? now();
		const schedule = validateScheduleRequestInput(input.request.schedule, ["now", "once", "cron"], {
			resolveCronNextRunAt: (expression) => nextCronOccurrenceUtc(expression, operationTime),
		});
		if (!schedule.ok && !input.preview)
			return { ok: false, outcome: invalidOutcome("invalid_schedule", schedule.error) };
		const result = prepareResolvedLaunch(deps, {
			resolvedLauncher: resolved.launcher,
			request: input.request,
			baseLaunchPlan: input.baseLaunchPlan,
			resourceSelections: input.resourceSelections,
		});
		const { projection } = result;
		if (!schedule.ok)
			return { ok: false, outcome: invalidOutcome("invalid_schedule", schedule.error), projection };
		if (!result.ok)
			return { ok: false, outcome: { kind: "invalid", issues: result.issues }, projection };
		return {
			ok: true,
			projection: result.projection,
			prepared: {
				...result.prepared,
				schedule: schedule.value,
			},
		};
	}

	async function launchScheduledNow(
		existing: FutureExecution,
		request: NormalizedScheduledLaunchInput,
		operationTime: Date,
		actor?: Actor,
	): Promise<LaunchMutationOutcome> {
		const opened = deps.launchPipeline.open({ launcherId: existing.launcherId, origin: "ui" });
		type ResolvedRevision = Extract<
			ReturnType<typeof normalizeScheduledLaunchUpdate>,
			{ ok: true }
		>["value"] & { launcher: ResolvedProcessLauncher; actor: Actor };
		const result = await deps.launchPipeline.run<ResolvedRevision, LaunchMutationOutcome>(
			opened.launchRunId,
			{
				async resolve() {
					const failure = (value: LaunchMutationOutcome) => ({
						kind: "failed" as const,
						failure: { safeSummary: "Review the launch configuration and try again.", value },
					});
					if (!deps.launcherService)
						return failure({ kind: "unavailable", reason: "Launcher service is not available" });
					const update = normalizeScheduledLaunchUpdate(existing, request);
					if (!update.ok) return failure(update.outcome);
					const resolved = await deps.launcherService.resolveUiLauncher(
						update.value.launcherId,
						update.value.request.launcherInput,
					);
					if (!resolved.ok) return failure(launcherResolutionFailure(resolved));
					return {
						kind: "resolved",
						value: {
							...update.value,
							launcher: resolved.launcher,
							actor: actor ?? update.value.request.actor ?? SYSTEM_ACTOR,
						},
					};
				},
				preparationChecks(resolved) {
					const checks =
						deps.launcherService?.resolvePreparationChecks?.(
							resolved.launcher.launcherId,
							resolved.request.launcherInput,
							resolved.launcher.launchConfig,
						) ?? [];
					return bindLaunchPreparationChecks(checks, resolved.launcher.launchConfig);
				},
				preparationCheckFailure() {
					return invalidOutcome("preparation_failed", "Launch preparation failed");
				},
				async prepare(resolved) {
					const prepared = await prepareLaunchInternal({
						...resolved,
						launcherId: resolved.launcher.launcherId,
						operationTime,
						resolvedLauncher: resolved.launcher,
					});
					if (!prepared.ok)
						return {
							ok: false,
							failure: {
								safeSummary: "Review the launch configuration and try again.",
								value: prepared.outcome,
							},
						};
					const { launchPlan, launcherInput, resourceSelections } = prepared.prepared;
					return {
						ok: true,
						value: {
							launchPlan,
							options: {
								actor: resolved.actor,
								launchIntent: { launcherInput },
								resourceSelections,
							},
							occurrence: { expected: existing, patch: null },
						},
					};
				},
				unexpectedFailure() {
					return {
						safeSummary: "The launch could not be completed. Try again.",
						value: {
							kind: "failed",
							issue: {
								code: "process_launch_failed",
								message: "The launch could not be completed",
							},
						},
					};
				},
			},
		);
		if (result.kind === "failed") return result.failure.value;
		if (result.kind === "skipped") return { kind: "not_found", target: "launch" };
		const created = result.outcome;
		if (!created.ok && created.stage === "pre_commit") return launchFailureOutcome(created);
		const notifications = createNotifications(deps.broadcaster, (code, err) =>
			deps.logger?.error(
				{ err, code, futureExecutionId: existing.id, instanceId: created.process.id },
				"Could not publish schedule removal after launch",
			),
		);
		await notifications.broadcast(futureUpdatedFrame(existing, "deleted"));
		if (!created.ok) return launchFailureOutcome(created);
		if (result.prepared.options?.launchIntent)
			recordLauncherRecentsBestEffort(
				deps,
				result.prepared.launchPlan.launcherId,
				result.prepared.options.launchIntent.launcherInput,
			);
		const reaction = notifications.result;
		if (!reaction.ok || created.warning) {
			return {
				kind: "committed_with_reaction_error",
				process: created.process,
				projects: created.projects,
				error:
					created.warning?.message ??
					"Process was created, but the schedule update could not be published.",
				code: reaction.ok ? created.warning?.code : reaction.code,
			};
		}
		return {
			kind: "launched",
			process: created.process,
			projects: created.projects,
			operation: "updated",
		};
	}

	return {
		/** @internal */
		async prepareLaunch(
			launcherId: string,
			request: NormalizedScheduledLaunchInput,
			opts?: {
				/** Resolve a non-committable draft after overlaying any saved values. @internal */
				preview?: boolean;
				/** Existing schedule being previewed; pins survive unchanged skill selections. @internal */
				futureExecutionId?: string;
			},
		): Promise<PreparedLaunchResult> {
			if (opts?.futureExecutionId !== undefined) {
				const existing = deps.futureExecutions.getById(opts.futureExecutionId);
				if (!existing || existing.kind !== "launch") {
					return { ok: false, outcome: { kind: "not_found", target: "launch" } };
				}
				const update = normalizeScheduledLaunchUpdate(existing, request, launcherId);
				if (!update.ok) return update;
				return prepareLaunchInternal({ ...update.value, preview: opts.preview });
			}
			return prepareLaunchInternal({ launcherId, request, preview: opts?.preview });
		},
		/** @internal */
		async commitPreparedLaunch(
			prepared: PreparedLaunch,
			opts?: {
				/** @internal */
				actor?: Actor;
			},
		): Promise<LaunchMutationOutcome> {
			return persistPreparedLaunch({ ...prepared, actor: opts?.actor ?? SYSTEM_ACTOR });
		},
		/** @internal */
		async applyGeneratedFutureLaunchTitleIfUnchanged(input: {
			/** @internal */
			futureExecutionId: string;
			/** @internal */
			expectedPayloadJson: string;
			/** @internal */
			title: string;
		}): Promise<
			| {
					/** @internal */
					kind: "applied";
					/** @internal */
					execution: FutureExecution;
			  }
			| {
					/** @internal */
					kind: "applied_with_reaction_error";
					/** @internal */
					execution: FutureExecution;
					/** @internal */
					error: string;
					/** @internal */
					code: string;
			  }
			| {
					/** @internal */
					kind: "superseded";
			  }
			| {
					/** @internal */
					kind: "failed";
					/** @internal */
					error: string;
			  }
		> {
			return runFutureExecutionExclusive(
				deps.processOperations,
				input.futureExecutionId,
				async () => {
					const current = deps.futureExecutions.getById(input.futureExecutionId);
					if (
						!current ||
						current.kind !== "launch" ||
						current.payloadJson !== input.expectedPayloadJson
					) {
						return { kind: "superseded" };
					}
					const parsed = parseFutureLaunchPayloadJson(current.payloadJson);
					if (!parsed.ok) return { kind: "failed", error: parsed.error };
					if (normalizeProcessTitleInput(parsed.value.launchPlan.processInput.title)) {
						return { kind: "superseded" };
					}
					const updated = deps.futureExecutions.updatePayloadJsonIfUnchanged(
						current.id,
						current.payloadJson,
						serializeFutureLaunchPayload({
							...parsed.value,
							launchPlan: {
								...parsed.value.launchPlan,
								processInput: {
									...parsed.value.launchPlan.processInput,
									title: input.title,
								},
							},
						}),
					);
					if (!updated) return { kind: "superseded" };
					const reaction = await publishFutureUpdates(deps.broadcaster, [
						futureUpdatedFrame(updated, "updated"),
					]);
					return reaction.ok
						? { kind: "applied", execution: updated }
						: {
								kind: "applied_with_reaction_error",
								execution: updated,
								error: reaction.message,
								code: reaction.code,
							};
				},
			);
		},
		/** @internal */
		async reviseScheduledLaunch(
			futureExecutionId: string,
			request: NormalizedScheduledLaunchInput,
			opts?: {
				/** @internal */
				actor?: Actor;
			},
		): Promise<LaunchMutationOutcome> {
			const operationTime = now();
			return runFutureExecutionExclusive(deps.processOperations, futureExecutionId, async () => {
				const existing = deps.futureExecutions.getById(futureExecutionId);
				if (!existing || existing.kind !== "launch") return { kind: "not_found", target: "launch" };
				if (request.scheduleProvided && request.schedule.mode === "now")
					return launchScheduledNow(existing, request, operationTime, opts?.actor);
				const update = normalizeScheduledLaunchUpdate(existing, request);
				if (!update.ok) return update.outcome;
				const prepared = await prepareLaunchInternal({ ...update.value, operationTime });
				if (!prepared.ok) return prepared.outcome;
				return persistPreparedLaunch({
					...prepared.prepared,
					existing,
					actor: opts?.actor ?? update.value.request.actor ?? SYSTEM_ACTOR,
					operationTime,
				});
			});
		},
	};
}
