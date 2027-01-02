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
import type { OccurrenceChange } from "./db/future-execution-repo.js";
import type { RepositoryBundle } from "./db/repositories.js";
import type { ExtensionHost } from "./extensions/extension-host.js";
import type { LauncherRecentValuesService } from "./launcher-recent-values-service.js";
import type {
	ModelStatusCache,
	ModelStatusCacheSnapshot,
} from "./model-providers/model-status-cache.js";
import { committedWarning, createNotifications } from "./post-commit.js";
import {
	isInternalEngineFailureCode,
	logProcessEngineError,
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
import type { LauncherModelProjection } from "./process-model-selection.js";
import type { ProcessTitleGenerator } from "./process-title-generator.js";
import { projectUpdatedFrame } from "./project-mutation-service.js";
import { type LaunchSkillDefaults, resolveLaunchSkills } from "./skills/launch-skills.js";
import type { Broadcaster } from "./ws/broadcast.js";

/** Never expose a credential provider's exception or credential material. @internal */
export const repositoryCredentialFailure = {
	code: "repository_credentials_unavailable",
	error:
		"Repository credentials could not be verified. Ask an administrator to check repository access.",
} as const;

export interface ProcessLaunchCommit {
	process: ProcessInstance;
	projects: ProcessProject[];
	reused: boolean;
}

type LaunchFailure = { ok: false; status: number; body: Record<string, unknown> };

export type ProcessLaunchExecutionResult =
	| ({
			ok: true;
			startupCancelled?: true;
			warning?: { code: string; message: string };
	  } & ProcessLaunchCommit)
	| (LaunchFailure & { stage: "pre_commit" })
	| (LaunchFailure & { stage: "post_commit" } & ProcessLaunchCommit);

export interface ProcessLaunchExecutorDeps
	extends Pick<
		RepositoryBundle,
		| "processes"
		| "turnStarts"
		| "projects"
		| "processRelations"
		| "skills"
		| "processSkills"
		| "handoffDedupKeys"
		| "futureExecutions"
		| "transaction"
	> {
	broadcaster: Broadcaster;
	commands: Pick<ProcessEngine, "startProcess">;
	processTitles?: ProcessTitleGenerator;
	extensionHost?: ExtensionHost;
	logger?: ProcessEngineLogger;
	repositoryCredentials?: import("./repository-credentials/service.js").RepositoryCredentialService;
	/** Runner requirement check executed before the durable launch transaction. */
	assertRuntimeAvailable?: (processId: string) => Promise<void>;
	skillDefaults?: LaunchSkillDefaults;
}

/** A terminal process can already have finished its first worker turn. @internal */
export function launchCancelledBeforeStart(
	deps: Pick<RepositoryBundle, "turnStarts">,
	process: ProcessInstance,
) {
	return (
		["completed", "aborted"].includes(process.lifecycleStatus) &&
		deps.turnStarts.listStartup(process.id).length === 0
	);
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
	occurrence?: OccurrenceChange,
) => Promise<ProcessLaunchExecutionResult>;

export interface CommittedLaunchReplay {
	kind: "committed_start";
	startTurnId: string | null;
	actor?: Actor;
}

/** @internal */
export interface PreparedResolvedLaunch {
	processId: string;
	launcherId: string;
	launcherInput: Record<string, unknown>;
	modelConfig: LauncherModelConfigDefaults;
	launchPlan: ProcessLaunchPlan;
	selectedSkillIds: readonly string[];
	resourceSelections: readonly SkillSelection[];
	availability: ModelStatusCacheSnapshot;
}

/** @internal */
export interface PrepareResolvedLaunchDeps {
	skills: RepositoryBundle["skills"];
	skillDefaults?: LaunchSkillDefaults;
	processModelPolicy: Pick<ServerProcessModelPolicy, "prepareLaunchPlan" | "project">;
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
	| { ok: true; prepared: PreparedResolvedLaunch; projection: LauncherModelProjection }
	| {
			ok: false;
			issues: readonly LauncherValidationError[];
			projection?: LauncherModelProjection;
	  } {
	let resourceSelections = input.resourceSelections ?? [];
	let skillIssue: LauncherValidationError | undefined;
	if (input.resourceSelections === undefined) {
		try {
			resourceSelections = resolveLaunchSkills(
				deps,
				input.resolvedLauncher.processId,
				input.request.skillIds ?? [],
			);
		} catch (error) {
			skillIssue = {
				code: "invalid_skill_selection",
				message: error instanceof Error ? error.message : "Invalid skill selection",
			};
			// A draft can still show the effective models while skills are being edited.
			if (!input.resolvedLauncher.launchPlan.preview) return { ok: false, issues: [skillIssue] };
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
		return {
			ok: false,
			issues: skillIssue ? [skillIssue] : presentLaunchPlanPreparationIssues(preparedPlan.errors),
		};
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
	const projection = { preview, plan: launchPlan };
	if (skillIssue) return { ok: false, issues: [skillIssue], projection };
	const modelIssues = preview.turns
		.filter((turn) => turn.effective.error)
		.map((turn) => ({
			code: "model_not_ready",
			message: `${turn.turnId}: ${turn.effective.error}`,
		}));
	if (modelIssues.length > 0) {
		return { ok: false, issues: modelIssues, projection };
	}

	return {
		ok: true,
		projection,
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
	occurrence?: OccurrenceChange,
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
		const reused = dedupKey ? reuseDeduplicatedCommit(repos, dedupKey, occurrence) : null;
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
		if (occurrence) {
			repos.futureExecutions.commitOccurrence(occurrence);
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
	occurrence?: OccurrenceChange,
): ProcessLaunchCommit | null {
	const existing = repos.handoffDedupKeys.getByKey(dedupKey);
	const process = existing ? repos.processes.getById(existing.instanceId) : null;
	if (!process) return null;
	if (occurrence) {
		repos.futureExecutions.commitOccurrence(occurrence);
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

async function notifyProcessCreated(
	deps: ProcessLaunchExecutorDeps,
	{ process, projects }: ProcessLaunchCommit,
	launchPlan: ProcessLaunchPlan,
	launchRunId?: string,
) {
	const instanceId = process.id;
	const { launcherId } = launchPlan;
	const notifications = createNotifications(deps.broadcaster, (code, err) =>
		logProcessEngineError(deps.logger, {
			err,
			operationKind: "process_launch",
			instanceId,
			stage: "post_commit",
			code,
		}),
	);
	await notifications.broadcast({
		type: "process.created",
		payload: { process, processId: process.processId, launcherId },
		instanceId,
	});
	for (const project of projects) await notifications.broadcast(projectUpdatedFrame(project));
	await notifications.attempt("queue_process_title_failed", () =>
		deps.processTitles?.queueProcessTitleGeneration({
			processId: instanceId,
			launchPlan,
			launchRunId,
		}),
	);
	await notifications.attempt("extension_event_failed", () =>
		deps.extensionHost?.emit("process_created", { instanceId, process, projects, launcherId }),
	);
	return notifications.result;
}

function recoverDeduplicatedCommit(
	deps: ProcessLaunchExecutorDeps,
	dedupKey: string,
	occurrence?: OccurrenceChange,
): ProcessLaunchCommit | null {
	return deps.transaction((repos) => reuseDeduplicatedCommit(repos, dedupKey, occurrence));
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

export async function createProcessFromLaunchPlan(
	deps: ProcessLaunchExecutorDeps,
	launchPlan: ProcessLaunchPlan,
	opts?: ProcessLaunchOptions,
	occurrence?: OccurrenceChange,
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
		} catch {
			return { ok: false, stage: "pre_commit", status: 400, body: repositoryCredentialFailure };
		}
	}
	let commit: ProcessLaunchCommit;
	try {
		commit = commitProcessLaunch(
			deps,
			launchPlan,
			occurrence,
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
				? recoverDeduplicatedCommit(deps, dedupKey, occurrence)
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
		// Notification failures cannot cancel server-owned startup after creation.
		const notification = commit.reused
			? null
			: await notifyProcessCreated(deps, commit, launchPlan, opts?.launchRunId);
		const notificationCode = notification && !notification.ok ? notification.code : undefined;
		const launched = (process: ProcessInstance, code?: string) => ({
			...commit,
			process,
			ok: true as const,
			...(code ? { warning: { code, message: committedWarning("launch", code) } } : {}),
		});
		const unstarted =
			commit.process.lifecycleStatus === "discovered" && commit.process.selectedTurnId === null;
		if (!launchPlan.startTurnId || (commit.reused && !unstarted))
			return launched(commit.process, notificationCode);

		// Another handoff or an extension may have selected a turn during process_created.
		// Check the original precondition under the process lock, just as recovery does.
		const started = await deps.commands.startProcess(commit.process.id, launchPlan.startTurnId, {
			actor: opts?.actor,
			onlyIfUnstarted: unstarted,
		});
		if (started.ok) {
			const result = launched(started.process, notificationCode ?? started.warningCode);
			return launchCancelledBeforeStart(deps, started.process)
				? { ...result, startupCancelled: true }
				: result;
		}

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
