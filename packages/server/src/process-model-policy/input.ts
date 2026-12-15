import {
	type DurableModelSelection,
	type LaunchModelConfigInput,
	type ProcessInstance,
	type ProcessSelectedTurnModelSource,
	parseStrictInstanceTurnConfigsJson,
	trimToNull,
} from "@leitwerk-dev/domain";
import type {
	ExistingTurnSelection,
	ModelConfiguration,
	PersistedModelConfigurationIssue,
	ValidModelConfiguration,
} from "./types.js";
import { provenanceKindForSource } from "./types.js";

type PersistedModelConfigurationInput = Pick<
	ProcessInstance,
	"processId" | "defaultModelProfileId" | "turnConfigsJson"
>;

/** The sole persisted turn-configuration parser for model-policy requests. */
export function modelConfigurationFromPersistedInput(
	input: PersistedModelConfigurationInput,
): ModelConfiguration {
	const parsed = parseStrictInstanceTurnConfigsJson(input.processId, input.turnConfigsJson);
	if (!parsed.ok) {
		const issue: PersistedModelConfigurationIssue = {
			code: parsed.error.code,
			reason: parsed.error.reason,
			...(parsed.error.turnId !== undefined ? { turnId: parsed.error.turnId } : {}),
		};
		return { kind: "invalid", processId: input.processId, issues: [issue] };
	}
	return modelConfigurationFromLaunchInput(input.processId, {
		defaultModelProfileId: input.defaultModelProfileId,
		turnConfigs: parsed.value,
	});
}

/** Constructs validated configuration from structured model input. */
export function modelConfigurationFromLaunchInput(
	processId: string,
	modelConfig: LaunchModelConfigInput,
): ValidModelConfiguration {
	return {
		kind: "valid",
		processId,
		defaultProfileId: trimToNull(modelConfig.defaultModelProfileId) ?? undefined,
		turnProfileIds: new Map(
			Object.entries(modelConfig.turnConfigs ?? {}).flatMap(([turnId, config]) => {
				const profileId = trimToNull(config.modelProfileId);
				return profileId ? [[turnId, profileId] as const] : [];
			}),
		),
	};
}

/** @internal */
export function candidate(
	value: string | null | undefined,
	source: ProcessSelectedTurnModelSource,
): DurableModelSelection | null {
	const modelProfileId = trimToNull(value);
	return modelProfileId
		? { modelProfileId, provenance: { kind: provenanceKindForSource(source), source } }
		: null;
}

export function existingTurnSelectionFromProcess(process: ProcessInstance): ExistingTurnSelection {
	const { selectedTurnId: turnId, selectedTurnModelKind: kind } = process;
	const source = process.selectedTurnModelSource ?? "legacy_persisted";
	const selection = candidate(process.selectedTurnModelProfileId, source);
	if (!turnId || !selection) return { kind: "none" };
	if (kind && kind !== selection.provenance.kind) {
		return {
			kind: "invalid",
			turnId,
			issues: [
				{
					code: "contradictory_provenance",
					turnId,
					modelProfileId: selection.modelProfileId,
					kind,
					source,
				},
			],
		};
	}
	return { kind: "selected", turnId, selection };
}
