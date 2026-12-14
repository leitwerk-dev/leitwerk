import type { ProcessActionWarmPromptCacheContext } from "./http-contracts.js";

/** @internal */
export interface PromptCacheSwitchResolution {
	/** @internal */
	switchingModelMayBypassPromptCache: boolean;
	/** @internal */
	recommendedModelProfileId: string | null;
}

/** @internal */
export function resolvePromptCacheSwitch(input: {
	/** @internal */
	context: ProcessActionWarmPromptCacheContext | null | undefined;
	/** @internal */
	effectiveModelProfileId: string;
	/** @internal */
	selectableModelProfileIds?: readonly string[];
	/** @internal */
	now?: number;
}): PromptCacheSwitchResolution {
	const expiresAtMs = input.context ? Date.parse(input.context.expiresAt) : Number.NaN;
	if (
		!input.context ||
		!Number.isFinite(expiresAtMs) ||
		(input.now ?? Date.now()) > expiresAtMs ||
		input.context.compatibleModelProfileIds.includes(input.effectiveModelProfileId)
	) {
		return { switchingModelMayBypassPromptCache: false, recommendedModelProfileId: null };
	}
	const selectableIds = input.selectableModelProfileIds
		? new Set(input.selectableModelProfileIds)
		: null;
	const recommendations = input.context.compatibleModelProfileIds.filter(
		(profileId) => !selectableIds || selectableIds.has(profileId),
	);
	return {
		switchingModelMayBypassPromptCache: true,
		recommendedModelProfileId: recommendations.includes(input.context.previousModelProfileId)
			? input.context.previousModelProfileId
			: (recommendations[0] ?? null),
	};
}
