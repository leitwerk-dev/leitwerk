import {
	type Actor,
	normalizeLaunchModelConfigInput,
	type ProcessInstance,
	type ProcessProject,
	type ProcessRelation,
} from "@leitwerk-dev/domain";
import type { ProcessLaunchPlan, ResolvedProcessLauncher } from "@leitwerk-dev/process-sdk";
import type {
	LauncherModelConfigDefaults,
	LauncherValidationError,
	ParsedLauncherRequestBody,
	SkillSelection,
} from "@leitwerk-dev/protocol";
import type { RepositoryBundle } from "./db/repositories.js";
import { buildExtensionEventEffect, type PostCommitEffect } from "./effects/post-commit-effect.js";
import { runPostCommitEffectList } from "./effects/post-commit-runner.js";
import type { ExtensionHost } from "./extensions/extension-host.js";
import {
	applyRequiredFutureExecutionTransitionPlan,
	type FutureExecutionTransitionPlan,
} from "./future-execution/transition-planner.js";
import type { LauncherRecentValuesService } from "./launcher-recent-values-service.js";
import type {
	ModelStatusCache,
	ModelStatusCacheSnapshot,
} from "./model-providers/model-status-cache.js";
import {
	isInternalEngineFailureCode,
	publicInternalEngineFailureMessage,
} from "./process-engine/internal-failures.js";
import type { EngineFailure, ProcessEngine, ProcessEngineLogger } from "./process-engine/types.js";
import {
	applyStoredLaunchPlanModelConfig,
	applySubmittedProcessTitleToLaunchPlan,
	clearLaunchPlanModelConfig,
} from "./process-launch-plan.js";
import {
	presentLaunchPlanPreparationIssues,
	type ServerProcessModelPolicy,
} from "./process-model-policy/index.js";
import type { ProcessTitleGenerator } from "./process-title-generator.js";
import { buildProjectUpdatedEffect } from "./project-mutation-service.js";
import { type LaunchSkillDefaults, resolveLaunchSkills } from "./skills/launch-skills.js";
import type { WorkerSupervisor } from "./supervisor/worker-supervisor.js";
import type { Broadcaster } from "./ws/broadcast.js";

export interface ProcessLaunchCommit {
	process: ProcessInstance;
	projects: ProcessProject[];
	reused: boolean;
}

type LaunchFailure = { ok: false; status: number; body: Record<string, unknown> };

export type ProcessLaunchExecutionResult =
	| ({ ok: true } & ProcessLaunchCommit)
	| (LaunchFailure & { stage: "pre_commit" })
	| (LaunchFailure & { stage: "post_commit" } & ProcessLaunchCommit);

export interface ProcessLaunchExecutorDeps
	extends Pick<
		RepositoryBundle,
		| "processes"
		| "projects"
		| "processRelations"
		| "skills"
		| "processSkills"
		| "handoffDedupKeys"
		| "futureExecutions"
		| "transaction"
	> {
	broadcaster: Broadcaster;
	commands: ProcessEngine;
	processTitles?: ProcessTitleGenerator;
	extensionHost?: ExtensionHost;
	logger?: ProcessEngineLogger;
	getSupervisor?: () => WorkerSupervisor | undefined;
	repositoryCredentials?: import("./repository-credentials/service.js").RepositoryCredentialService;
	/** Runner requirement check executed before the durable launch transaction. */
	assertRuntimeAvailable?: (processId: string) => Promise<void>;
	skillDefaults?: LaunchSkillDefaults;
}

/** @internal */
export type ProcessLaunchRelationInput = Omit<
	ProcessRelation,
	"kind" | "childInstanceId" | "createdAt"
>;

export interface ProcessLaunchOptions {
	actor?: Actor;
	resourceSelections?: readonly SkillSelection[];
	launchIntent?: { launcherInput: Record<string, unknown> };
	launchRunId?: string;
	relation?: ProcessLaunchRelationInput;
}

export type ProcessLaunchPlanExecutor = (
	launchPlan: ProcessLaunchPlan,
	opts?: ProcessLaunchOptions,
) => Promise<ProcessLaunchExecutionResult>;

export interface CommittedLaunchReplay {
	kind: "committed_start";
	startTurnId: string | null;
	actor?: Actor;
}

/** @internal */
export interface PreparedResolvedLaunch {
	/** @internal */
	processId: string;
	/** @internal */
	launcherId: string;
	/** @internal */
	launcherInput: Record<string, unknown>;
	/** @internal */
	modelConfig: LauncherModelConfigDefaults;
	/** @internal */
	launchPlan: ProcessLaunchPlan;
	/** @internal */
	selectedSkillIds: readonly string[];
	/** @internal */
	resourceSelections: readonly SkillSelection[];
	/** @internal */
	availability: ModelStatusCacheSnapshot;
}

/** @internal */
export interface PrepareResolvedLaunchDeps {
	/** @internal */
	skills: RepositoryBundle["skills"];
	/** @internal */
	skillDefaults?: LaunchSkillDefaults;
	/** @internal */
	processModelPolicy: Pick<ServerProcessModelPolicy, "prepareLaunchPlan" | "project">;
	/** @internal */
	modelStatusCache: Pick<ModelStatusCache, "snapshot">;
}

/**
 * Prepares a resolved launcher into an executable launch plan with resolved
 * skill pins, validated model configuration, submitted title, and availability readiness.
 * @internal
 */
export function prepareResolvedLaunch(
	deps: PrepareResolvedLaunchDeps,
	input: {
		resolvedLauncher: ResolvedProcessLauncher;
		request: Pick<
			ParsedLauncherRequestBody,
			| "title"
			| "titleProvided"
			| "launcherInput"
			| "skillIds"
			| "modelConfig"
			| "modelConfigProvided"
		>;
		baseLaunchPlan?: ProcessLaunchPlan;
		resourceSelections?: readonly SkillSelection[];
	},
):
	| { ok: true; prepared: PreparedResolvedLaunch }
	| { ok: false; issues: readonly LauncherValidationError[] } {
	let resourceSelections = input.resourceSelections;
	if (resourceSelections === undefined) {
		try {
			resourceSelections = resolveLaunchSkills(
				deps,
				input.resolvedLauncher.processId,
				input.request.skillIds ?? [],
			);
		} catch (error) {
			return {
				ok: false,
				issues: [
					{
						code: "invalid_skill_selection",
						message: error instanceof Error ? error.message : "Invalid skill selection",
					},
				],
			};
		}
	}

	// A revised scheduled launch uses its stored plan for model defaults, while an explicit request overrides both.
	const baseLaunchPlan = input.request.modelConfigProvided
		? clearLaunchPlanModelConfig(input.resolvedLauncher.launchPlan)
		: input.baseLaunchPlan
			? applyStoredLaunchPlanModelConfig(
					input.resolvedLauncher.launchPlan,
					input.baseLaunchPlan.processInput,
				)
			: input.resolvedLauncher.launchPlan;
	const preparedPlan = deps.processModelPolicy.prepareLaunchPlan(baseLaunchPlan, {
		modelConfig: normalizeLaunchModelConfigInput(input.request.modelConfig),
		invalidModelConfig: "reject",
	});
	if (!preparedPlan.ok) {
		return { ok: false, issues: presentLaunchPlanPreparationIssues(preparedPlan.errors) };
	}

	const launchPlan = applySubmittedProcessTitleToLaunchPlan(preparedPlan.launchPlan, input.request);
	const availability = deps.modelStatusCache.snapshot();
	const preview = deps.processModelPolicy.project({
		kind: "launcher_preview",
		processId: launchPlan.processId,
		plan: launchPlan,
		modelConfig: preparedPlan.modelConfig,
		availability,
	});
	const modelIssues = preview.turns
		.filter((turn) => turn.effective.error)
		.map((turn) => ({
			code: "model_not_ready",
			message: `${turn.turnId}: ${turn.effective.error}`,
		}));
	if (modelIssues.length > 0) {
		return { ok: false, issues: modelIssues };
	}

	return {
		ok: true,
		prepared: {
			processId: input.resolvedLauncher.processId,
			launcherId: input.resolvedLauncher.launcherId,
			launcherInput: input.request.launcherInput,
			modelConfig: input.request.modelConfig,
			launchPlan,
			selectedSkillIds: input.request.skillIds ?? [],
			resourceSelections,
			availability,
		},
	};
}

/** @internal */
export function recordLauncherRecentsBestEffort(
	deps: {
		launcherRecentValues?: LauncherRecentValuesService;
		logger?: { error?(obj: Record<string, unknown>, msg: string): void };
	},
	launcherId: string,
	launcherInput: Record<string, unknown>,
): void {
	try {
		deps.launcherRecentValues?.record(launcherId, launcherInput);
	} catch (error) {
		deps.logger?.error?.(
			{ err: error instanceof Error ? error.message : String(error), launcherId },
			"Failed to record launcher recent values",
		);
	}
}

function mapLaunchStartFailure<T>(result: EngineFailure<T>): {
	status: number;
	body: Record<string, unknown>;
} {
	if (isInternalEngineFailureCode(result.code)) {
		return {
			status: 500,
			body: {
				error: publicInternalEngineFailureMessage(result.code, result.stage),
				code: result.code,
			},
		};
	}

	if (result.code === "worker_reconcile_failed") {
		return {
			status: 503,
			body: {
				error: "Process was created, but the worker could not be started cleanly",
				process: result.process,
			},
		};
	}

	if (result.code === "process_not_found") {
		return {
			status: 404,
			body: { error: result.message },
		};
	}

	return {
		status: 400,
		body: {
			error: result.message,
			code: result.code,
			...(result.process ? { process: result.process } : {}),
		},
	};
}

function createLaunchProjects(
	deps: Pick<ProcessLaunchExecutorDeps, "projects">,
	process: ProcessInstance,
	launchPlan: ProcessLaunchPlan,
): ProcessProject[] {
	return launchPlan.projectInputs.map((projectInput) =>
		deps.projects.create({
			instanceId: process.id,
			key: projectInput.key,
			repoLocator: projectInput.repoLocator,
			baseBranch: projectInput.baseBranch,
			workBranch: projectInput.workBranch ?? null,
			externalId: projectInput.externalId ?? null,
			externalUrl: projectInput.externalUrl ?? null,
			metadata: projectInput.metadata ?? null,
		}),
	);
}

function isSqliteConstraintError(error: unknown): boolean {
	const record = error as { code?: unknown; message?: unknown };
	return (
		record?.code === "SQLITE_CONSTRAINT_PRIMARYKEY" ||
		record?.code === "SQLITE_CONSTRAINT_UNIQUE" ||
		(typeof record?.message === "string" &&
			/sqlite_constraint|unique constraint/i.test(record.message))
	);
}

function launchFailureMessage(error: unknown): string {
	return error instanceof Error ? error.message : "Failed to create process from launch plan";
}

export function commitProcessLaunch(
	deps: ProcessLaunchExecutorDeps,
	launchPlan: ProcessLaunchPlan,
	futureExecutionPlan?: FutureExecutionTransitionPlan,
	resourceSelections: readonly SkillSelection[] = [],
	launchIntent?: ProcessLaunchOptions["launchIntent"],
	launchRunId?: string,
	relation?: ProcessLaunchRelationInput,
	actor?: Actor,
): ProcessLaunchCommit {
	if (launchPlan.preview) throw new Error("Launcher previews cannot be committed");
	return deps.transaction((repos) => {
		if (launchRunId) {
			repos.launchRuns.saveReplay(launchRunId, {
				kind: "committed_start",
				startTurnId: launchPlan.startTurnId,
				...(actor ? { actor } : {}),
			} satisfies CommittedLaunchReplay);
		}
		const dedupKey =
			(launchPlan as { handoffDedupKey?: string | null }).handoffDedupKey?.trim() || null;
		const reused = dedupKey ? reuseDeduplicatedCommit(repos, dedupKey, futureExecutionPlan) : null;
		if (reused) {
			if (launchRunId) {
				repos.launchRuns.update(launchRunId, (run) => ({
					...run,
					instanceId: reused.process.id,
					status: "process_created",
				}));
			}
			return reused;
		}

		const commit = createProcessLaunchCommit(
			repos,
			launchPlan,
			dedupKey,
			resourceSelections,
			launchIntent,
			relation,
		);
		if (launchRunId) {
			repos.launchRuns.update(launchRunId, (run) => ({
				...run,
				instanceId: commit.process.id,
				status: "process_created",
			}));
		}
		if (futureExecutionPlan) {
			applyRequiredFutureExecutionTransitionPlan(repos.futureExecutions, futureExecutionPlan);
		}
		return commit;
	});
}

function reuseDeduplicatedCommit(
	repos: Pick<
		ProcessLaunchExecutorDeps,
		"processes" | "projects" | "handoffDedupKeys" | "futureExecutions"
	>,
	dedupKey: string,
	futureExecutionPlan?: FutureExecutionTransitionPlan,
): ProcessLaunchCommit | null {
	const existing = repos.handoffDedupKeys.getByKey(dedupKey);
	const process = existing ? repos.processes.getById(existing.instanceId) : null;
	if (!process) return null;
	if (futureExecutionPlan) {
		applyRequiredFutureExecutionTransitionPlan(repos.futureExecutions, futureExecutionPlan);
	}
	return {
		process,
		projects: repos.projects.listByInstance(process.id),
		reused: true,
	};
}

function createProcessLaunchCommit(
	repos: Pick<
		ProcessLaunchExecutorDeps,
		"processes" | "projects" | "processRelations" | "processSkills" | "handoffDedupKeys"
	>,
	launchPlan: ProcessLaunchPlan,
	dedupKey: string | null,
	resourceSelections: readonly SkillSelection[],
	launchIntent?: ProcessLaunchOptions["launchIntent"],
	relation?: ProcessLaunchRelationInput,
): ProcessLaunchCommit {
	const process = repos.processes.create({
		...launchPlan.processInput,
		...(launchIntent
			? {
					launchIntent: {
						launcherId: launchPlan.launcherId,
						launcherInput: launchIntent.launcherInput,
					},
				}
			: {}),
	});
	const projects = createLaunchProjects({ projects: repos.projects }, process, launchPlan);
	if (relation) {
		repos.processRelations.create({
			...relation,
			childInstanceId: process.id,
		});
	}
	repos.processSkills.attach(process.id, resourceSelections);
	if (dedupKey) {
		repos.handoffDedupKeys.create({
			key: dedupKey,
			instanceId: process.id,
			metadata: {
				launcherId: launchPlan.launcherId,
				processId: launchPlan.processId,
			},
		});
	}
	return { process, projects, reused: false };
}

export function buildProcessLaunchPostCommitEffects(
	commit: ProcessLaunchCommit,
	launchPlan: ProcessLaunchPlan,
	launchRunId?: string,
): PostCommitEffect[] {
	return [
		{
			kind: "broadcast",
			frame: {
				type: "process.created",
				payload: {
					process: commit.process,
					processId: commit.process.processId,
					launcherId: launchPlan.launcherId,
				},
				instanceId: commit.process.id,
			},
		},
		...commit.projects.map((project) => buildProjectUpdatedEffect(project)),
		{
			kind: "queue_process_title",
			processId: commit.process.id,
			launchPlan,
			...(launchRunId ? { launchRunId } : {}),
		},
		buildExtensionEventEffect(commit.process.id, "process_created", {
			process: commit.process,
			projects: commit.projects,
			launcherId: launchPlan.launcherId,
		}),
	];
}

export async function createProcessFromLaunchPlan(
	deps: ProcessLaunchExecutorDeps,
	launchPlan: ProcessLaunchPlan,
	opts?: ProcessLaunchOptions,
): Promise<ProcessLaunchExecutionResult> {
	return createProcessFromLaunchPlanWithDisposition(deps, launchPlan, opts);
}

export async function createScheduledProcessFromLaunchPlan(
	deps: ProcessLaunchExecutorDeps,
	launchPlan: ProcessLaunchPlan,
	futureExecutionPlan: FutureExecutionTransitionPlan,
	opts?: ProcessLaunchOptions,
): Promise<ProcessLaunchExecutionResult> {
	return createProcessFromLaunchPlanWithDisposition(deps, launchPlan, opts, futureExecutionPlan);
}

function recoverDeduplicatedCommit(
	deps: ProcessLaunchExecutorDeps,
	dedupKey: string,
	futureExecutionPlan?: FutureExecutionTransitionPlan,
): ProcessLaunchCommit | null {
	return deps.transaction((repos) => reuseDeduplicatedCommit(repos, dedupKey, futureExecutionPlan));
}

function postCommitFailure(
	commit: ProcessLaunchCommit,
	status: number,
	body: Record<string, unknown>,
): ProcessLaunchExecutionResult {
	return {
		...commit,
		ok: false,
		stage: "post_commit",
		status,
		body: { ...body, process: body.process ?? commit.process, projects: commit.projects },
	};
}

async function createProcessFromLaunchPlanWithDisposition(
	deps: ProcessLaunchExecutorDeps,
	launchPlan: ProcessLaunchPlan,
	opts?: ProcessLaunchOptions,
	futureExecutionPlan?: FutureExecutionTransitionPlan,
): Promise<ProcessLaunchExecutionResult> {
	try {
		await deps.assertRuntimeAvailable?.(launchPlan.processId);
	} catch (error) {
		return {
			ok: false,
			stage: "pre_commit",
			status: 503,
			body: { error: error instanceof Error ? error.message : String(error) },
		};
	}
	let resourceSelections = opts?.resourceSelections;
	if (resourceSelections === undefined) {
		try {
			resourceSelections = resolveLaunchSkills(deps, launchPlan.processId, launchPlan.skillIds);
		} catch (error) {
			return {
				ok: false,
				stage: "pre_commit",
				status: 400,
				body: { error: error instanceof Error ? error.message : String(error) },
			};
		}
	}
	if (deps.repositoryCredentials) {
		try {
			deps.repositoryCredentials.validateLaunch({
				processId: launchPlan.processId,
				paramsJson: launchPlan.processInput.paramsJson,
				projects: launchPlan.projectInputs,
			});
		} catch (error) {
			return {
				ok: false,
				stage: "pre_commit",
				status: 400,
				body: { error: error instanceof Error ? error.message : String(error) },
			};
		}
	}
	let commit: ProcessLaunchCommit;
	try {
		commit = commitProcessLaunch(
			deps,
			launchPlan,
			futureExecutionPlan,
			resourceSelections,
			opts?.launchIntent,
			opts?.launchRunId,
			opts?.relation,
			opts?.actor,
		);
	} catch (error) {
		const dedupKey =
			(launchPlan as { handoffDedupKey?: string | null }).handoffDedupKey?.trim() || null;
		const recovered =
			dedupKey && isSqliteConstraintError(error)
				? recoverDeduplicatedCommit(deps, dedupKey, futureExecutionPlan)
				: null;
		if (!recovered) {
			return {
				ok: false,
				stage: "pre_commit",
				status: 500,
				body: { error: launchFailureMessage(error) },
			};
		}
		commit = recovered;
	}

	try {
		if (!commit.reused) {
			const postCommit = await runPostCommitEffectList(
				{
					broadcaster: deps.broadcaster,
					getSupervisor: deps.getSupervisor ?? (() => undefined),
					processTitles: deps.processTitles,
					extensionHost: deps.extensionHost,
				},
				buildProcessLaunchPostCommitEffects(commit, launchPlan, opts?.launchRunId),
				{},
				{ logger: deps.logger, operationKind: "process_launch", stage: "post_commit" },
				{ reportBestEffortFailures: futureExecutionPlan !== undefined },
			);
			if (!postCommit.ok) {
				return postCommitFailure(
					commit,
					postCommit.code === "worker_reconcile_failed" ? 503 : 500,
					{
						error: postCommit.message,
					},
				);
			}
		}

		const canStart =
			!commit.reused ||
			(commit.process.lifecycleStatus === "discovered" && commit.process.selectedTurnId === null);
		if (!canStart || !launchPlan.startTurnId) return { ...commit, ok: true };

		const started = await deps.commands.startProcess(
			commit.process.id,
			launchPlan.startTurnId,
			opts,
		);
		if (started.ok) return { ...commit, ok: true, process: started.process };

		const failure = mapLaunchStartFailure(started);
		return postCommitFailure(
			{ ...commit, process: started.process ?? commit.process },
			failure.status,
			failure.body,
		);
	} catch (error) {
		return postCommitFailure(commit, 500, { error: launchFailureMessage(error) });
	}
}
