import type { Actor, LaunchRun, ProcessInstance } from "@leitwerk-dev/domain";
import { isUnknownRecord as isMetadataRecord } from "@leitwerk-dev/domain";
import type {
	LaunchPreparationCheck,
	ProcessLauncherService,
	ProcessLaunchPlan,
	ProcessLaunchPlanServiceLike,
	ProgrammaticLaunchRequestLike,
	ProgrammaticLaunchResultLike,
	RegisteredProcessWatcherLike,
	ResolvedProcessLauncher,
} from "@leitwerk-dev/process-sdk";
import type { RepositoryBundle } from "./db/repositories.js";
import type {
	FutureExecutionLifecycle,
	LaunchMutationOutcome,
	NormalizedScheduledLaunchInput,
	PreparedLaunch,
} from "./future-execution/index.js";
import { watcherAdmissionKey, withWatcherHandoffDedupKey } from "./launch-idempotency.js";
import {
	completeCommittedLaunch,
	failLaunchRun,
	finishLaunchRun,
	type LaunchPipeline,
	type LaunchStageFailure,
	presentPipelineResult,
} from "./launch-pipeline.js";
import { StartProcess } from "./process-engine/ops/start-process.js";
import type { ProcessEngine } from "./process-engine/types.js";
import type {
	CommittedLaunchReplay,
	ProcessLaunchExecutionResult,
	ProcessLaunchOptions,
	ProcessLaunchPlanExecutor,
	ProcessLaunchRelationInput,
} from "./process-launch-executor.js";
import {
	bindLaunchPreparationChecks,
	toLaunchPipelineCommit,
} from "./process-launch-pipeline-adapter.js";
import { buildStartupEvidence, projectLaunchRunStartup } from "./startup-evidence.js";

const MAX_PROGRAMMATIC_METADATA_BYTES = 16 * 1024;

function validateProcessMetadata(patch: Record<string, unknown> | undefined): void {
	if (!patch) return;
	if (Object.hasOwn(patch, "launcherId")) {
		throw new Error("Programmatic process metadata cannot overwrite server-owned launcherId");
	}
	let encoded: string | undefined;
	try {
		encoded = JSON.stringify(patch);
	} catch {
		throw new Error("Programmatic process metadata must be JSON-serializable");
	}
	if (encoded === undefined || encoded.length > MAX_PROGRAMMATIC_METADATA_BYTES) {
		throw new Error("Programmatic process metadata exceeds 16 KiB");
	}
	const visit = (value: Record<string, unknown>) => {
		for (const [key, nested] of Object.entries(value)) {
			if (["__proto__", "constructor", "prototype"].includes(key)) {
				throw new Error("Programmatic process metadata contains a forbidden key");
			}
			if (isMetadataRecord(nested)) visit(nested);
		}
	};
	visit(patch);
}

function mergeProcessMetadata(
	base: Record<string, unknown> | null | undefined,
	patch: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
	if (!patch) return base ?? undefined;
	const merge = (left: Record<string, unknown>, right: Record<string, unknown>) => {
		const result = { ...left };
		for (const [key, value] of Object.entries(right)) {
			result[key] =
				isMetadataRecord(result[key]) && isMetadataRecord(value)
					? merge(result[key] as Record<string, unknown>, value)
					: value;
		}
		return result;
	};
	return merge(base ?? {}, patch);
}

/** @internal */
export interface StartLaunchRequest {
	/** @internal */
	launcherId: string;
	/** @internal */
	idempotencyKey?: string | null;
	/** @internal */
	request: NormalizedScheduledLaunchInput;
	/** @internal */
	actor: Actor;
	/** @internal */
	processMetadata?: Record<string, unknown>;
}

/** @internal */
export interface PreparedPlanLaunchRequest {
	/** @internal */
	launchPlan: ProcessLaunchPlan;
	/** @internal */
	idempotencyKey: string;
	/** @internal */
	actor: Actor;
	/** @internal */
	origin: LaunchRun["origin"];
	/** @internal */
	relation?: ProcessLaunchRelationInput;
}

/** @internal */
export interface LaunchCoordinator {
	/** @internal */
	start(request: StartLaunchRequest): Promise<{
		/** @internal */
		launchRunId: string;
	}>;
	/** @internal */
	startPreparedPlan(request: PreparedPlanLaunchRequest): Promise<{
		/** @internal */
		launchRunId: string;
		/** @internal */
		process: ProcessInstance | null;
		/** @internal */
		error: string | null;
	}>;
	/** @internal */
	startProgrammatic(
		request: ProgrammaticLaunchRequestLike,
		opts: {
			/** @internal */
			idempotencyKey: string;
			/** @internal */
			actor: Actor;
		},
	): Promise<ProgrammaticLaunchResultLike>;
	/** @internal */
	startWatcher<TConfig, TEvent>(
		watcher: RegisteredProcessWatcherLike<TConfig, TEvent>,
		event: TEvent,
		request: {
			/** @internal */
			idempotencyKey: string;
			/** @internal */
			actor: Actor;
			/** @internal */
			preparationChecks?: readonly LaunchPreparationCheck[];
		},
	): Promise<{
		/** @internal */
		launchRunId: string;
		/** @internal */
		process: ProcessInstance | null;
		/** @internal */
		error: string | null;
		/** @internal */
		committedNewProcess: boolean;
	}>;
	/** @internal */
	retryStartup(
		instanceId: string,
		actor: Actor,
	): Promise<{
		/** @internal */
		launchRunId: string;
	}>;
	/** @internal */
	get(launchRunId: string): LaunchRun | null;
	/** @internal */
	refresh(instanceId: string): LaunchRun | null;
	/** @internal */
	reconcileIncomplete(): Promise<void>;
}

interface LaunchCoordinatorDeps {
	events?: RepositoryBundle["events"];
	launchRuns: RepositoryBundle["launchRuns"];
	processes: RepositoryBundle["processes"];
	leases: RepositoryBundle["leases"];
	turnRecords: RepositoryBundle["turnRecords"];
	turnStarts: RepositoryBundle["turnStarts"];
	titleJobs: RepositoryBundle["titleJobs"];
	commands: Pick<ProcessEngine, "run">;
	launcherService: ProcessLauncherService;
	futureExecutionLifecycle: FutureExecutionLifecycle;
	launchPipeline: LaunchPipeline;
	launchPlans: ProcessLaunchPlanServiceLike;
	createProcessFromLaunchPlan: ProcessLaunchPlanExecutor;
	titleGenerationAvailable?: boolean;
	logger?: { info(message: string): void; warn(message: string): void };
}

export function createLaunchCoordinator(deps: LaunchCoordinatorDeps): LaunchCoordinator {
	const mutate = deps.launchPipeline.update;

	function activeRuns(instanceId: string): LaunchRun[] {
		return deps.launchRuns
			.listByInstance(instanceId)
			.filter(
				(run) =>
					["preparing", "process_created", "starting"].includes(run.status) ||
					run.steps.some((step) => step.id === "choose_title" && step.status === "in_progress"),
			);
	}

	/** Retries are authoritative; otherwise durable creation identity breaks ties deterministically. */
	function selectAuthoritativeRun(runs: readonly LaunchRun[]): LaunchRun | null {
		const retries = runs.filter((run) => run.origin === "startup_retry");
		return (
			[...(retries.length > 0 ? retries : runs)].sort(
				(left, right) =>
					right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id),
			)[0] ?? null
		);
	}

	function titleState(run: LaunchRun, process: ProcessInstance) {
		if (process.title) return { status: "completed" as const };
		if (!deps.titleGenerationAvailable) return { status: "skipped" as const };
		const job = [...deps.titleJobs.listByProcessInstance(process.id)]
			.reverse()
			.find((candidate) => candidate.launchRunId === run.id || candidate.launchRunId === null);
		if (job?.status === "failed") {
			return {
				status: "failed" as const,
				safeSummary:
					"Process started, but a title could not be generated. You can rename it later.",
			};
		}
		if (job?.status === "completed") return { status: "completed" as const };
		if (job?.status === "pending" || job?.status === "running")
			return { status: "pending" as const };
		return { status: "skipped" as const };
	}

	function project(run: LaunchRun): LaunchRun {
		if (!run.instanceId) return run;
		const process = deps.processes.getById(run.instanceId);
		if (!process) return run;
		return projectLaunchRunStartup(
			run,
			buildStartupEvidence({
				events: deps.events?.listByInstance(process.id),
				process,
				turnStarts: deps.turnStarts.listByInstance(process.id),
				leases: deps.leases.listByInstance(process.id),
				turnRecords: deps.turnRecords.listByInstance(process.id),
			}),
			titleState(run, process),
		);
	}

	function persistProjection(run: LaunchRun): LaunchRun {
		const projected = project(run);
		return JSON.stringify(projected) === JSON.stringify(run)
			? run
			: mutate(run.id, () => projected);
	}

	function failure<T>(safeSummary: string, value: T): LaunchStageFailure<T> {
		return { safeSummary, value };
	}

	function existingLaunchResult(run: LaunchRun) {
		return {
			launchRunId: run.id,
			process: run.instanceId ? deps.processes.getById(run.instanceId) : null,
			error:
				run.status === "failed"
					? "The previous launch attempt failed."
					: run.instanceId
						? null
						: "The launch is still in progress.",
		};
	}

	function presentProgrammaticResult(
		launchRunId: string,
		result: LaunchMutationOutcome,
	): ProgrammaticLaunchResultLike {
		if (result.kind === "launched" || result.kind === "committed_with_reaction_error") {
			return {
				launchRunId,
				process: "process" in result ? result.process : null,
				error: result.kind === "committed_with_reaction_error" ? result.error : null,
			};
		}
		return {
			launchRunId,
			process: null,
			error:
				result.kind === "invalid"
					? (result.issues[0]?.message ?? "Launch input is invalid")
					: "issue" in result
						? result.issue.message
						: "The launch could not be completed",
		};
	}

	async function commitLaunchPlan(
		createProcess: ProcessLaunchPlanExecutor,
		launchPlan: ProcessLaunchPlan,
		launchRunId: string,
		opts: ProcessLaunchOptions,
	) {
		const created = await createProcess(launchPlan, {
			...opts,
			launchRunId,
		});
		return toLaunchPipelineCommit(created, {
			startTurnId: launchPlan.startTurnId,
			preCommitSummary: "The process could not be created. Try again later.",
			postCommitSummary:
				"Process was created, but the worker could not be started cleanly. Review the process error and retry startup.",
			mapPreCommitFailure: (failed) => failed,
		});
	}

	async function execute(runId: string, input: StartLaunchRequest): Promise<LaunchMutationOutcome> {
		const pipelineResult = await deps.launchPipeline.run<
			ResolvedProcessLauncher,
			PreparedLaunch,
			LaunchMutationOutcome,
			unknown
		>(runId, {
			async resolve() {
				const request = input;
				if (request.request.schedule.mode !== "now") {
					return {
						kind: "failed" as const,
						failure: failure("Use the scheduling controls to save a future launch.", {
							kind: "invalid",
							issues: [
								{
									code: "invalid_schedule",
									message: "Immediate launches require schedule mode 'now'",
								},
							],
						} as LaunchMutationOutcome),
					};
				}
				const resolved = await deps.launcherService.resolveUiLauncher(
					request.launcherId,
					request.request.launcherInput,
				);
				return resolved.ok
					? { kind: "resolved" as const, value: resolved.launcher }
					: {
							kind: "failed" as const,
							failure: failure("Review the highlighted launcher fields and try again.", {
								kind: "invalid",
								issues: resolved.errors,
							} as LaunchMutationOutcome),
						};
			},
			preparationChecks(resolved) {
				const checks =
					deps.launcherService.resolvePreparationChecks?.(
						input.launcherId,
						input.request.launcherInput,
						resolved.launchConfig,
					) ?? [];
				return bindLaunchPreparationChecks(checks, resolved.launchConfig);
			},
			preparationCheckFailure() {
				return {
					kind: "invalid",
					issues: [{ code: "preparation_failed", message: "Launch preparation failed" }],
				} as LaunchMutationOutcome;
			},
			async prepare(resolved) {
				const prepared = await deps.futureExecutionLifecycle.prepareLaunch(
					input.launcherId,
					input.request,
					{ resolvedLauncher: resolved },
				);
				return prepared.ok
					? {
							ok: true as const,
							value: input.processMetadata
								? {
										...prepared.prepared,
										launchPlan: {
											...prepared.prepared.launchPlan,
											processInput: {
												...prepared.prepared.launchPlan.processInput,
												metadata: mergeProcessMetadata(
													prepared.prepared.launchPlan.processInput.metadata,
													input.processMetadata,
												),
											},
										},
									}
								: prepared.prepared,
						}
					: {
							ok: false as const,
							failure: failure("Review the launch configuration and try again.", prepared.outcome),
						};
			},
			async commit(prepared, ctx) {
				const result = await deps.futureExecutionLifecycle.commitPreparedLaunch(prepared, {
					actor: input.actor,
					launchRunId: ctx.launchRunId,
				});
				if (result.kind === "launched") {
					return {
						kind: "committed" as const,
						result,
						process: result.process,
						startTurnId: prepared.launchPlan.startTurnId,
						reused: false,
					};
				}
				if (result.kind === "committed_with_reaction_error" && "process" in result) {
					return {
						kind: "committed_with_reaction_error" as const,
						result,
						process: result.process,
						startTurnId: prepared.launchPlan.startTurnId,
						safeSummary:
							"Process was created, but the worker could not be started cleanly. Review the process error and retry startup.",
					};
				}
				return {
					kind: "failed" as const,
					failure: failure(
						"The process could not be created. Check availability and try again.",
						result,
					),
				};
			},
			unexpectedFailure() {
				return failure("The launch could not be completed. Try again.", {
					kind: "failed",
					issue: { code: "launch_failed", message: "The launch could not be completed" },
				} as LaunchMutationOutcome);
			},
		});
		if (pipelineResult.kind === "failed")
			return pipelineResult.failure.value as LaunchMutationOutcome;
		if (pipelineResult.kind === "skipped") {
			return { kind: "failed", issue: { code: "launch_skipped", message: "Launch skipped" } };
		}
		persistProjection(deps.launchRuns.getById(runId) as LaunchRun);
		return pipelineResult.result;
	}

	async function recoverCommittedStart(run: LaunchRun, replay: CommittedLaunchReplay) {
		try {
			let process = run.instanceId ? deps.processes.getById(run.instanceId) : null;
			if (!process) return;
			let reactionError: string | undefined;
			if (replay.startTurnId && process.lifecycleStatus === "discovered") {
				const started = await deps.commands.run(StartProcess, {
					instanceId: process.id,
					startTurnId: replay.startTurnId,
					actor: replay.actor,
					onlyIfUnstarted: true,
				});
				process = deps.processes.getById(process.id) ?? process;
				if (!started.ok) {
					reactionError =
						"Process was created, but startup could not resume after the server restarted. Review the process error.";
				}
			}
			if (
				["completed", "aborted"].includes(process.lifecycleStatus) &&
				deps.turnStarts.listByInstance(process.id).length === 0
			) {
				mutate(run.id, (current) => finishLaunchRun(current, "cancelled"));
				return;
			}
			const committedProcess = process;
			const committed = mutate(run.id, (current) =>
				completeCommittedLaunch(
					current,
					committedProcess,
					replay.startTurnId,
					deps.titleGenerationAvailable,
					reactionError,
				),
			);
			persistProjection(committed);
		} catch {
			mutate(run.id, (current) =>
				failLaunchRun(
					current,
					"start_worker",
					"Process was created, but startup could not resume after the server restarted. Review the process error.",
				),
			);
		} finally {
			deps.launchRuns.deleteReplay(run.id);
		}
	}

	return {
		async start(input) {
			const opened = deps.launchPipeline.open({
				launcherId: input.launcherId,
				idempotencyKey: input.idempotencyKey,
				origin: "ui",
			});
			if (opened.existing) return { launchRunId: opened.launchRunId };
			deps.launchRuns.saveReplay(opened.launchRunId, input);
			setTimeout(() => {
				void execute(opened.launchRunId, input).catch(() => {
					deps.logger?.warn(`Launch run '${opened.launchRunId}' failed unexpectedly`);
				});
			}, 0);
			return { launchRunId: opened.launchRunId };
		},

		async startPreparedPlan(request) {
			const idempotencyKey = request.idempotencyKey.trim();
			if (!idempotencyKey) throw new Error("Launch idempotency key is required");
			const opened = deps.launchPipeline.open({
				launcherId: request.launchPlan.launcherId,
				idempotencyKey,
				origin: request.origin,
			});
			if (opened.existing) {
				const existing = deps.launchRuns.getById(opened.launchRunId);
				if (!existing) throw new Error(`Launch run '${opened.launchRunId}' does not exist`);
				return existingLaunchResult(existing);
			}
			type PreparedPlanResult = ProcessLaunchExecutionResult;
			const result = await deps.launchPipeline.run<
				ProcessLaunchPlan,
				ProcessLaunchPlan,
				PreparedPlanResult,
				unknown
			>(opened.launchRunId, {
				async resolve() {
					return { kind: "resolved", value: request.launchPlan };
				},
				async prepare(launchPlan) {
					return { ok: true, value: launchPlan };
				},
				commit: (launchPlan, ctx) =>
					commitLaunchPlan(deps.createProcessFromLaunchPlan, launchPlan, ctx.launchRunId, {
						actor: request.actor,
						...(request.relation ? { relation: request.relation } : {}),
					}),
			});
			if (result.kind !== "failed" && result.kind !== "skipped") {
				const projected = deps.launchRuns.getById(opened.launchRunId);
				if (projected) persistProjection(projected);
			}
			return presentPipelineResult(opened.launchRunId, result, "Launch skipped.");
		},

		async startProgrammatic(request, opts) {
			validateProcessMetadata(request.processMetadata);
			const idempotencyKey = opts.idempotencyKey.trim();
			if (!idempotencyKey) throw new Error("Programmatic launch idempotency key is required");
			const existing = deps.launchRuns.getByIdempotencyKey(idempotencyKey);
			if (existing) {
				return {
					launchRunId: existing.id,
					process: existing.instanceId ? deps.processes.getById(existing.instanceId) : null,
					error: existing.status === "failed" ? "The previous launch attempt failed." : null,
				};
			}
			const input: StartLaunchRequest = {
				launcherId: request.launcherId,
				idempotencyKey,
				request: {
					title: request.title?.trim() || null,
					titleProvided: request.title !== undefined,
					launcherInput: request.launcherInput,
					launcherInputProvided: true,
					...(request.skillIds ? { skillIds: [...request.skillIds] } : {}),
					modelConfig: request.modelConfig ?? {},
					modelConfigProvided: request.modelConfig !== undefined,
					schedule: { mode: "now" },
					scheduleProvided: true,
				},
				actor: opts.actor,
				...(request.processMetadata ? { processMetadata: request.processMetadata } : {}),
			};
			const opened = deps.launchPipeline.open({
				launcherId: request.launcherId,
				idempotencyKey,
				origin: "programmatic",
			});
			deps.launchRuns.saveReplay(opened.launchRunId, input);
			return presentProgrammaticResult(
				opened.launchRunId,
				await execute(opened.launchRunId, input),
			);
		},

		async startWatcher(watcher, event, request) {
			const admissionKey = watcherAdmissionKey(request.idempotencyKey);
			const existing = deps.launchRuns.getByIdempotencyKey(admissionKey);
			if (existing && (existing.instanceId || !["failed", "cancelled"].includes(existing.status))) {
				const presented = existingLaunchResult(existing);
				return {
					...presented,
					committedNewProcess: false,
					error: existing.status === "failed" ? presented.error : null,
				};
			}
			if (existing) deps.launchRuns.archiveIdempotencyKey(existing.id, admissionKey);
			const opened = deps.launchPipeline.open({
				launcherId: `${watcher.processId}.${watcher.watcherId}`,
				idempotencyKey: admissionKey,
				origin: "watcher",
			});
			type WatcherAttempt = {
				launchConfig: Parameters<LaunchPreparationCheck["run"]>[0]["launchConfig"];
				launchPlan: ProcessLaunchPlan;
				preparationChecks: readonly LaunchPreparationCheck[];
			};
			type WatcherResult = ProcessLaunchExecutionResult;
			const result = await deps.launchPipeline.run<
				WatcherAttempt,
				ProcessLaunchPlan,
				WatcherResult,
				unknown
			>(opened.launchRunId, {
				async resolve() {
					const attempt = await watcher.resolveLaunchAttempt(event);
					return attempt
						? { kind: "resolved" as const, value: attempt }
						: { kind: "skipped" as const };
				},
				preparationChecks(attempt) {
					return bindLaunchPreparationChecks(
						[...attempt.preparationChecks, ...(request.preparationChecks ?? [])],
						attempt.launchConfig,
					);
				},
				async prepare(attempt) {
					const eventProfile = attempt.launchConfig.defaultModelProfileId;
					const prepared = await deps.launchPlans.prepare(
						withWatcherHandoffDedupKey(attempt.launchPlan, admissionKey),
						{
							modelConfig: {
								...watcher.launchModelConfig,
								defaultModelProfileId:
									eventProfile ?? watcher.launchModelConfig.defaultModelProfileId,
							},
							// Keep watcher intent; the affected turn enforces policy before starting.
							invalidModelConfig: "retain",
						},
					);
					return prepared.ok
						? { ok: true as const, value: prepared.launchPlan }
						: {
								ok: false as const,
								failure: failure(
									"The launch model configuration is unavailable. Review the watcher configuration.",
									prepared,
								),
							};
				},
				commit: (launchPlan, ctx) =>
					commitLaunchPlan(deps.createProcessFromLaunchPlan, launchPlan, ctx.launchRunId, {
						actor: request.actor,
					}),
			});
			if (result.kind === "skipped" || result.kind === "failed")
				return {
					...presentPipelineResult(opened.launchRunId, result, null),
					committedNewProcess: false,
				};
			if (result.kind === "committed" && result.reused) {
				const hasTurn = deps.turnRecords.listByInstance(result.process.id).length > 0;
				const lease = deps.leases.getByInstance(result.process.id);
				if (hasTurn) mutate(opened.launchRunId, (run) => finishLaunchRun(run, "cancelled"));
				else if (!lease || ["failed", "cleanup", "exited", "absent"].includes(lease.state)) {
					mutate(opened.launchRunId, (run) =>
						failLaunchRun(
							run,
							"start_worker",
							"The existing process has not started a worker. Retry startup from the process page.",
						),
					);
				}
			}
			const run = deps.launchRuns.getById(opened.launchRunId);
			const projected = run && persistProjection(run);
			const presented = presentPipelineResult(opened.launchRunId, result, null);
			return {
				...presented,
				error:
					presented.error ??
					(!result.reused && projected?.status === "failed"
						? "Process was created, but worker startup failed. Review the process and retry startup."
						: null),
				committedNewProcess: !result.reused,
			};
		},

		async retryStartup(instanceId) {
			if (!deps.processes.getById(instanceId)) throw new Error("Process not found");
			const opened = deps.launchPipeline.open({
				launcherId: null,
				origin: "startup_retry",
				broadcast: false,
			});
			mutate(opened.launchRunId, (run) => ({
				...run,
				instanceId,
				status: "starting",
				steps: run.steps.map((item) =>
					["validate_request", "resolve_models_skills", "create_process", "choose_title"].includes(
						item.id,
					)
						? { ...item, status: "skipped" as const }
						: item,
				),
			}));
			return { launchRunId: opened.launchRunId };
		},

		get(launchRunId) {
			const run = deps.launchRuns.getById(launchRunId);
			return run ? persistProjection(run) : null;
		},

		refresh(instanceId) {
			const run = selectAuthoritativeRun(activeRuns(instanceId));
			return run ? persistProjection(run) : null;
		},

		async reconcileIncomplete() {
			const incomplete = deps.launchRuns.listIncomplete();
			const byInstance = new Map<string, LaunchRun[]>();
			for (const run of incomplete) {
				if (!run.instanceId) continue;
				const runs = byInstance.get(run.instanceId) ?? [];
				runs.push(run);
				byInstance.set(run.instanceId, runs);
			}
			for (const runs of byInstance.values()) {
				const authoritative = selectAuthoritativeRun(runs);
				for (const run of runs) {
					if (run.id !== authoritative?.id) {
						mutate(run.id, (current) => finishLaunchRun(current, "cancelled"));
						deps.launchRuns.deleteReplay(run.id);
					}
				}
			}
			for (const run of incomplete) {
				if (
					run.instanceId &&
					selectAuthoritativeRun(byInstance.get(run.instanceId) ?? [])?.id !== run.id
				)
					continue;
				if (!run.instanceId) {
					const replay = deps.launchRuns.getReplay<StartLaunchRequest | CommittedLaunchReplay>(
						run.id,
					);
					if (["ui", "programmatic"].includes(run.origin) && replay && !("kind" in replay)) {
						await execute(run.id, replay);
						continue;
					}
					mutate(run.id, (current) => ({
						...current,
						status: "failed",
						completedAt: new Date().toISOString(),
						steps: current.steps.map((item) =>
							item.status === "in_progress"
								? {
										...item,
										status: "failed",
										safeSummary: "The server restarted. Try again.",
										completedAt: new Date().toISOString(),
									}
								: item,
						),
					}));
					continue;
				}
				if (!deps.processes.getById(run.instanceId)) {
					mutate(run.id, (current) => finishLaunchRun(current, "cancelled"));
					deps.launchRuns.deleteReplay(run.id);
					continue;
				}
				const replay = deps.launchRuns.getReplay<StartLaunchRequest | CommittedLaunchReplay>(
					run.id,
				);
				if (replay && "kind" in replay && replay.kind === "committed_start") {
					await recoverCommittedStart(run, replay);
					continue;
				}
				persistProjection(run);
			}
		},
	};
}
