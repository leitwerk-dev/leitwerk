import type {
	LaunchChecklistStep,
	LaunchChecklistStepStatus,
	LaunchRun,
	ProcessInstance,
} from "@leitwerk-dev/domain";
import type { ProcessLaunchPlan } from "@leitwerk-dev/process-sdk";
import { type LaunchPreparationCheck, SafeLaunchPreparationError } from "@leitwerk-dev/process-sdk";
import type { OccurrenceChange } from "./db/future-execution-repo.js";
import type { RepositoryBundle } from "./db/repositories.js";
import { committedWarning } from "./post-commit.js";
import {
	type ProcessLaunchExecutionResult,
	type ProcessLaunchOptions,
	type ProcessLaunchPlanExecutor,
	repositoryCredentialFailure,
} from "./process-launch-executor.js";
import type { Broadcaster } from "./ws/broadcast.js";

const STARTUP_FAILURE_SUMMARY =
	"Process was created, but the worker could not be started cleanly. Review the process error and retry startup.";

const CORE_STEPS = [
	["validate_request", "Validate launch request"],
	["resolve_models_skills", "Resolve models and skills"],
	["create_process", "Create process"],
	["choose_title", "Choose process title"],
	["start_worker", "Request worker"],
	["connect_worker", "Start worker"],
	["prepare_workspace", "Prepare runtime"],
	["start_first_turn", "Start first turn"],
] as const;

const STATUS_RANK: Record<LaunchChecklistStepStatus, number> = {
	pending: 0,
	in_progress: 1,
	completed: 2,
	skipped: 2,
	failed: 2,
};

export const STARTUP_STEP_IDS = [
	"start_worker",
	"connect_worker",
	"prepare_workspace",
	"start_first_turn",
] as const;

/** @internal */
export type LaunchStageFailure<TFailure> = {
	safeSummary: string;
	value: TFailure;
};

/** @internal */
export type LaunchResolution<TResolved, TFailure> =
	| {
			/** @internal */
			kind: "resolved";
			/** @internal */
			value: TResolved;
	  }
	| {
			/** @internal */
			kind: "skipped";
	  }
	| {
			/** @internal */
			kind: "failed";
			/** @internal */
			failure: LaunchStageFailure<TFailure>;
	  };

/** @internal */
export interface LaunchPipelineCheck {
	id: string;
	label: string;
	run(input: {
		/** @internal */
		signal: AbortSignal;
		/** @internal */
		logger: {
			/** @internal */
			info(message: string): void;
			/** @internal */
			warn(message: string): void;
		};
	}): Promise<void>;
}

type PreparedLaunch = {
	launchPlan: ProcessLaunchPlan;
	options?: Omit<ProcessLaunchOptions, "launchRunId">;
	occurrence?: OccurrenceChange;
};

type LaunchSource<T, F> = {
	resolve(): Promise<LaunchResolution<T, F>>;
	preparationChecks?(resolved: T): readonly LaunchPipelineCheck[];
	preparationCheckFailure?(error: unknown, safeSummary: string): F;
	prepare(
		resolved: T,
	): Promise<{ ok: true; value: PreparedLaunch } | { ok: false; failure: LaunchStageFailure<F> }>;
	unexpectedFailure(error: unknown): LaunchStageFailure<F>;
};

type LaunchResult<F> =
	| { kind: "skipped" }
	| { kind: "failed"; failure: LaunchStageFailure<F> }
	| { kind: "executed"; prepared: PreparedLaunch; outcome: ProcessLaunchExecutionResult };

function creationFailureSummary(
	failure: Extract<ProcessLaunchExecutionResult, { stage: "pre_commit" }>,
	scheduled: boolean,
) {
	if (failure.body.code === repositoryCredentialFailure.code)
		return repositoryCredentialFailure.error;
	return scheduled
		? "The scheduled process could not be created. It will be retried."
		: "The process could not be created. Try again later.";
}

export function presentPipelineResult<F>(
	launchRunId: string,
	result: LaunchResult<F>,
	skippedError: string | null,
): { launchRunId: string; process: ProcessInstance | null; error: string | null } {
	if (result.kind === "failed")
		return { launchRunId, process: null, error: result.failure.safeSummary };
	if (result.kind === "skipped") return { launchRunId, process: null, error: skippedError };
	const created = result.outcome;
	if (!created.ok && created.stage === "pre_commit") {
		return {
			launchRunId,
			process: null,
			error: creationFailureSummary(created, false),
		};
	}
	return {
		launchRunId,
		process: created.process,
		error: created.ok ? null : STARTUP_FAILURE_SUMMARY,
	};
}

/** @internal */
export interface LaunchPipeline {
	open(input: {
		/** @internal */
		launcherId: string | null;
		/** @internal */
		idempotencyKey?: string | null;
		/** @internal */
		origin: LaunchRun["origin"];
	}): {
		/** @internal */
		launchRunId: string;
		/** @internal */
		existing: LaunchRun | null;
	};
	update(id: string, fn: (run: LaunchRun) => LaunchRun): LaunchRun;
	run<T, F>(launchRunId: string, adapter: LaunchSource<T, F>): Promise<LaunchResult<F>>;
}

export function initialLaunchSteps(origin?: LaunchRun["origin"]): LaunchChecklistStep[] {
	return CORE_STEPS.map(([id, label]) => ({
		id,
		label,
		status:
			origin === "startup_retry" && !STARTUP_STEP_IDS.some((step) => step === id)
				? "skipped"
				: "pending",
	}));
}

export function transitionLaunchStep(
	run: LaunchRun,
	id: string,
	status: LaunchChecklistStepStatus,
	safeSummary?: string,
): LaunchRun {
	const timestamp = new Date().toISOString();
	return {
		...run,
		steps: run.steps.map((item) => {
			if (item.id !== id || STATUS_RANK[status] < STATUS_RANK[item.status]) return item;
			if (STATUS_RANK[status] === STATUS_RANK[item.status] && item.status !== status) return item;
			return {
				...item,
				status,
				...(status === "in_progress" && !item.startedAt ? { startedAt: timestamp } : {}),
				...(["completed", "failed", "skipped"].includes(status) && !item.completedAt
					? { completedAt: timestamp }
					: {}),
				...(safeSummary ? { safeSummary } : {}),
			};
		}),
	};
}

export function finishLaunchRun(run: LaunchRun, status: "failed" | "cancelled") {
	return { ...run, status, completedAt: run.completedAt ?? new Date().toISOString() };
}

export function failLaunchRun(run: LaunchRun, stepId: string, summary: string): LaunchRun {
	const timestamp = new Date().toISOString();
	return finishLaunchRun(
		{
			...run,
			steps: run.steps.map((step) =>
				step.id === stepId
					? {
							...step,
							status: "failed" as const,
							startedAt: step.startedAt ?? timestamp,
							completedAt: step.completedAt ?? timestamp,
							safeSummary: summary,
						}
					: step,
			),
		},
		"failed",
	);
}

/** Close the remaining startup steps when the process ends before acceptance. @internal */
export function cancelLaunchStartup(run: LaunchRun): LaunchRun {
	if (["completed", "failed", "cancelled"].includes(run.status)) return run;
	const cancelled = finishLaunchRun(run, "cancelled");
	return {
		...cancelled,
		steps: run.steps.map((step) =>
			step.status === "in_progress" || step.status === "pending"
				? { ...step, status: "skipped", completedAt: cancelled.completedAt }
				: step,
		),
	};
}

export function completeCommittedLaunch(
	run: LaunchRun,
	process: ProcessInstance,
	startTurnId: string | null,
	titleGenerationAvailable: boolean | undefined,
	reaction: { startupFailure?: string; warningCode?: string; cancelled?: boolean },
): LaunchRun {
	let next = transitionLaunchStep(run, "resolve_models_skills", "completed");
	next = transitionLaunchStep(
		next,
		"create_process",
		"completed",
		reaction.warningCode ? committedWarning("launch", reaction.warningCode) : undefined,
	);
	const generateTitle =
		titleGenerationAvailable && reaction.warningCode !== "queue_process_title_failed";
	next = transitionLaunchStep(
		next,
		"choose_title",
		process.title ? "completed" : generateTitle ? "in_progress" : "skipped",
	);
	if (reaction.cancelled) return cancelLaunchStartup({ ...next, instanceId: process.id });
	if (
		!startTurnId ||
		(process.selectedTurnId !== null &&
			process.lifecycleStatus === "waiting" &&
			process.currentExecution === null)
	) {
		for (const id of STARTUP_STEP_IDS) next = transitionLaunchStep(next, id, "skipped");
	}
	next = { ...next, instanceId: process.id, status: "starting" };
	return reaction.startupFailure
		? failLaunchRun(next, "start_worker", reaction.startupFailure)
		: completeLaunchWhenReady(next);
}

export function completeLaunchWhenReady(run: LaunchRun): LaunchRun {
	if (run.status === "failed" || run.status === "cancelled") return run;
	const ready = run.steps
		.filter((item) => [...STARTUP_STEP_IDS, "choose_title"].includes(item.id))
		.every((item) => ["completed", "skipped", "failed"].includes(item.status));
	return ready
		? { ...run, status: "completed", completedAt: run.completedAt ?? new Date().toISOString() }
		: { ...run, status: "starting" };
}

function withChecks(run: LaunchRun, checks: readonly LaunchPipelineCheck[]): LaunchRun {
	if (checks.length === 0) return run;
	return {
		...run,
		steps: [
			run.steps[0] as LaunchChecklistStep,
			...checks.map(
				(check) =>
					run.steps.find((item) => item.id === `check:${check.id}`) ?? {
						id: `check:${check.id}`,
						label: check.label,
						status: "pending" as const,
					},
			),
			...run.steps.slice(1).filter((item) => !item.id.startsWith("check:")),
		],
	};
}

function activeStepId(run: LaunchRun): string {
	return run.steps.find((item) => item.status === "in_progress")?.id ?? "validate_request";
}

export function createLaunchPipeline(deps: {
	execute: ProcessLaunchPlanExecutor;
	launchRuns: RepositoryBundle["launchRuns"];
	broadcaster: Pick<Broadcaster, "sendDurable">;
	titleGenerationAvailable?: boolean;
	logger?: { info(message: string): void; warn(message: string): void };
}): LaunchPipeline {
	const logger = deps.logger ?? { info() {}, warn() {} };
	function broadcast(run: LaunchRun): void {
		try {
			deps.broadcaster.sendDurable(
				"launch.updated",
				{ launchRunId: run.id, instanceId: run.instanceId },
				run.instanceId ?? undefined,
			);
		} catch {
			logger.warn(`Could not publish launch progress for ${run.id}`);
		}
	}
	function mutate(id: string, fn: (run: LaunchRun) => LaunchRun): LaunchRun {
		const run = deps.launchRuns.update(id, fn);
		if (!run) throw new Error(`Launch run '${id}' does not exist`);
		broadcast(run);
		return run;
	}
	function fail<T>(id: string, stepId: string, failure: LaunchStageFailure<T>) {
		mutate(id, (run) => failLaunchRun(run, stepId, failure.safeSummary));
		return { kind: "failed" as const, failure };
	}

	return {
		open(input) {
			const sameOwner = (run: LaunchRun) =>
				run.origin === input.origin && run.launcherId === input.launcherId;
			let idempotencyKey = input.idempotencyKey || null;
			let existing = idempotencyKey ? deps.launchRuns.getByIdempotencyKey(idempotencyKey) : null;
			// Client keys share the namespace with scheduled occurrences. Keep their history
			// and replay intact, and give the due occurrence its own stable key.
			let collision = 0;
			while (input.origin === "scheduled" && existing && !sameOwner(existing)) {
				collision++;
				idempotencyKey = `${input.idempotencyKey}:scheduled:${collision}`;
				existing = deps.launchRuns.getByIdempotencyKey(idempotencyKey);
			}
			let run: LaunchRun;
			if (existing && idempotencyKey) {
				const retryable =
					(input.origin === "watcher" || input.origin === "scheduled") &&
					sameOwner(existing) &&
					!existing.instanceId &&
					(existing.status === "failed" || existing.status === "cancelled");
				if (!retryable) return { launchRunId: existing.id, existing };
				run = deps.launchRuns.replaceFailedAttempt(existing, {
					...input,
					idempotencyKey,
					steps: initialLaunchSteps(),
				});
			} else {
				run = deps.launchRuns.create({ ...input, idempotencyKey, steps: initialLaunchSteps() });
			}
			broadcast(run);
			return { launchRunId: run.id, existing: null };
		},

		update: mutate,

		async run<T, F>(launchRunId: string, adapter: LaunchSource<T, F>): Promise<LaunchResult<F>> {
			try {
				mutate(launchRunId, (run) => transitionLaunchStep(run, "validate_request", "in_progress"));
				const resolution = await adapter.resolve();
				if (resolution.kind === "skipped") {
					mutate(launchRunId, (run) =>
						finishLaunchRun(transitionLaunchStep(run, "validate_request", "skipped"), "cancelled"),
					);
					return { kind: "skipped" };
				}
				if (resolution.kind === "failed")
					return fail(launchRunId, "validate_request", resolution.failure);
				mutate(launchRunId, (run) => transitionLaunchStep(run, "validate_request", "completed"));

				const checks = adapter.preparationChecks?.(resolution.value) ?? [];
				mutate(launchRunId, (run) => withChecks(run, checks));
				const controller = new AbortController();
				for (const check of checks) {
					const id = `check:${check.id}`;
					mutate(launchRunId, (run) => transitionLaunchStep(run, id, "in_progress"));
					try {
						await check.run({ signal: controller.signal, logger });
						mutate(launchRunId, (run) => transitionLaunchStep(run, id, "completed"));
					} catch (error) {
						controller.abort();
						if (!(error instanceof SafeLaunchPreparationError)) {
							logger.warn(
								`Launch preparation failed; correlationId=${launchRunId}; check=${check.id}`,
							);
						}
						const safeSummary =
							error instanceof SafeLaunchPreparationError
								? error.safeSummary
								: "The preparation check did not complete. Verify access and try again.";
						return fail(launchRunId, id, {
							safeSummary,
							value: adapter.preparationCheckFailure
								? adapter.preparationCheckFailure(error, safeSummary)
								: adapter.unexpectedFailure(error).value,
						});
					}
				}

				mutate(launchRunId, (run) =>
					transitionLaunchStep(run, "resolve_models_skills", "in_progress"),
				);
				const prepared = await adapter.prepare(resolution.value);
				if (!prepared.ok) return fail(launchRunId, "resolve_models_skills", prepared.failure);
				mutate(launchRunId, (run) => {
					let next = transitionLaunchStep(run, "resolve_models_skills", "completed");
					next = transitionLaunchStep(next, "create_process", "in_progress");
					return next;
				});
				const { launchPlan, options, occurrence } = prepared.value;
				const outcome = await deps.execute(launchPlan, { ...options, launchRunId }, occurrence);
				const due = deps.launchRuns.getById(launchRunId)?.origin === "scheduled";
				if (!outcome.ok && outcome.stage === "pre_commit") {
					const summary = creationFailureSummary(outcome, due);
					mutate(launchRunId, (run) => failLaunchRun(run, "create_process", summary));
				} else {
					const summary = due
						? "Process was created, but scheduled startup failed. Retry startup from the process page."
						: STARTUP_FAILURE_SUMMARY;
					mutate(launchRunId, (run) =>
						completeCommittedLaunch(
							run,
							outcome.process,
							launchPlan.startTurnId,
							deps.titleGenerationAvailable,
							outcome.ok
								? { warningCode: outcome.warning?.code, cancelled: outcome.startupCancelled }
								: { startupFailure: summary },
						),
					);
				}
				return { kind: "executed", prepared: prepared.value, outcome };
			} catch (error) {
				logger.warn(`Unexpected launch failure; correlationId=${launchRunId}`);
				const run = deps.launchRuns.getById(launchRunId);
				const failure = adapter.unexpectedFailure(error);
				return fail(launchRunId, run ? activeStepId(run) : "validate_request", failure);
			} finally {
				deps.launchRuns.deleteReplay(launchRunId);
			}
		},
	};
}

/** @internal */
export function bindLaunchPreparationChecks(
	checks: readonly LaunchPreparationCheck[],
	launchConfig: Parameters<LaunchPreparationCheck["run"]>[0]["launchConfig"],
): LaunchPipelineCheck[] {
	return checks.map((check) => ({
		id: check.id,
		label: check.label,
		run: ({ signal, logger }) => check.run({ signal, logger, launchConfig }),
	}));
}
