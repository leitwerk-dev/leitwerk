import { resolveRepositoryProjectBinding } from "@leitwerk-dev/coding/repository-host";

export type { RepositoryProjectBinding as GitHubProjectBinding } from "@leitwerk-dev/coding/repository-host";
/** @public */
export const resolveGitHubProjectBinding = (
	ctx: Parameters<typeof resolveRepositoryProjectBinding>[0],
) => resolveRepositoryProjectBinding(ctx, "github");
