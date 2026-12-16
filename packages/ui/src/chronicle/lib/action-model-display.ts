import { trimToNull } from "@leitwerk-dev/domain";
import { resolvePromptCacheSwitch } from "@leitwerk-dev/protocol";
import type {
	ModelProfileOptionSummary,
	ProcessActionModelPreview,
	ProcessActionModelResolutionSource,
} from "@leitwerk-dev/protocol/http-contracts";

export interface ActionModelDisplay {
	blankOptionLabel: string;
	helperText: string | null;
	helperTone: "muted" | "error";
	switchCostWarningText: string | null;
}

const sourceLabels: Record<ProcessActionModelResolutionSource, string | null> = {
	action_override: "operator override",
	launch_override: "launch override",
	instance_turn_config: "launch turn override",
	process_config_turn: "config-file turn override",
	instance_default: "launch default",
	scoped_purpose_default: "scoped purpose default",
	process_config_default: "config-file default",
	catalog_default: "catalog default",
	marked_default: "a profile marked as default",
	automatic: "automatic selection",
	fixed_purpose: "a fixed system model",
	legacy_persisted: "saved turn selection",
	persisted_selection: "saved turn selection",
	none: null,
};

function emptyDisplay(
	helperText: string,
	helperTone: ActionModelDisplay["helperTone"] = "error",
): ActionModelDisplay {
	return {
		blankOptionLabel: "Default model",
		helperText,
		helperTone,
		switchCostWarningText: null,
	};
}

export function buildActionModelDisplay(input: {
	modelPreview: ProcessActionModelPreview | null;
	availableProfiles: readonly ModelProfileOptionSummary[];
	selectedModelOverrideValue: string | null | undefined;
	now?: number;
}): ActionModelDisplay | null {
	const preview = input.modelPreview;
	if (!preview || preview.kind === "not_applicable") return null;
	if (preview.kind === "unavailable") {
		return preview.unavailableReason === "invalid_action_input"
			? emptyDisplay("Fill in the action inputs to preview the resolved model.", "muted")
			: emptyDisplay(
					preview.unavailableMessage ?? "The server couldn't preview the next-turn model.",
				);
	}

	const resolvedModel = preview.resolvedModel;
	if (!resolvedModel || resolvedModel.status === "error") {
		return emptyDisplay(
			resolvedModel?.error ?? "The server couldn't resolve the model this action would use.",
		);
	}
	if (resolvedModel.status === "none" || !resolvedModel.modelProfileId) {
		return emptyDisplay("No model is currently resolved for this turn.", "muted");
	}

	const selectedModelOverrideValue = trimToNull(input.selectedModelOverrideValue);
	const source = sourceLabels[resolvedModel.source ?? "none"];
	const profiles = new Map(input.availableProfiles.map((profile) => [profile.id, profile]));
	const describeModel = (id: string) =>
		profiles.get(id)?.label?.trim().split(" — ")[0]?.trim() || id;
	const resolvedModelDescription = describeModel(resolvedModel.modelProfileId);
	const effectiveModelProfileId = selectedModelOverrideValue ?? resolvedModel.modelProfileId;
	const cacheSwitch = resolvePromptCacheSwitch({
		context: preview.warmPromptCache,
		effectiveModelProfileId,
		selectableModelProfileIds: input.availableProfiles
			.filter((profile) => !profile.availability || profile.availability === "available")
			.map((profile) => profile.id),
		now: input.now,
	});
	const recommendedProfileId = cacheSwitch.recommendedModelProfileId;
	const switchCostWarningText = cacheSwitch.switchingModelMayBypassPromptCache
		? recommendedProfileId
			? `Switching models may lose prompt-cache reuse, so costs may increase. To keep using the previous model, select ${describeModel(recommendedProfileId)}.`
			: "Switching models may lose prompt-cache reuse, so costs may increase. No equivalent selectable profile is currently available."
		: null;

	return {
		blankOptionLabel: `Default · ${resolvedModelDescription}`,
		helperText: selectedModelOverrideValue
			? `Selected for the next turn · ${describeModel(selectedModelOverrideValue)}`
			: source
				? `${resolvedModelDescription} from ${source}.`
				: null,
		helperTone: "muted",
		switchCostWarningText,
	};
}
