import { parseRepoLocator, trimString } from "@leitwerk-dev/domain";
import type {
	Codec,
	LauncherFieldDefinition,
	ProcessLaunchConfig,
} from "@leitwerk-dev/process-sdk";
import type { RepositoryChangeWorkflow } from "./repository-change-process.js";
import { type RepositorySource, repositoryBinding } from "./repository-host/project-binding.js";

/** @public */
export interface RepositoryChangeOptions {
	skipPlanDecision?: boolean;
	skipSimplification?: boolean;
}

/** @internal */
export const repositoryChangeOptionFields: readonly LauncherFieldDefinition[] = [
	{
		id: "skipPlanDecision",
		label: "Skip plan approval",
		kind: "boolean",
		description: "Generate a plan, then implement and publish automatically.",
		checkbox: {
			label: "Review the plan before implementation",
			checkedValue: false,
			checkedDescription:
				"You can approve the plan or request changes before implementation starts.",
			uncheckedDescription: "Implementation and publication can proceed without your approval.",
		},
	},
	{
		id: "skipSimplification",
		label: "Skip simplification",
		kind: "boolean",
		description: "Publish after implementation without the simplification pass.",
		checkbox: {
			label: "Simplify the changes before publication",
			checkedValue: false,
			checkedDescription: "Review and simplify the implementation before publishing it.",
			uncheckedDescription: "Publish after implementation without a simplification pass.",
			turnsWhenChecked: ["simplify_implementation", "apply_simplification"],
		},
	},
];

/** @internal */
export function repositoryChangeOptions(input: RepositoryChangeOptions): RepositoryChangeOptions {
	return {
		skipPlanDecision: input.skipPlanDecision === true,
		skipSimplification: input.skipSimplification === true,
	};
}

/** Provider label reads happen only at the implementation route boundary. @internal */
export function repositoryChangeWorkflow<
	P extends RepositoryChangeOptions & {
		/** @internal */
		origin: string;
	},
>(readLabels: (params: P) => Promise<readonly string[]>): RepositoryChangeWorkflow<P> {
	return {
		async planDecision(params) {
			return {
				skip: params.origin === "ui" && params.skipPlanDecision === true,
				reason: "Launcher option",
			};
		},
		async simplification(params) {
			return params.origin === "ui"
				? { skip: params.skipSimplification === true, reason: "Launcher option" }
				: {
						skip: (await readLabels(params)).includes("leitwerk-skip-simplification"),
						reason: "Source labels",
					};
		},
	};
}

/** @public */
export interface RepositoryChangeParamsBase extends RepositoryChangeOptions {
	repoLocator: string;
	baseBranch: string;
	workBranch: string;
	prompt: string;
}

/** @public */
export type RepositoryChangeLaunchParams<TExtra extends object = Record<never, never>> = TExtra &
	RepositoryChangeParamsBase;

/** Shared source metadata; provider-specific interfaces retain their exported names. @public */
export interface RepositoryIssueOriginParams {
	origin: "issue";
	issueNumber: number;
	issueUrl: string;
	triggerLabel: string;
	doneLabel: string;
}

/** @public */
export interface RepositoryUiOriginParams {
	origin: "ui";
	issueNumber: null;
	issueUrl: null;
	triggerLabel: null;
	doneLabel: null;
}

/** Input shared by SSH-backed pull-request launchers. @public */
export interface PullRequestChangeLaunchInput
	extends Pick<RepositoryChangeParamsBase, "prompt" | "workBranch"> {
	/** @public */ profile: string;
	/** @public */ sshCredentialRef: string;
}

/** Shared launch envelope; providers retain ownership of project metadata. @internal */
export function repositoryIssueChangeLaunchConfig<
	P extends RepositoryChangeParamsBase & (RepositoryIssueOriginParams | RepositoryUiOriginParams),
>(
	provider: string,
	params: P,
	title: string,
	repository: string,
	metadata: Record<string, unknown>,
	source?: RepositorySource,
	settingsOrigin?: string,
): ProcessLaunchConfig<P> {
	const issue = params.origin === "issue";
	const settingsRepository = repositoryBinding(source, settingsOrigin);
	return {
		processId: `${provider}_repo_change_process`,
		params,
		title,
		startTurnId: "generate_plan",
		...(issue
			? {
					externalId: `${provider}:${repository}#${params.issueNumber}`,
					externalUrl: params.issueUrl,
				}
			: {}),
		projects: [
			{
				key: "repo",
				repoLocator: params.repoLocator,
				...(settingsRepository ? { settingsRepository } : {}),
				baseBranch: params.baseBranch,
				workBranch: params.workBranch,
				...(issue ? { externalId: String(params.issueNumber), externalUrl: params.issueUrl } : {}),
				metadata,
			},
		],
	};
}

/** GitHub/Forgejo legacy origins default to issue; other providers may be stricter. @internal */
export function normalizeRepositoryIssueOrigin(
	record: Record<string, unknown>,
	displayName: string,
	text: (name: string) => string,
): RepositoryIssueOriginParams | RepositoryUiOriginParams {
	const origin = trimString(record.origin);
	if (origin === "ui") {
		return { origin: "ui", issueNumber: null, issueUrl: null, triggerLabel: null, doneLabel: null };
	}
	if (origin && origin !== "issue") throw new Error(`${displayName} requires a valid origin`);
	if (
		typeof record.issueNumber !== "number" ||
		!Number.isInteger(record.issueNumber) ||
		record.issueNumber <= 0
	)
		throw new Error(`${displayName} requires issueNumber`);
	return {
		origin: "issue",
		issueNumber: record.issueNumber,
		issueUrl: text("issueUrl"),
		triggerLabel: text("triggerLabel"),
		doneLabel: text("doneLabel"),
	};
}

/** @public */
export interface NormalizedRepositoryChangeParamsInput extends RepositoryChangeParamsBase {}

/** @public */
export function repositoryChangeParamsRecord(
	value: unknown,
	displayName: string,
): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new Error(`${displayName} params must be an object`);
	}
	return value as Record<string, unknown>;
}

/** @public */
export function normalizeRepositoryChangeParamsInput(
	value: unknown,
	displayName: string,
): NormalizedRepositoryChangeParamsInput {
	const record = repositoryChangeParamsRecord(value, displayName);
	const rawRepoLocator = trimString(record.repoLocator);
	return {
		...repositoryChangeOptions(record),
		repoLocator: parseRepoLocator(rawRepoLocator)?.value ?? rawRepoLocator,
		baseBranch: trimString(record.baseBranch) || "main",
		workBranch: trimString(record.workBranch),
		prompt: trimString(record.prompt),
	};
}

/** Normalize issue-capable repository params with provider-owned required text fields. @internal */
export function normalizeRepositoryIssueChangeParams<K extends string>(
	value: unknown,
	displayName: string,
	fields: readonly K[],
): NormalizedRepositoryChangeParamsInput &
	Record<K, string> &
	(RepositoryIssueOriginParams | RepositoryUiOriginParams) {
	const shared = normalizeRepositoryChangeParamsInput(value, displayName);
	const record = repositoryChangeParamsRecord(value, displayName);
	const text = (name: string) => {
		const value = trimString(record[name]);
		if (!value) throw new Error(`${displayName} requires ${name}`);
		return value;
	};
	return {
		...shared,
		...(Object.fromEntries(fields.map((name) => [name, text(name)])) as Record<K, string>),
		...normalizeRepositoryIssueOrigin(record, displayName, text),
	};
}

/** @public */
export function createRepositoryChangeParamsCodec<T extends RepositoryChangeParamsBase>(input: {
	/** @public */
	normalize(value: unknown): T;
}): Codec<T> {
	return { parse: input.normalize, serialize: (value) => value };
}
