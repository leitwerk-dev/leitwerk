import { createHash } from "node:crypto";
import {
	type RepositoryFeedbackItem,
	type RepositoryFeedbackSourceConfig,
	repositoryFeedbackBatch,
} from "@leitwerk-dev/coding/repository-host";
import { type GitHubFeedbackItem, githubFeedbackVersion } from "./client.js";

/** @internal */
type BatchConfig = Pick<
	RepositoryFeedbackSourceConfig,
	"quietPeriodMs" | "conversationCursor" | "reviewCursor" | "inlineCursor"
>;

/** @internal */
export type GitHubFeedbackEvent = {
	/** @internal */
	feedbackIds: (Pick<RepositoryFeedbackItem, "id" | "kind"> & {
		/** @internal */
		version?: string;
	})[];
	/** @internal */
	cursors: Omit<BatchConfig, "quietPeriodMs">;
};

/** @internal */
export function githubFeedbackBatch(
	feedback: readonly GitHubFeedbackItem[],
	config: BatchConfig,
	versions: Record<string, unknown> | null,
	now: number,
): {
	/** @internal */
	event: GitHubFeedbackEvent;
	/** @internal */
	mergeKey: string;
} | null {
	if (!versions) {
		const unseen = feedback.filter((item) => item.id > config[`${item.kind}Cursor`]);
		return repositoryFeedbackBatch(unseen, config, now);
	}
	// An edit keeps its comment ID. Compare versions and start the quiet period at the edit.
	const unseen = feedback.flatMap((item) => {
		const version = githubFeedbackVersion(item);
		const previous = versions[`${item.kind}:${item.id}`];
		const changed =
			previous === undefined
				? item.id > config[`${item.kind}Cursor`] || item.updatedAt !== undefined
				: previous !== version;
		return changed ? [{ ...item, createdAt: item.updatedAt ?? item.createdAt, version }] : [];
	});
	const batch = repositoryFeedbackBatch(unseen, config, now);
	if (!batch) return null;
	const feedbackIds = unseen.map(({ id, kind, version }) => ({ id, kind, version }));
	// Include versions in the deduplication key so an edited batch can fire again.
	const mergeKey = createHash("sha256")
		.update(
			JSON.stringify(feedbackIds.map(({ id, kind, version }) => `${kind}:${id}:${version}`).sort()),
		)
		.digest("hex");
	return { event: { ...batch.event, feedbackIds }, mergeKey };
}
