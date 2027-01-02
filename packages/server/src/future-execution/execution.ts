import type { FutureExecution } from "@leitwerk-dev/domain";
import {
	type FutureLaunchPayload,
	parseFutureActionPayloadJson,
	parseFutureLaunchPayloadJson,
} from "@leitwerk-dev/protocol";
import type { OccurrenceChange } from "../db/future-execution-repo.js";
import type { RepositoryBundle } from "../db/repositories.js";
import { nextCronOccurrenceUtc } from "../domain-logic/cron.js";
import type { LaunchPipeline } from "../launch-pipeline.js";
import type { ModelStatusCache } from "../model-providers/model-status-cache.js";
import type { ProcessActionRegistry } from "../process-action-registry.js";
import type { ProcessEngine, ProcessEngineLogger } from "../process-engine/types.js";
import type { ProcessGraphRegistry } from "../process-graph.js";
import { repositoryCredentialFailure } from "../process-launch-executor.js";
import { scheduledLaunchOccurrenceKey } from "../process-launch-plan.js";
import type { ServerProcessModelPolicy } from "../process-model-policy/index.js";
import type { ProcessOperationCoordinator } from "../process-operation-coordinator.js";
import type { ProcessTitleGenerator } from "../process-title-generator.js";
import type { LaunchSkillDefaults } from "../skills/launch-skills.js";
import type { Broadcaster } from "../ws/broadcast.js";
import {
	projectFutureExecutionModelState,
	toFutureExecutionBlockReason,
} from "./model-projection.js";
import {
	type FutureUpdatedFrame,
	futureUpdatedFrame,
	publishFutureUpdates,
	runFutureExecutionExclusive,
} from "./support.js";

const ONE_TIME_FAILURE_RETRY_DELAY_MS = 60_000;

/** @internal */
export interface FutureExecutionExecutorDeps
	extends Pick<RepositoryBundle, "futureExecutions" | "processes" | "projects" | "skills"> {
	skillDefaults?: LaunchSkillDefaults;
	turnRecords?: RepositoryBundle["turnRecords"];
	broadcaster: Broadcaster;
	commands: ProcessEngine;
	processOperations: ProcessOperationCoordinator;
	processTitles?: ProcessTitleGenerator;

	processGraphs?: ProcessGraphRegistry;
	processActionRegistry?: ProcessActionRegistry;
	/** Required for every server-owned scheduled execution. @internal */
	processModelPolicy: ServerProcessModelPolicy;
	modelStatusCache: Pick<ModelStatusCache, "snapshot">;
	launchPipeline: LaunchPipeline;
	logger?: ProcessEngineLogger;
}

export type FutureExecutionDisposition =
	| {
			kind: "committed";
			dispositionApplied: boolean;
			reactionError?: Error;
	  }
	| { kind: "credential_block" }
	| { kind: "in_progress" }
	| { kind: "retry_later"; error: Error }
	| { kind: "remove"; error?: Error };

/** @internal */
export type FutureExecutionItemOutcome =
	| {
			/** @internal */
			kind: "no_work";
	  }
	| {
			/** @internal */
			kind: "blocked";
	  }
	| {
			/** @internal */
			kind: "retry_scheduled";
	  }
	| {
			/** @internal */
			kind: "occurrence_advanced";
	  }
	| {
			/** @internal */
			kind: "terminal_invalid_removed";
	  }
	| {
			/** @internal */
			kind: "durable_work_committed";
	  }
	| {
			/** @internal */
			kind: "durable_work_committed_with_reaction_error";
			/** @internal */
			error: string;
	  };

function toError(error: unknown, fallbackMessage: string): Error {
	return error instanceof Error ? error : new Error(fallbackMessage);
}

function isTerminalScheduledActionFailureCode(code: string | undefined): boolean {
	return (
		code === "not_found" ||
		code === "action_not_found" ||
		code === "action_not_visible" ||
		code === "scheduled_action_missing" ||
		code === "action_locked_by_schedule"
	);
}

function computeNextCronRun(execution: FutureExecution, after: Date): string {
	if (!execution.cronExpression) {
		throw new Error(`Cron execution '${execution.id}' is missing its cron expression`);
	}
	return nextCronOccurrenceUtc(execution.cronExpression, after);
}

async function executeScheduledLaunch(
	deps: FutureExecutionExecutorDeps,
	execution: FutureExecution,
): Promise<FutureExecutionDisposition> {
	const opened = deps.launchPipeline.open({
		launcherId: execution.launcherId,
		idempotencyKey: scheduledLaunchOccurrenceKey({
			futureExecutionId: execution.id,
			nextRunAt: execution.nextRunAt,
		}),
		origin: "scheduled",
	});
	if (opened.existing) {
		// The occurrence lock covers admission and commit. A retained launch with
		// an instance has already committed, even if worker startup then failed.
		return opened.existing.instanceId
			? { kind: "committed", dispositionApplied: false }
			: { kind: "in_progress" };
	}
	const result = await deps.launchPipeline.run<FutureLaunchPayload, FutureExecutionDisposition>(
		opened.launchRunId,
		{
			async resolve() {
				const parsed = parseFutureLaunchPayloadJson(execution.payloadJson);
				return parsed.ok
					? { kind: "resolved" as const, value: parsed.value }
					: {
							kind: "failed" as const,
							failure: {
								safeSummary: parsed.error,
								value: { kind: "remove" as const, error: new Error(parsed.error) },
							},
						};
			},
			async prepare(payload) {
				const prepared = deps.processModelPolicy.prepareLaunchPlan(payload.launchPlan, {
					modelConfig: payload.modelConfig,
					invalidModelConfig: "retain",
				});
				if (!prepared.ok) {
					return {
						ok: false as const,
						failure: {
							safeSummary: "The scheduled launch model configuration is unavailable.",
							value: {
								kind: "retry_later" as const,
								error: new Error(
									prepared.errors.map((item) => item.code).join("; ") ||
										`Failed to prepare scheduled launch '${execution.id}'`,
								),
							},
						},
					};
				}
				const patch =
					execution.scheduleKind === "cron"
						? { nextRunAt: computeNextCronRun(execution, new Date(execution.nextRunAt)) }
						: null;
				return {
					ok: true as const,
					value: {
						launchPlan: prepared.launchPlan,
						occurrence: { expected: execution, patch },
						options: {
							...(payload.actor ? { actor: payload.actor } : {}),
							resourceSelections: payload.resourceSelections,
							launchIntent: { launcherInput: payload.launcherInput },
						},
					},
				};
			},
			unexpectedFailure(error) {
				return {
					safeSummary: "The scheduled launch could not be completed. It will be retried.",
					value: {
						kind: "retry_later",
						error: toError(error, `Failed to execute scheduled launch '${execution.id}'`),
					},
				};
			},
		},
	);
	if (result.kind === "failed") return result.failure.value;
	if (result.kind === "skipped") return { kind: "remove" };
	const created = result.outcome;
	if (created.ok)
		return {
			kind: "committed",
			dispositionApplied: true,
			...(created.warning ? { reactionError: new Error(created.warning.message) } : {}),
		};
	if (created.stage === "pre_commit" && created.body.code === repositoryCredentialFailure.code)
		return { kind: "credential_block" };
	const error = new Error(
		typeof created.body.error === "string"
			? created.body.error
			: `Failed to execute scheduled launch '${execution.id}'`,
	);
	return created.stage === "pre_commit"
		? { kind: "retry_later", error }
		: { kind: "committed", dispositionApplied: true, reactionError: error };
}

async function executeScheduledAction(
	deps: FutureExecutionExecutorDeps,
	execution: FutureExecution,
): Promise<FutureExecutionDisposition> {
	if (!execution.instanceId || !execution.actionId) {
		return {
			kind: "remove",
			error: new Error(`Scheduled action '${execution.id}' is missing instanceId or actionId`),
		};
	}
	const parsedPayload = parseFutureActionPayloadJson(execution.payloadJson);
	if (!parsedPayload.ok) {
		return { kind: "remove", error: new Error(parsedPayload.error) };
	}
	const payload = parsedPayload.value;
	try {
		const result = await deps.commands.executeProcessAction(
			execution.instanceId,
			execution.actionId,
			payload.input,
			{
				source: "scheduled",
				scheduledExecutionId: execution.id,
				consumeScheduledExecutionOnSuccess: execution.scheduleKind === "once",
				...(payload.nextTurnModelProfileId !== null
					? { nextTurnModelProfileId: payload.nextTurnModelProfileId }
					: {}),
				...(payload.actor ? { actor: payload.actor } : {}),
			},
		);
		if (!result.ok) {
			const error = new Error(
				result.error ?? `Failed to execute scheduled action '${execution.id}'`,
			);
			if (result.stage === "post_commit") {
				return {
					kind: "committed",
					dispositionApplied: execution.scheduleKind === "once",
					reactionError: error,
				};
			}
			return isTerminalScheduledActionFailureCode(result.code)
				? { kind: "remove", error }
				: { kind: "retry_later", error };
		}
		return {
			kind: "committed",
			dispositionApplied: execution.scheduleKind === "once",
		};
	} catch (error) {
		return {
			kind: "retry_later",
			error: toError(error, `Failed to execute scheduled action '${execution.id}'`),
		};
	}
}

export function createFutureExecutionExecutor(deps: FutureExecutionExecutorDeps) {
	function changeOccurrence(
		expected: FutureExecution,
		patch: OccurrenceChange["patch"],
		frames: FutureUpdatedFrame[],
	) {
		const changed = deps.futureExecutions.applyOccurrence({ expected, patch });
		if (changed) frames.push(futureUpdatedFrame(changed, patch ? "updated" : "deleted"));
		return changed;
	}

	function evaluateStoredSelection(execution: FutureExecution, operationTime: Date) {
		if (!execution.modelSelection) return null;
		const snapshot = deps.modelStatusCache.snapshot();
		const result = deps.processModelPolicy.evaluate({
			kind: "runtime_selection",
			target: { kind: "process_default" },
			availability: snapshot,
			processId: execution.processId,
			selection: execution.modelSelection,
		});
		if (result.ok) return { selection: result.selection, blockedReason: null };
		// Invalid inherited winners are re-resolved by the process operation at the
		// execution seam; they are not sticky explicit failures.
		if (
			execution.modelSelection.provenance.kind === "inherited" &&
			(result.code === "unknown_model_profile" || result.code === "model_profile_not_allowed")
		) {
			return { selection: execution.modelSelection, blockedReason: null };
		}
		return {
			selection: result.selection,
			blockedReason: toFutureExecutionBlockReason(
				result,
				operationTime.toISOString(),
				execution.blockedReason,
			),
		};
	}

	async function advanceCronRows(rows: readonly FutureExecution[], currentIso: string) {
		const frames: FutureUpdatedFrame[] = [];
		for (const execution of rows) {
			if (execution.scheduleKind !== "cron") continue;
			await runFutureExecutionExclusive(deps.processOperations, execution.id, () => {
				const current = deps.futureExecutions.getOccurrence(execution);
				if (current?.scheduleKind !== "cron" || (execution.blockedReason && !current.blockedReason))
					return;
				const nextRunAt = computeNextCronRun(current, new Date(currentIso));
				changeOccurrence(current, { nextRunAt }, frames);
			});
		}
		return frames.length ? publishFutureUpdates(deps.broadcaster, frames) : null;
	}

	return {
		async reconcileMissedCronRowsOnStartup(currentIso: string): Promise<void> {
			const reaction = await advanceCronRows(
				[
					...deps.futureExecutions
						.listRunnableDue(currentIso)
						.filter((execution) => execution.nextRunAt < currentIso),
					...deps.futureExecutions.listBlockedCronDue(currentIso),
				],
				currentIso,
			);
			if (reaction && !reaction.ok) throw new Error(reaction.message);
		},

		async advanceBlockedCronItem(
			execution: FutureExecution,
			currentIso: string,
		): Promise<FutureExecutionItemOutcome> {
			const reaction = await advanceCronRows([execution], currentIso);
			if (!reaction) return { kind: "no_work" };
			return reaction.ok
				? { kind: "occurrence_advanced" }
				: {
						kind: "durable_work_committed_with_reaction_error",
						error: reaction.message,
					};
		},

		async executeDueItem(
			execution: FutureExecution,
			asOf: string,
		): Promise<FutureExecutionItemOutcome> {
			const operationTime = new Date(asOf);
			const frames: FutureUpdatedFrame[] = [];
			let outcome: FutureExecutionItemOutcome = { kind: "no_work" };
			await runFutureExecutionExclusive(deps.processOperations, execution.id, async () => {
				let latest = deps.futureExecutions.getOccurrence(execution);
				if (!latest || latest.blockedReason?.code === repositoryCredentialFailure.code) return;
				if (deps.processGraphs && deps.processActionRegistry && deps.turnRecords) {
					const projected = await projectFutureExecutionModelState(
						{
							processes: deps.processes,
							projects: deps.projects,
							turnRecords: deps.turnRecords,
							processGraphs: deps.processGraphs,
							processActionRegistry: deps.processActionRegistry,
							policy: deps.processModelPolicy,
							availability: deps.modelStatusCache.snapshot(),
							now: () => operationTime,
						},
						latest,
					);
					if (projected) {
						latest = changeOccurrence(latest, projected, frames);
						if (!latest) return;
					}
				}
				if (latest.blockedReason) {
					outcome = { kind: "blocked" };
					return;
				}
				const policyState = evaluateStoredSelection(latest, operationTime);
				if (policyState?.blockedReason) {
					const changed = changeOccurrence(
						latest,
						{
							blockedReason: policyState.blockedReason,
							modelSelection: policyState.selection,
							...(latest.scheduleKind === "cron"
								? { nextRunAt: computeNextCronRun(latest, operationTime) }
								: {}),
						},
						frames,
					);
					if (changed)
						outcome =
							latest.scheduleKind === "cron"
								? { kind: "occurrence_advanced" }
								: { kind: "blocked" };
					return;
				}
				const result =
					latest.kind === "launch"
						? await executeScheduledLaunch(deps, latest)
						: await executeScheduledAction(deps, latest);
				if (result.kind === "in_progress") return;
				if (result.kind === "credential_block") {
					const changed = changeOccurrence(
						latest,
						{
							blockedReason: {
								code: repositoryCredentialFailure.code,
								summary: repositoryCredentialFailure.error,
								selection: latest.modelSelection ?? null,
								detectedAt: asOf,
							},
							...(latest.scheduleKind === "cron"
								? { nextRunAt: computeNextCronRun(latest, operationTime) }
								: {}),
						},
						frames,
					);
					if (changed) outcome = { kind: "blocked" };
					return;
				}
				if (result.kind === "committed") {
					if (result.reactionError) {
						deps.logger?.error?.(
							{
								err: result.reactionError,
								futureExecutionId: latest.id,
								kind: latest.kind,
								scheduleKind: latest.scheduleKind,
								instanceId: latest.instanceId,
								processId: latest.processId,
								dispositionApplied: result.dispositionApplied,
							},
							"Future execution committed durable work but reported a post-commit error",
						);
					}
					outcome = result.reactionError
						? {
								kind: "durable_work_committed_with_reaction_error",
								error: result.reactionError.message,
							}
						: { kind: "durable_work_committed" };
					if (result.dispositionApplied) {
						if (latest.kind === "launch") {
							frames.push(
								futureUpdatedFrame(latest, latest.scheduleKind === "cron" ? "updated" : "deleted"),
							);
						}
						return;
					}
					if (latest.scheduleKind === "cron") {
						const nextRunAt = computeNextCronRun(latest, new Date(latest.nextRunAt));
						changeOccurrence(latest, { nextRunAt }, frames);
						return;
					}
					changeOccurrence(latest, null, frames);
					return;
				}
				deps.logger?.error?.(
					{
						err: result.error,
						futureExecutionId: latest.id,
						kind: latest.kind,
						scheduleKind: latest.scheduleKind,
						instanceId: latest.instanceId,
						processId: latest.processId,
						disposition: result.kind,
					},
					"Failed to execute future execution",
				);
				if (result.kind === "remove") {
					if (changeOccurrence(latest, null, frames))
						outcome = { kind: "terminal_invalid_removed" };
					return;
				}
				if (latest.scheduleKind === "cron") {
					try {
						const nextRunAt = computeNextCronRun(latest, operationTime);
						if (changeOccurrence(latest, { nextRunAt }, frames))
							outcome = { kind: "occurrence_advanced" };
					} catch (advanceError) {
						deps.logger?.error?.(
							{ err: advanceError, futureExecutionId: latest.id },
							"Failed to advance cron future execution after an execution error",
						);
					}
					return;
				}
				const nextRunAt = new Date(
					operationTime.getTime() + ONE_TIME_FAILURE_RETRY_DELAY_MS,
				).toISOString();
				if (changeOccurrence(latest, { nextRunAt }, frames)) outcome = { kind: "retry_scheduled" };
			});
			const reaction = await publishFutureUpdates(deps.broadcaster, frames);
			return reaction.ok
				? outcome
				: {
						kind: "durable_work_committed_with_reaction_error",
						error: reaction.message,
					};
		},
	};
}
