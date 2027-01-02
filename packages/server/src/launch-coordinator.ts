import type { Actor, LaunchRun, ProcessInstance } from "@leitwerk-dev/domain";
import { isUnknownRecord as isMetadataRecord, SYSTEM_ACTOR } from "@leitwerk-dev/domain";
import type {
	CoreServerSetupDeps,
	ProcessLauncherService,
	ProcessLaunchPlan,
	ProgrammaticLaunchResultLike,
	ResolvedProcessLauncher,
	WatcherLaunchResultLike,
} from "@leitwerk-dev/process-sdk";
import type { ParsedLauncherRequestBody } from "@leitwerk-dev/protocol";
import type { RepositoryBundle } from "./db/repositories.js";
import {
	bindLaunchPreparationChecks,
	cancelLaunchStartup,
	completeCommittedLaunch,
	failLaunchRun,
	finishLaunchRun,
	type LaunchPipeline,
	type LaunchStageFailure,
	presentPipelineResult,
} from "./launch-pipeline.js";
import type { LauncherRecentValuesService } from "./launcher-recent-values-service.js";
import { StartProcess } from "./process-engine/ops/lifecycle-ops.js";
import type { ProcessEngine } from "./process-engine/types.js";
import {
	type CommittedLaunchReplay,
	launchCancelledBeforeStart,
	type PrepareResolvedLaunchDeps,
	type ProcessLaunchRelationInput,
	prepareResolvedLaunch,
	recordLauncherRecentsBestEffort,
} from "./process-launch-executor.js";
import { watcherAdmissionKey, withWatcherHandoffDedupKey } from "./process-launch-plan.js";
import type { ProcessTitleStatus } from "./process-title-generator.js";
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
	launcherId: string;
	idempotencyKey?: string | null;
	request: ParsedLauncherRequestBody;
	actor: Actor;
	processMetadata?: Record<string, unknown>;
}

/** @internal */
export interface PreparedPlanLaunchRequest {
	launchPlan: ProcessLaunchPlan;
	idempotencyKey: string;
	actor: Actor;
	origin: LaunchRun["origin"];
	relation?: ProcessLaunchRelationInput;
}

type LaunchRunService = CoreServerSetupDeps["launchRuns"];

/** @internal */
export interface LaunchCoordinator extends LaunchRunService {
	start(request: StartLaunchRequest): Promise<{
		/** @internal */
		launchRunId: string;
	}>;
	startPreparedPlan(request: PreparedPlanLaunchRequest): Promise<ProgrammaticLaunchResultLike>;
	get(launchRunId: string): LaunchRun | null;
	refresh(instanceId: string): LaunchRun | null;
	reconcileIncomplete(): Promise<void>;
}

interface LaunchCoordinatorDeps extends PrepareResolvedLaunchDeps {
	events: RepositoryBundle["events"];
	launchRuns: RepositoryBundle["launchRuns"];
	processes: RepositoryBundle["processes"];
	leases: RepositoryBundle["leases"];
	turnRecords: RepositoryBundle["turnRecords"];
	turnStarts: RepositoryBundle["turnStarts"];
	getProcessTitleStatus?: (processId: string, launchRunId?: string) => ProcessTitleStatus | null;
	commands: Pick<ProcessEngine, "run">;
	launcherService: ProcessLauncherService;
	launcherRecentValues?: LauncherRecentValuesService;
	launchPipeline: LaunchPipeline;

	titleGenerationAvailable?: boolean;
	logger?: {
		info(message: string): void;
		warn(message: string): void;
		error?(payload: Record<string, unknown>, message: string): void;
	};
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
		if (run.origin === "startup_retry") return { status: "skipped" as const };
		if (process.title) return { status: "completed" as const };
		const status = deps.getProcessTitleStatus?.(process.id, run.id);
		if (!status) {
			const step = run.steps.find((item) => item.id === "choose_title");
			if (step?.status === "failed")
				return { status: step.status, safeSummary: step.safeSummary ?? "Title generation failed" };
			return {
				status: step?.status === "completed" ? ("completed" as const) : ("skipped" as const),
			};
		}
		if (status === "failed") {
			return {
				status: "failed" as const,
				safeSummary:
					"Process started, but a title could not be generated. You can rename it later.",
			};
		}
		return { status };
	}

	function project(run: LaunchRun): LaunchRun {
		if (!run.instanceId) return run;
		const process = deps.processes.getById(run.instanceId);
		if (!process) return run;
		const events = deps.events.listByInstanceEventTypes(
			process.id,
			["startup_retry_scheduled", "worker_capacity_queued"],
			-1,
		);
		// The initial launch and legacy unlinked retries follow the first accepted turn.
		// A later operator retry has its own reservation, even after the process moves on.
		const retryId =
			run.origin === "startup_retry"
				? events.find(
						(event) =>
							event.eventType === "startup_retry_scheduled" && event.data.launchRunId === run.id,
					)?.data.startRecordId
				: undefined;
		const retry = typeof retryId === "string" ? deps.turnStarts.getById(retryId) : null;
		if (retryId && (retry?.instanceId !== process.id || retry.startKind !== "startup_retry"))
			return run;
		const turnStarts = retry ? [retry] : deps.turnStarts.listStartup(process.id);
		const evidence = buildStartupEvidence({
			events,
			process,
			turnStarts,
			leases: deps.leases.listByInstance(process.id),
			turnRecords: turnStarts.flatMap(({ state }) => {
				if (state.kind !== "accepted") return [];
				const turn = deps.turnRecords.getById(state.turnRecordId);
				return turn?.instanceId === process.id ? [turn] : [];
			}),
		});
		// An abort explicitly supersedes a pending reservation. Missing lease timing
		// on an accepted start must never turn a completed launch into a cancellation.
		const attempt = evidence.currentAttempt;
		if (
			attempt?.status === "superseded" &&
			turnStarts.some(
				(start) => start.id === attempt.startRecordId && start.state.kind === "superseded",
			)
		) {
			return cancelLaunchStartup(run);
		}
		return projectLaunchRunStartup(run, evidence, titleState(run, process));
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

	function existingLaunchResult(run: LaunchRun, pendingError: string | null = null) {
		return {
			launchRunId: run.id,
			process: run.instanceId ? deps.processes.getById(run.instanceId) : null,
			error:
				run.status === "failed"
					? "The previous launch attempt failed."
					: run.instanceId
						? null
						: pendingError,
		};
	}

	function unexpectedFailure(error: unknown) {
		return failure("The launch could not be completed. Try again.", error);
	}

	async function execute(
		runId: string,
		input: StartLaunchRequest,
	): Promise<ProgrammaticLaunchResultLike> {
		const pipelineResult = await deps.launchPipeline.run<ResolvedProcessLauncher, string>(runId, {
			async resolve() {
				if (input.request.schedule.mode !== "now") {
					return {
						kind: "failed" as const,
						failure: failure(
							"Use the scheduling controls to save a future launch.",
							"Immediate launches require schedule mode 'now'",
						),
					};
				}
				const resolved = await deps.launcherService.resolveUiLauncher(
					input.launcherId,
					input.request.launcherInput,
				);
				return resolved.ok
					? { kind: "resolved" as const, value: resolved.launcher }
					: {
							kind: "failed" as const,
							failure: failure(
								"Review the highlighted launcher fields and try again.",
								resolved.errors[0]?.message ?? "Launch input is invalid",
							),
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
				return "Launch preparation failed";
			},
			async prepare(resolved) {
				const prepared = prepareResolvedLaunch(deps, {
					resolvedLauncher: resolved,
					request: input.request,
				});
				if (!prepared.ok) {
					return {
						ok: false as const,
						failure: failure(
							"Review the launch configuration and try again.",
							prepared.issues[0]?.message ?? "Launch input is invalid",
						),
					};
				}
				const { launchPlan, resourceSelections, launcherInput } = prepared.prepared;
				if (input.processMetadata) {
					launchPlan.processInput = {
						...launchPlan.processInput,
						metadata: mergeProcessMetadata(launchPlan.processInput.metadata, input.processMetadata),
					};
				}
				return {
					ok: true,
					value: {
						launchPlan,
						options: { actor: input.actor, resourceSelections, launchIntent: { launcherInput } },
					},
				};
			},
			unexpectedFailure() {
				return failure(
					"The launch could not be completed. Try again.",
					"The launch could not be completed",
				);
			},
		});
		if (pipelineResult.kind === "failed") {
			return { launchRunId: runId, process: null, error: pipelineResult.failure.value };
		}
		if (pipelineResult.kind === "skipped") {
			return { launchRunId: runId, process: null, error: "Launch skipped" };
		}
		const created = pipelineResult.outcome;
		if (created.ok)
			recordLauncherRecentsBestEffort(deps, input.launcherId, input.request.launcherInput);
		if (created.ok || created.stage === "post_commit")
			persistProjection(deps.launchRuns.getById(runId) as LaunchRun);
		if (!created.ok && created.stage === "post_commit")
			return presentPipelineResult(runId, pipelineResult, null);
		return {
			launchRunId: runId,
			process: created.ok ? created.process : null,
			error: created.ok
				? null
				: typeof created.body.error === "string"
					? created.body.error
					: "Failed to launch process",
		};
	}

	async function recoverCommittedStart(run: LaunchRun, replay: CommittedLaunchReplay) {
		try {
			let process = run.instanceId ? deps.processes.getById(run.instanceId) : null;
			if (!process) return;
			const reaction: { startupFailure?: string; warningCode?: string } = {};
			if (replay.startTurnId && process.lifecycleStatus === "discovered") {
				const started = await deps.commands.run(StartProcess, {
					instanceId: process.id,
					startTurnId: replay.startTurnId,
					actor: replay.actor,
					onlyIfUnstarted: true,
				});
				process = deps.processes.getById(process.id) ?? process;
				if (started.ok) reaction.warningCode = started.warningCode;
				else {
					reaction.startupFailure =
						"Process was created, but startup could not resume after the server restarted. Review the process error.";
				}
			}
			if (launchCancelledBeforeStart(deps, process)) {
				mutate(run.id, cancelLaunchStartup);
				return;
			}
			const committedProcess = process;
			const committed = mutate(run.id, (current) =>
				completeCommittedLaunch(
					current,
					committedProcess,
					replay.startTurnId,
					deps.titleGenerationAvailable,
					reaction,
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
			if (opened.existing)
				return existingLaunchResult(opened.existing, "The launch is still in progress.");
			const result = await deps.launchPipeline.run<ProcessLaunchPlan, unknown>(opened.launchRunId, {
				async resolve() {
					return { kind: "resolved", value: request.launchPlan };
				},
				async prepare(launchPlan) {
					return {
						ok: true,
						value: {
							launchPlan,
							options: {
								actor: request.actor,
								...(request.relation ? { relation: request.relation } : {}),
							},
						},
					};
				},
				unexpectedFailure,
			});
			if (
				result.kind === "executed" &&
				(result.outcome.ok || result.outcome.stage === "post_commit")
			) {
				const projected = deps.launchRuns.getById(opened.launchRunId);
				if (projected) persistProjection(projected);
			}
			return presentPipelineResult(opened.launchRunId, result, "Launch skipped.");
		},

		async startProgrammatic(request, opts) {
			validateProcessMetadata(request.processMetadata);
			const idempotencyKey = opts.idempotencyKey.trim();
			if (!idempotencyKey) throw new Error("Programmatic launch idempotency key is required");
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
				actor: opts.actor ?? SYSTEM_ACTOR,
				...(request.processMetadata ? { processMetadata: request.processMetadata } : {}),
			};
			const opened = deps.launchPipeline.open({
				launcherId: request.launcherId,
				idempotencyKey,
				origin: "programmatic",
			});
			if (opened.existing) return existingLaunchResult(opened.existing);
			deps.launchRuns.saveReplay(opened.launchRunId, input);
			return execute(opened.launchRunId, input);
		},

		async startWatcher(watcher, event, request): Promise<Required<WatcherLaunchResultLike>> {
			const admissionKey = watcherAdmissionKey(request.idempotencyKey);
			const actor = request.actor ?? SYSTEM_ACTOR;
			const opened = deps.launchPipeline.open({
				launcherId: `${watcher.processId}.${watcher.watcherId}`,
				idempotencyKey: admissionKey,
				origin: "watcher",
			});
			if (opened.existing)
				return { ...existingLaunchResult(opened.existing), committedNewProcess: false };
			type WatcherAttempt = NonNullable<Awaited<ReturnType<typeof watcher.resolveLaunchAttempt>>>;
			const result = await deps.launchPipeline.run<WatcherAttempt, unknown>(opened.launchRunId, {
				async resolve() {
					const attempt = await watcher.resolveLaunchAttempt(event);
					return attempt
						? { kind: "resolved" as const, value: attempt }
						: { kind: "skipped" as const };
				},
				preparationChecks(attempt) {
					return bindLaunchPreparationChecks(attempt.preparationChecks, attempt.launchConfig);
				},
				async prepare(attempt) {
					const eventProfile = attempt.launchConfig.defaultModelProfileId;
					const prepared = deps.processModelPolicy.prepareLaunchPlan(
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
						? { ok: true as const, value: { launchPlan: prepared.launchPlan, options: { actor } } }
						: {
								ok: false as const,
								failure: failure(
									"The launch model configuration is unavailable. Review the watcher configuration.",
									prepared,
								),
							};
				},
				unexpectedFailure,
			});
			if (
				result.kind !== "executed" ||
				(!result.outcome.ok && result.outcome.stage === "pre_commit")
			) {
				return {
					...presentPipelineResult(opened.launchRunId, result, null),
					committedNewProcess: false,
				};
			}
			const { outcome } = result;
			if (outcome.ok && outcome.reused) {
				const hasTurn = deps.turnRecords.listByInstance(outcome.process.id).length > 0;
				const lease = deps.leases.getByInstance(outcome.process.id);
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
					(!outcome.reused && projected?.status === "failed"
						? "Process was created, but worker startup failed. Review the process and retry startup."
						: null),
				committedNewProcess: !outcome.reused,
			};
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
