import { resolveRepositoryProjectBinding } from "@leitwerk-dev/coding/repository-host";

/** @internal */
export const resolveWoodpeckerProjectBinding = (
	ctx: Parameters<typeof resolveRepositoryProjectBinding>[0],
) => resolveRepositoryProjectBinding(ctx, "woodpecker", "forgejo");
