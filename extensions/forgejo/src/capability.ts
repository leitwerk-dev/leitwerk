import { createCapabilityToken } from "@leitwerk-dev/process-sdk";
import type { ForgejoClient, ForgejoRepository } from "./client.js";

/** Public contract shared by HTTP and local adapters. @public */
export type ForgejoClientLike = Pick<ForgejoClient, keyof ForgejoClient>;

/** @public */
export interface ForgejoIntegration {
	profiles(): readonly string[];
	client(profile: string): ForgejoClientLike;
	/** @internal */
	settingsOrigin?(profile: string, repository: ForgejoRepository): string;
}

/** @internal */
export const forgejoIntegration = createCapabilityToken<ForgejoIntegration>(
	"@leitwerk-private/forgejo.integration",
);
