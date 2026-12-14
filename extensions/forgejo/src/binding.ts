import { resolveRepositoryProjectBinding } from "@leitwerk-dev/coding/repository-host";

export type { RepositoryProjectBinding as ForgejoProjectBinding } from "@leitwerk-dev/coding/repository-host";
/** @internal */
export const resolveForgejoProjectBinding = (
	ctx: Parameters<typeof resolveRepositoryProjectBinding>[0],
) => resolveRepositoryProjectBinding(ctx, "forgejo");
