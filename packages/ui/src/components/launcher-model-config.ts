import type {
	LauncherDefaultModelPreview,
	LauncherModelConfigPreview,
	LauncherTurnModelConfigPreview,
	ModelProfileOptionSummary,
} from "@leitwerk-dev/protocol/http-contracts";

export type LauncherModelCustomizationMode =
	| "recommended"
	| "default_only"
	| "turn_overrides_only"
	| "mixed";

export type LauncherModelDisplayState =
	| "recommended"
	| "custom"
	| "use_process_default"
	| "missing";

export type LauncherModelSummaryMode = "recommended" | "adjusted";

export interface LauncherModelCustomizationState {
	mode: LauncherModelCustomizationMode;
	hasCustomizations: boolean;
	hasProcessDefault: boolean;
	turnOverrideCount: number;
	totalCustomizedChoices: number;
}

export interface LauncherModelSummaryTurn {
	turnId: string;
	label: string;
	source: LauncherTurnModelConfigPreview["effective"]["source"];
	profile: ModelProfileOptionSummary | null;
	modelName: string | null;
	isAdjusted: boolean;
	state: LauncherModelDisplayState;
	explanation?: string;
}

export interface LauncherModelSummaryView {
	mode: LauncherModelSummaryMode;
	turns: LauncherModelSummaryTurn[];
}

/** Group identical resolutions without obscuring which steps use an exception. @internal */
export function summarizeLauncherModels(turns: readonly LauncherModelSummaryTurn[]): string {
	const groups = new Map<string, string[]>();
	for (const turn of turns) {
		const name = turn.modelName ?? "No model available";
		const steps = groups.get(name) ?? [];
		steps.push(turn.label);
		groups.set(name, steps);
	}
	return [...groups]
		.map(([model, steps]) =>
			groups.size === 1
				? `${model} · ${steps.length} ${steps.length === 1 ? "step" : "steps"}`
				: steps.length > turns.length / 2
					? `${model} · remaining ${steps.length} steps`
					: `${model} · ${steps.join(", ")}`,
		)
		.join("\n");
}

export function countTurnModelOverrides(values: Record<string, string>): number {
	return Object.values(values).filter((value) => value.trim() !== "").length;
}

export function getLauncherModelCustomizationState(input: {
	defaultModelProfileId: string;
	turnModelProfileIds: Record<string, string>;
}): LauncherModelCustomizationState {
	const hasProcessDefault = input.defaultModelProfileId.trim() !== "";
	const turnOverrideCount = countTurnModelOverrides(input.turnModelProfileIds);
	const totalCustomizedChoices = turnOverrideCount + (hasProcessDefault ? 1 : 0);

	let mode: LauncherModelCustomizationMode = "recommended";
	if (hasProcessDefault && turnOverrideCount > 0) {
		mode = "mixed";
	} else if (hasProcessDefault) {
		mode = "default_only";
	} else if (turnOverrideCount > 0) {
		mode = "turn_overrides_only";
	}

	return {
		mode,
		hasCustomizations: totalCustomizedChoices > 0,
		hasProcessDefault,
		turnOverrideCount,
		totalCustomizedChoices,
	};
}

export function getDefaultModelBlankOptionLabel(
	recommendedProfile: ModelProfileOptionSummary | null | undefined,
): string {
	const modelName = getModelDisplayName(recommendedProfile);
	return modelName ? `Automatic (${modelName})` : "Automatic";
}

function getModelDisplayName(profile: ModelProfileOptionSummary | null | undefined): string | null {
	return profile?.id.trim() || profile?.label.trim() || null;
}

export function describeDefaultModelDisplayLine(preview: LauncherDefaultModelPreview | null) {
	const source = preview?.source ?? "none";
	const profile = preview?.profile ?? null;
	const state = !profile ? "missing" : source === "instance_default" ? "custom" : "recommended";
	return { source, profile, state, modelName: getModelDisplayName(profile) };
}

function turnModelState({
	source,
	profile,
}: LauncherTurnModelConfigPreview["effective"]): LauncherModelDisplayState {
	if (!profile) return "missing";
	switch (source) {
		case "instance_turn_config":
			return "custom";
		case "instance_default":
		case "process_config_default":
			return "use_process_default";
		case "process_config_turn":
		case "catalog_default":
		case "scoped_purpose_default":
		case "marked_default":
		case "automatic":
		case "fixed_purpose":
			return "recommended";
		default:
			return "missing";
	}
}

export function describeTurnModelDisplayLine(
	turn: LauncherTurnModelConfigPreview,
): LauncherModelSummaryTurn {
	const { source, profile, explanation } = turn.effective;
	return {
		turnId: turn.turnId,
		label: turn.description,
		source,
		profile,
		explanation,
		state: turnModelState(turn.effective),
		modelName: getModelDisplayName(profile),
		isAdjusted: source === "instance_turn_config",
	};
}

export function buildLauncherModelSummaryView(input: {
	preview: LauncherModelConfigPreview | null;
	hasCustomizations: boolean;
}): LauncherModelSummaryView {
	const mode: LauncherModelSummaryMode = input.hasCustomizations ? "adjusted" : "recommended";
	return {
		mode,
		turns: (input.preview?.turns ?? []).map(describeTurnModelDisplayLine),
	};
}
