import type { ProcessEngineDeps } from "../process-engine/types.js";

/** @internal */
export interface SuccessfulLlmTurnStartOptions {
	/** @internal */
	profileId?: string;
	/** @internal */
	providerId?: string;
	/** @internal */
	modelId?: string;
	/** @internal */
	thinkingLevel?: string;
	/** @internal */
	piResourceSnapshotDigest?: string;
	/** @internal */
	workerRuntimeProfileId?: string;
}

/** Creates a preflight double that successfully prepares every new LLM turn start. @internal */
export function prepareSuccessfulLlmTurnStarts(
	options: SuccessfulLlmTurnStartOptions = {},
): NonNullable<ProcessEngineDeps["prepareTurnStarts"]> {
	return async (mutation) => {
		if (mutation.start?.turnType === "llm") {
			mutation.start.state = {
				kind: "starting",
				start: {
					kind: "llm",
					model: {
						profileId: options.profileId ?? "fixture-profile",
						providerId: options.providerId ?? "fixture-provider",
						modelId: options.modelId ?? "fixture-model",
						thinkingLevel: options.thinkingLevel ?? "off",
					},
					providerOptions: {},
					providerWorkerConfig: null,
					piResourceSnapshotDigest: options.piResourceSnapshotDigest ?? "fixture-resource-digest",
					workerRuntimeProfileId: options.workerRuntimeProfileId ?? "local",
					piSettings: {},
				},
			};
			mutation.patch.lifecycleStatus = "active";
			mutation.worker = { kind: "restart_worker" };
		}
		return { ok: true };
	};
}
