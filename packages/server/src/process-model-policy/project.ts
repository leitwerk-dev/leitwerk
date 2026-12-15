import { trimToNull } from "@leitwerk-dev/domain";
import { compareModelProfileIds, modelCostRank } from "@leitwerk-dev/protocol";
import type {
	ModelProfileOptionSummary,
	ProcessModelConfigurationView,
} from "@leitwerk-dev/protocol/http-contracts";
import {
	presentProcessModelPolicyFailure,
	profileRejections,
	resolveDefault,
	resolveTurn,
} from "./evaluate.js";
import {
	existingTurnSelectionFromProcess,
	modelConfigurationFromLaunchInput,
	modelConfigurationFromPersistedInput,
} from "./input.js";
import type {
	PolicyProfile,
	PolicySnapshot,
	ProcessModelAvailabilitySnapshot,
	ProcessModelPolicyProjectionByKind,
	ProcessModelPolicyProjectionKind,
	ProcessModelPolicyProjectionSubject,
	ProcessModelPolicyProjectionSubjectFor,
	ValidModelConfiguration,
} from "./types.js";

function toModelProfileOption(
	profile: PolicyProfile,
	status: ProcessModelAvailabilitySnapshot["profiles"][number] | undefined,
	policyReason?: string,
): ModelProfileOptionSummary {
	const thinkingLevel = profile.thinkingLevel.trim();
	return {
		id: profile.id,
		...(policyReason ? { policyReason } : {}),
		labels: profile.labels,
		default: profile.default,
		label: `${profile.id} — ${profile.provider}/${profile.modelId}`,
		description:
			thinkingLevel && thinkingLevel.toLowerCase() !== "off"
				? `Thinking level: ${thinkingLevel}`
				: "Thinking disabled",
		availability: status?.availability ?? "stale",
		safeReason: status?.safeReason ?? "Model status has not been refreshed",
		checkedAt: status?.checkedAt ?? null,
	};
}

function defaultProjection(
	snapshot: PolicySnapshot,
	configuration: ValidModelConfiguration,
): ProcessModelConfigurationView["defaultModel"] {
	const policy = snapshot.processesById.get(configuration.processId);
	const { selection } = resolveDefault(snapshot, configuration);
	return {
		processConfigModelProfileId: trimToNull(policy?.defaultProfileId),
		instanceModelProfileId: configuration.defaultProfileId ?? null,
		effectiveModelProfileId: selection?.modelProfileId ?? null,
		source:
			selection?.provenance.source === "instance_default"
				? "instance"
				: selection?.provenance.source === "process_config_default"
					? "process_config"
					: selection
						? "catalog_default"
						: "none",
	};
}

export function projectPolicy<K extends ProcessModelPolicyProjectionKind>(
	snapshot: PolicySnapshot,
	request: ProcessModelPolicyProjectionSubjectFor<K>,
): ProcessModelPolicyProjectionByKind[K];
export function projectPolicy(
	snapshot: PolicySnapshot,
	request: ProcessModelPolicyProjectionSubject,
): ProcessModelPolicyProjectionByKind[ProcessModelPolicyProjectionKind] {
	const processId =
		request.kind === "process_configuration" ? request.process.processId : request.processId;
	const policy = snapshot.processesById.get(processId);
	const targetTurnId =
		"target" in request && request.target.kind === "turn" ? request.target.turnId : undefined;
	if (request.kind === "compatible_profiles") {
		return snapshot.profiles
			.filter(
				(profile) =>
					profile.provider === request.providerId &&
					profile.modelId === request.modelId &&
					(!policy || !profileRejections(policy, profile, targetTurnId).length),
			)
			.map((profile) => profile.id);
	}
	const catalog = [...snapshot.profiles]
		.sort(
			(a, b) =>
				modelCostRank(a.labels) - modelCostRank(b.labels) || compareModelProfileIds(a.id, b.id),
		)
		.map((profile) => {
			const status = request.availability?.profiles.find(
				(candidate) => candidate.profileId === profile.id,
			);
			return {
				source: profile,
				option: toModelProfileOption(profile, status),
			};
		});
	const projectProfiles = (turnId?: string) => {
		const fixed = turnId && policy?.purposeProfileIdsByTurn[turnId];
		const projected = catalog.map(({ source, option }) => {
			if (fixed && fixed !== source.id)
				return { ...option, policyReason: `This turn uses the fixed model ${fixed}` };
			const rejections = policy ? profileRejections(policy, source, turnId) : [];
			const policyReason =
				rejections.map((r) => `${r.code} (${r.values.join(", ")}) from ${r.origin}`).join("; ") ||
				undefined;
			return policyReason ? { ...option, policyReason } : option;
		});
		return {
			profiles: projected.filter((profile) => !profile.policyReason),
			excludedProfiles: projected.filter((profile) => profile.policyReason),
		};
	};
	const processProfiles = projectProfiles(targetTurnId);
	const { profiles } = processProfiles;

	if (request.kind === "profile_options") return profiles;

	const profileMaps = () => {
		const turns = [...(policy?.llmTurnIds ?? [])].map(
			(turnId) => [turnId, projectProfiles(turnId)] as const,
		);
		return {
			profilesByTurn: Object.fromEntries(turns.map(([id, value]) => [id, value.profiles])),
			excludedProfiles: Object.fromEntries([
				["", processProfiles.excludedProfiles],
				...turns.map(([id, value]) => [id, value.excludedProfiles]),
			]),
		};
	};
	if (request.kind === "launcher_schema") {
		return {
			...profileMaps(),
			availableProfiles: profiles,
			llmTurns: [...(policy?.llmTurnIds ?? [])].map((turnId) => ({
				turnId,
				description: policy?.turnDescriptions[turnId] ?? turnId,
			})),
		};
	}

	const configuration =
		request.kind === "launcher_preview"
			? modelConfigurationFromLaunchInput(processId, request.modelConfig)
			: modelConfigurationFromPersistedInput(request.process);
	if (configuration.kind === "invalid") {
		return {
			state: { kind: "blocked", issues: configuration.issues },
			profilesByTurn: {},
			excludedProfiles: {},
			availableProfiles: profiles,
			defaultModel: {
				processConfigModelProfileId: null,
				instanceModelProfileId: null,
				effectiveModelProfileId: null,
				source: "none",
			},
			turns: [],
			effectiveSelectedTurn: null,
		};
	}

	const defaultModel = defaultProjection(snapshot, configuration);
	const turns = [...(policy?.llmTurnIds ?? [])].map((turnId) => {
		const instanceModelProfileId = configuration.turnProfileIds.get(turnId) ?? null;
		const processConfigModelProfileId = trimToNull(policy?.turnProfileIds[turnId]);
		const resolved = resolveTurn(snapshot, configuration, turnId, request.availability);
		return {
			turnId,
			explanation: resolved.skippedPreferences?.length
				? `Automatic — skipped ${resolved.skippedPreferences.map((preference) => `${preference.profileId}: ${preference.rejections.map((r) => `${r.code} (${r.values.join(", ")}) from ${r.origin}`).join("; ")}`).join("; ")}`
				: undefined,
			effectiveModelProfileId: resolved.selection?.modelProfileId ?? null,
			effectiveSource: resolved.selection?.provenance.source ?? ("none" as const),
			...(!resolved.ok ? { effectiveError: presentProcessModelPolicyFailure(resolved) } : {}),
			description: policy?.turnDescriptions[turnId] ?? turnId,
			pathType: policy?.turnPathTypes[turnId] ?? "primary",
			processConfigModelProfileId,
			instanceModelProfileId,
			fixedModelProfileId: policy?.purposeProfileIdsByTurn[turnId] ?? null,
			effectiveConfiguredModelProfileId:
				policy?.purposeProfileIdsByTurn[turnId] ??
				instanceModelProfileId ??
				processConfigModelProfileId,
			source: instanceModelProfileId
				? ("instance" as const)
				: processConfigModelProfileId
					? ("process_config" as const)
					: ("default" as const),
		};
	});

	if (request.kind === "launcher_preview") {
		const profilesById = new Map(catalog.map(({ option }) => [option.id, option]));
		return {
			defaultModel: {
				source:
					defaultModel.source === "instance"
						? "instance_default"
						: defaultModel.source === "process_config"
							? "process_config_default"
							: defaultModel.source,
				profile: profilesById.get(defaultModel.effectiveModelProfileId ?? "") ?? null,
			},
			turns: turns.map((turn) => ({
				turnId: turn.turnId,
				description: turn.description,
				effective: {
					...(turn.explanation ? { explanation: turn.explanation } : {}),
					...(turn.effectiveError ? { error: turn.effectiveError } : {}),
					source: turn.effectiveSource,
					profile: profilesById.get(turn.effectiveModelProfileId ?? "") ?? null,
				},
			})),
		};
	}

	const selectedTurn = existingTurnSelectionFromProcess(request.process);
	return {
		state: { kind: "ready" },
		...profileMaps(),
		availableProfiles: profiles,
		defaultModel,
		turns: turns.map(({ explanation: _explanation, ...turn }) => turn),
		effectiveSelectedTurn:
			selectedTurn.kind === "selected"
				? {
						turnId: selectedTurn.turnId,
						description: policy?.turnDescriptions[selectedTurn.turnId] ?? selectedTurn.turnId,
						modelProfileId: selectedTurn.selection.modelProfileId,
						source: selectedTurn.selection.provenance.source,
					}
				: null,
	};
}
