import {
	COMMIT_MESSAGE_PROJECT_METADATA_KEY,
	type ExtensionProcessDefinition,
	type LaunchPreparationCheck,
	type ProcessLaunchConfig,
	type ProcessLaunchPlan,
} from "@leitwerk-dev/process-sdk";
import { resolveCommitMessageMetadata } from "./commit-message-policy.js";
import type { CommitMessageConfig } from "./config/config-types.js";

/** @internal */
export const MAX_PROCESS_TITLE_LENGTH = 80;

/** @internal */
export interface SubmittedProcessTitleInput {
	title: string | null;
	titleProvided: boolean;
}

/** @internal */
export function truncateTextAtWordBoundary(value: string, maxLength: number): string {
	if (value.length <= maxLength) {
		return value;
	}
	const sliced = value.slice(0, Math.max(1, maxLength - 1)).trimEnd();
	const lastWhitespace = sliced.lastIndexOf(" ");
	const base =
		lastWhitespace >= Math.floor(maxLength * 0.6) ? sliced.slice(0, lastWhitespace) : sliced;
	return `${base.trimEnd()}…`;
}

/** @internal */
export function normalizeProcessTitleInput(value: string | null | undefined): string | null {
	if (typeof value !== "string") {
		return null;
	}
	const trimmed = value.trim();
	if (trimmed === "") {
		return null;
	}
	return truncateTextAtWordBoundary(trimmed.replace(/\s+/g, " "), MAX_PROCESS_TITLE_LENGTH);
}

/** @internal */
export function normalizeSubmittedProcessTitle(value: unknown): string | null {
	return typeof value === "string" ? normalizeProcessTitleInput(value) : null;
}

/** @internal */
export function applySubmittedProcessTitleToLaunchPlan(
	launchPlan: ProcessLaunchPlan,
	input: SubmittedProcessTitleInput,
): ProcessLaunchPlan {
	if (!input.titleProvided) {
		return launchPlan;
	}
	return {
		...launchPlan,
		processInput: {
			...launchPlan.processInput,
			title: input.title,
		},
	};
}

/** @internal */
export function clearLaunchPlanModelConfig(launchPlan: ProcessLaunchPlan): ProcessLaunchPlan {
	return {
		...launchPlan,
		processInput: {
			...launchPlan.processInput,
			defaultModelProfileId: null,
			turnConfigsJson: null,
		},
	};
}

/** @internal */
export function applyStoredLaunchPlanModelConfig(
	launchPlan: ProcessLaunchPlan,
	storedProcessInput: Pick<
		ProcessLaunchPlan["processInput"],
		"defaultModelProfileId" | "turnConfigsJson"
	>,
): ProcessLaunchPlan {
	const defaultModelProfileId = storedProcessInput.defaultModelProfileId ?? null;
	return {
		...launchPlan,
		processInput: {
			...launchPlan.processInput,
			defaultModelProfileId,
			turnConfigsJson: storedProcessInput.turnConfigsJson ?? null,
		},
	};
}

/**
 * Identifies one provider event at launch admission. A failed attempt may archive
 * this key so a later poll can create a new launch run. @internal */
export function watcherAdmissionKey(stableEventKey: string): string {
	const key = stableEventKey.trim();
	if (!key) throw new Error("Watcher admission key must not be empty");
	return key;
}

/**
 * Identifies process creation across watcher retries. Unlike launch admission,
 * this key remains authoritative after a process commit. @internal */
export function withWatcherHandoffDedupKey(
	launchPlan: ProcessLaunchPlan,
	stableEventKey: string,
): ProcessLaunchPlan {
	return { ...launchPlan, handoffDedupKey: watcherAdmissionKey(stableEventKey) };
}

/** Identifies one durable occurrence of a scheduled launch. @internal */
export function scheduledLaunchOccurrenceKey(input: {
	futureExecutionId: string;
	nextRunAt: string;
}): string {
	return `scheduled:${input.futureExecutionId}:${input.nextRunAt}`;
}

export interface BuildProcessLaunchPlanInput {
	processDef: Pick<
		ExtensionProcessDefinition,
		"id" | "paramsCodec" | "initialState" | "stateCodec"
	>;
	launchConfig: ProcessLaunchConfig;
	launcherId: string;
	metadataAdditions?: Record<string, unknown>;
	errorSubject?: string;
	commitMessages?: CommitMessageConfig;
}

export function validateLaunchPreparationChecks(
	checks: readonly LaunchPreparationCheck[] | undefined,
	subject: string,
): LaunchPreparationCheck[] {
	const result = [...(checks ?? [])];
	const ids = new Set<string>();
	for (const check of result) {
		if (!check.id.trim() || !check.label.trim()) {
			throw new Error(`${subject} preparation checks require ids and labels`);
		}
		if (ids.has(check.id)) {
			throw new Error(`${subject} has duplicate preparation check '${check.id}'`);
		}
		ids.add(check.id);
	}
	return result;
}

function serializeJson(value: unknown): string | null {
	const serialized = JSON.stringify(value);
	return serialized ?? null;
}

export function normalizeProjectInputs(
	launchConfig: Pick<ProcessLaunchConfig, "projects">,
	commitMessages?: CommitMessageConfig,
): ProcessLaunchPlan["projectInputs"] {
	return (launchConfig.projects ?? []).map((project) => ({
		key: project.key,
		repoLocator: project.repoLocator,
		baseBranch: project.baseBranch,
		workBranch: project.workBranch ?? null,
		externalId: project.externalId ?? null,
		externalUrl: project.externalUrl ?? null,
		metadata: {
			...(project.metadata ?? {}),
			...(project.settingsRepository ? { settingsRepository: project.settingsRepository } : {}),
			[COMMIT_MESSAGE_PROJECT_METADATA_KEY]: resolveCommitMessageMetadata(
				project.repoLocator,
				commitMessages,
			),
		},
	}));
}

export function buildProcessLaunchPlan(input: BuildProcessLaunchPlanInput): ProcessLaunchPlan {
	if (input.launchConfig.processId !== input.processDef.id) {
		const subject = input.errorSubject ?? `Launcher '${input.launcherId}'`;
		throw new Error(
			`${subject} resolved processId '${input.launchConfig.processId}', expected '${input.processDef.id}'`,
		);
	}

	const { processDef } = input;
	const params = processDef.paramsCodec.parse(input.launchConfig.params);
	const paramsJson = serializeJson(processDef.paramsCodec.serialize(params));
	const initialState = processDef.initialState(params);
	const state = processDef.stateCodec.parse(initialState);
	const stateJson = serializeJson(processDef.stateCodec.serialize(state));
	if (
		input.launchConfig.primaryRepositoryKey &&
		!input.launchConfig.projects?.some(
			(project) => project.key === input.launchConfig.primaryRepositoryKey,
		)
	) {
		throw new Error("Primary repository must be a project in this launch");
	}
	const launchMetadata = {
		...(input.launchConfig.metadata ?? {}),
		...(input.metadataAdditions ?? {}),
		...(input.launchConfig.primaryRepositoryKey
			? { primaryRepositoryKey: input.launchConfig.primaryRepositoryKey }
			: {}),
		...(input.launchConfig.settingsContext
			? { settingsContext: input.launchConfig.settingsContext }
			: {}),
	};

	return {
		launcherId: input.launcherId,
		processId: input.processDef.id,
		processInput: {
			processId: input.processDef.id,
			selectedTurnId: null,
			lifecycleStatus: "discovered",
			title: normalizeProcessTitleInput(input.launchConfig.title ?? null),
			externalId: input.launchConfig.externalId ?? null,
			externalUrl: input.launchConfig.externalUrl ?? null,
			metadata: launchMetadata,
			defaultModelProfileId: input.launchConfig.defaultModelProfileId ?? null,
			turnConfigsJson: input.launchConfig.turnConfigs
				? JSON.stringify(input.launchConfig.turnConfigs)
				: null,
			selectedTurnModelProfileId: null,
			selectedTurnModelKind: null,
			selectedTurnModelSource: null,
			paramsJson,
			stateJson,
		},
		titleSourceFields: input.launchConfig.titleSourceFields?.map((field) => ({ ...field })),
		projectInputs: normalizeProjectInputs(input.launchConfig, input.commitMessages),
		startTurnId: input.launchConfig.startTurnId ?? null,
		...(input.launchConfig.skillIds ? { skillIds: [...input.launchConfig.skillIds] } : {}),
	};
}
