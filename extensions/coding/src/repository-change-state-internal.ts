import type { Codec, StructuralProcessState } from "@leitwerk-dev/process-sdk";
import { parseStructuralProcessState } from "@leitwerk-dev/process-sdk";

/** @public */
export interface RepositoryChangeFinalizationState {
	/** @public */
	generatedCommitMessage: string | null;
	/** Messages keyed by process project key. @public */
	commitMessages?: Record<string, string>;
	/** Pull or merge request titles keyed by process project key. @public */
	pullRequestTitles?: Record<string, string>;
	/** Pull or merge request descriptions keyed by process project key. @public */
	pullRequestDescriptions?: Record<string, string>;
}

/** @public */
export interface RepositoryChangeState extends StructuralProcessState {
	/** @public */
	finalization: RepositoryChangeFinalizationState;
	/** Completed routing decisions survive recovery. @public */
	routing?: {
		/** @public */
		plan?: {
			/** @internal */
			planRevision: number;
			/** @internal */ skip: boolean;
			/** @internal */ reason: string;
		};

		/** @public */
		simplification?: {
			/** @internal */
			skip: boolean;
			/** @internal */ reason: string;
		};
	};
	/** Namespaced state owned by a caller-supplied publication workflow. */

	/** @public */
	extensionState?: Record<string, unknown>;
}

function toRecord(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

function parseStringRecord(value: unknown): Record<string, string> | undefined {
	if (!value) return undefined;
	return Object.fromEntries(
		Object.entries(toRecord(value)).filter(
			(entry): entry is [string, string] => typeof entry[1] === "string",
		),
	);
}

function parseFinalizationState(value: unknown): RepositoryChangeFinalizationState {
	const record = toRecord(value);
	const commitMessages = parseStringRecord(record.commitMessages);
	const pullRequestTitles = parseStringRecord(record.pullRequestTitles);
	const pullRequestDescriptions = parseStringRecord(record.pullRequestDescriptions);
	return {
		generatedCommitMessage:
			typeof record.generatedCommitMessage === "string" ? record.generatedCommitMessage : null,
		...(commitMessages ? { commitMessages } : {}),
		...(pullRequestTitles ? { pullRequestTitles } : {}),
		...(pullRequestDescriptions ? { pullRequestDescriptions } : {}),
	};
}

/** @internal */
export const repositoryChangeStateCodec: Codec<RepositoryChangeState> = {
	parse(value) {
		const record = toRecord(value);
		return {
			...parseStructuralProcessState(record),
			finalization: parseFinalizationState(record.finalization),
			extensionState: toRecord(record.extensionState),
			routing: toRecord(record.routing) as RepositoryChangeState["routing"],
		};
	},
	serialize(value) {
		return value;
	},
};
