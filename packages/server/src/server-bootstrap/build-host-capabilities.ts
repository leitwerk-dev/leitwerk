import path from "node:path";
import { SYSTEM_ACTOR } from "@leitwerk-dev/domain";
import {
	coreHostCapabilities,
	createCapabilityAccessor,
	createWikiIntegration,
	type ExternalSourceServiceLike,
	type LauncherModelConfigServiceLike,
	type LauncherRecentValuesServiceLike,
	type PollingServiceLike,
	type ProcessActionServiceLike,
	type ProcessLauncherService,
	type ProcessLaunchPlanServiceLike,
	type ProcessModelSelectionServiceLike,
	type ProcessQuestionServiceLike,
	type ProcessWatcherServiceLike,
	type ProvidedCapability,
	topicWikiCapability,
	type WatcherCheckReporter,
} from "@leitwerk-dev/process-sdk";
import type { LeitwerkConfig } from "../config/index.js";
import { inspectCurrentTurnFailure } from "../current-turn-failure-evidence.js";
import type { RepositoryBundle } from "../db/repositories.js";
import type { IntegrationToolRegistry } from "../integration-tool-registry.js";
import type { LaunchCoordinator } from "../launch-coordinator.js";
import type { ProcessEngine } from "../process-engine/types.js";
import type { ProjectMutationService } from "../project-mutation-service.js";
import type { ResultImageStore } from "../result-image-store.js";

export function buildHostCapabilities(input: {
	config: LeitwerkConfig;
	baseDeps: RepositoryBundle;
	projectMutations: ProjectMutationService;
	commands: ProcessEngine;
	integrationTools: IntegrationToolRegistry;
	listVisibleActionsForProcess: ProcessActionServiceLike["listVisibleActions"];
	launcherService: ProcessLauncherService;
	launcherRecentValues: LauncherRecentValuesServiceLike;
	launcherModelConfigs: LauncherModelConfigServiceLike;
	launchPlans: ProcessLaunchPlanServiceLike;
	processWatcherService: ProcessWatcherServiceLike;
	watcherChecks: WatcherCheckReporter;
	polling: PollingServiceLike;
	externalSourceService: ExternalSourceServiceLike;
	processModelSelection: ProcessModelSelectionServiceLike;
	resultImages: ResultImageStore;
	repositoryCredentials: import("../repository-credentials/service.js").RepositoryCredentialService;
	processQuestions: ProcessQuestionServiceLike;
	launchCoordinator: LaunchCoordinator;
	preProvidedCapabilities?: readonly ProvidedCapability[];
}) {
	const hostCapabilities = createCapabilityAccessor();
	hostCapabilities.provide(topicWikiCapability, createWikiIntegration(input.baseDeps.topicWiki));
	hostCapabilities.provide(coreHostCapabilities.serverSetup, {
		async callIntegrationTool(expected, projectKey, name, args, signal) {
			const process = input.baseDeps.processes.getById(expected.id);
			if (
				!process ||
				process.lifecycleStatus !== expected.lifecycleStatus ||
				process.selectedTurnId !== expected.selectedTurnId ||
				process.paramsJson !== expected.paramsJson ||
				process.stateJson !== expected.stateJson ||
				process.planRevision !== expected.planRevision
			)
				throw new Error("Process changed before maintenance delivery");
			const projects = input.baseDeps.projects.listByInstance(process.id);
			const project = projects.find((candidate) => candidate.key === projectKey);
			const turn = input.baseDeps.turnRecords.listByInstance(process.id).at(-1);
			if (!project || !turn)
				throw new Error("Maintenance delivery requires a bound project and publication history");
			return input.integrationTools.executeServer(
				name,
				{ ...args, projectKey },
				{
					process,
					projects,
					project,
					turn,
					idempotencyKey: `maintenance:${process.id}:${projectKey}:${name}`,
				},
				signal,
			);
		},
		inspectCurrentTurnFailure: (instanceId) =>
			inspectCurrentTurnFailure(input.baseDeps, instanceId),
		get serverBaseUrl() {
			return input.config.server.base_url;
		},
		get processWorkspacesDir() {
			return path.resolve(input.config.storage.process_workspaces_dir);
		},
		externalWrites: input.baseDeps.externalWrites,
		publications: input.baseDeps.publications,
		processes: input.baseDeps.processes,
		projects: input.projectMutations,
		events: input.baseDeps.events,
		commands: input.commands,
		externalSources: input.externalSourceService,
		processWatchers: input.processWatcherService,
		watcherChecks: input.watcherChecks,
		launchRuns: {
			startProgrammatic(request, opts) {
				return input.launchCoordinator.startProgrammatic(request, {
					idempotencyKey: opts.idempotencyKey,
					actor: opts.actor ?? SYSTEM_ACTOR,
				});
			},
			startWatcher(watcher, event, opts) {
				return input.launchCoordinator.startWatcher(watcher, event, {
					idempotencyKey: opts.idempotencyKey,
					actor: opts.actor ?? SYSTEM_ACTOR,
				});
			},
		},
		polling: input.polling,
		repositoryCredentials: input.repositoryCredentials,
	});
	hostCapabilities.provide(coreHostCapabilities.operatorChannel, {
		processActions: {
			listVisibleActions: input.listVisibleActionsForProcess,
			executeAction: input.commands.executeProcessAction,
		},
		launcherService: input.launcherService,
		launcherRecentValues: input.launcherRecentValues,
		launcherModelConfigs: input.launcherModelConfigs,
		launchPlans: input.launchPlans,
		processModelSelection: input.processModelSelection,
		processQuestions: input.processQuestions,
		resultImages: {
			async get(instanceId, turnRecordId, imageId) {
				return (await input.resultImages.get(instanceId, turnRecordId, imageId))?.bytes ?? null;
			},
		},
	});

	for (const cap of input.preProvidedCapabilities ?? []) {
		hostCapabilities.provide(cap.token, cap.value);
	}

	return hostCapabilities;
}
