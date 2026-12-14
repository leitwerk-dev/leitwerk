import type { DurableModelSelection, TurnStartRecord } from "@leitwerk-dev/domain";
import { trimToNull } from "@leitwerk-dev/domain";
import { compareModelProfileIds, modelCostRank } from "@leitwerk-dev/protocol";
import type {
	ExistingTurnSelection,
	ModelConfiguration,
	ModelOverride,
	PolicyProcess,
	PolicyProfile,
	PolicySnapshot,
	ProcessModelAvailabilitySnapshot,
	ProcessModelPolicyEvaluation,
	ProcessModelPolicyFailure,
	SkippedModelPreference,
	ValidModelConfiguration,
} from "./types.js";
import { isPinnedModelSelection, provenanceKindForSource } from "./types.js";

/** @internal */
export function requirementLayers(policy: PolicyProcess, turnId?: string) {
	return policy.requirements.concat(turnId ? (policy.turnRequirements[turnId] ?? []) : []);
}

/** Stable policy evidence; availability never participates. @internal */
export function profileRejections(policy: PolicyProcess, profile: PolicyProfile, turnId?: string) {
	const rejections: { origin: string; code: string; values: readonly string[] }[] = [];
	if (policy.allowedProfileIds && !policy.allowedProfileIds.has(profile.id))
		rejections.push({
			origin: `process_configs.${policy.id}.allowed_model_profiles`,
			code: "profile_not_allowed",
			values: [profile.id],
		});
	const labels = new Set(profile.labels);
	for (const { origin, requirements: r } of requirementLayers(policy, turnId)) {
		if (r.profiles && !r.profiles.includes(profile.id))
			rejections.push({ origin, code: "profile_not_allowed", values: r.profiles });
		const missing = r.labels?.all_of?.filter((label) => !labels.has(label)) ?? [];
		if (missing.length) rejections.push({ origin, code: "missing_labels", values: missing });
		if (r.labels?.any_of && !r.labels.any_of.some((label) => labels.has(label)))
			rejections.push({ origin, code: "no_matching_labels", values: r.labels.any_of });
		const forbidden = r.labels?.none_of?.filter((label) => labels.has(label)) ?? [];
		if (forbidden.length) rejections.push({ origin, code: "forbidden_labels", values: forbidden });
		for (const capability of r.capabilities ?? []) {
			if (profile.capabilities[capability] !== true)
				rejections.push({
					origin,
					code:
						profile.capabilities[capability] === false
							? "unsupported_capability"
							: "unknown_capability",
					values: [capability],
				});
		}
	}
	return rejections;
}

/** @internal */
export function rankedProfiles(
	policy: PolicyProcess,
	profiles: readonly PolicyProfile[],
	turnId?: string,
) {
	const eligible = profiles.filter((profile) => !profileRejections(policy, profile, turnId).length);
	const marked = eligible.filter((profile) => profile.default);
	const relevant = new Set(
		requirementLayers(policy, turnId).flatMap(({ requirements: r }) => [
			...(r.labels?.all_of ?? []),
			...(r.labels?.any_of ?? []),
		]),
	);
	const unrelated = (profile: PolicyProfile) =>
		new Set(profile.labels.filter((label) => !relevant.has(label))).size;
	const ranked = (marked.length ? marked : eligible).sort(
		(a, b) =>
			(marked.length ? unrelated(a) - unrelated(b) : 0) ||
			modelCostRank(a.labels) - modelCostRank(b.labels) ||
			compareModelProfileIds(a.id, b.id),
	);
	const minUnrelated = Math.min(...marked.map(unrelated));
	return {
		tiedProfileIds: marked
			.filter((profile) => unrelated(profile) === minUnrelated)
			.map((profile) => profile.id),
		marked: marked.length > 0,
		profiles: ranked,
	};
}

/** @internal */
export function presentProcessModelPolicyFailure(failure: ProcessModelPolicyFailure): string {
	switch (failure.code) {
		case "model_required":
			return `No model satisfies this turn's requirements${failure.requirements?.length ? `: ${failure.requirements.map((layer) => `${layer.origin} ${JSON.stringify(layer.requirements)}`).join("; ")}` : ""}`;
		case "unknown_model_profile":
			return `Unknown model profile '${failure.modelProfileId}'`;
		case "model_profile_not_allowed":
			return `Model profile '${failure.modelProfileId}' is not allowed for process '${failure.processId}'${failure.rejections?.length ? `: ${failure.rejections.map((r) => `${r.code} (${r.values.join(", ")}) from ${r.origin}`).join("; ")}` : ""}`;
		case "model_stale":
			return failure.reason ?? "Model status has not been refreshed";
		case "model_unavailable":
			return failure.reason ?? "The selected model is unavailable";
		case "invalid_model_configuration":
			return (
				failure.message ??
				(failure.source === "selection_provenance"
					? "Persisted model selection provenance is invalid"
					: "Persisted model configuration is invalid")
			);
		case "stale_evaluation_snapshot":
			return "Model availability changed repeatedly during evaluation";
	}
}

function processPolicy(snapshot: PolicySnapshot, processId: string): PolicyProcess {
	return (
		snapshot.processesById.get(processId) ?? {
			id: processId,
			requirements: [],
			turnRequirements: {},
			allowedProfileIds: null,
			defaultProfileId: null,
			turnProfileIds: {},
			llmTurnIds: new Set(),
			purposeProfileIdsByTurn: {},
			turnDescriptions: {},
			turnPathTypes: {},
		}
	);
}

export function validateSelection(
	snapshot: PolicySnapshot,
	processId: string,
	selection: DurableModelSelection | null,
	availability?: ProcessModelAvailabilitySnapshot,
	turnId?: string,
): ProcessModelPolicyEvaluation {
	if (!selection)
		return {
			ok: false,
			code: "model_required",
			selection: null,
			...(availability ? { availabilityRevision: availability.revision } : {}),
		};
	const profile = snapshot.profilesById.get(selection.modelProfileId);
	if (!profile)
		return {
			ok: false,
			code: "unknown_model_profile",
			modelProfileId: selection.modelProfileId,
			selection,
			...(availability ? { availabilityRevision: availability.revision } : {}),
		};
	const policy = processPolicy(snapshot, processId);
	const rejections = profileRejections(policy, profile, turnId);
	if (rejections.length)
		return {
			ok: false,
			code: "model_profile_not_allowed",
			modelProfileId: profile.id,
			processId,
			rejections,
			selection,
			...(availability ? { availabilityRevision: availability.revision } : {}),
		};
	if (availability) {
		const status = availability.profiles.find((candidate) => candidate.profileId === profile.id);
		if (!status || status.availability !== "available") {
			const stale = !status || status.availability === "stale";
			return {
				ok: false,
				code: stale ? "model_stale" : "model_unavailable",
				reason: status?.safeReason ?? null,
				selection,
				availabilityRevision: availability.revision,
			};
		}
	}
	return {
		ok: true,
		selection,
		...(availability ? { availabilityRevision: availability.revision } : {}),
	};
}

function candidate(
	modelProfileId: string | null | undefined,
	source:
		| "instance_turn_config"
		| "process_config_turn"
		| "instance_default"
		| "process_config_default"
		| "catalog_default"
		| "scoped_purpose_default"
		| "marked_default"
		| "automatic"
		| "fixed_purpose",
): DurableModelSelection | null {
	const id = trimToNull(modelProfileId);
	return id
		? { modelProfileId: id, provenance: { kind: provenanceKindForSource(source), source } }
		: null;
}

function resolvedDefault(
	snapshot: PolicySnapshot,
	configuration: ValidModelConfiguration,
): DurableModelSelection | null {
	const policy = processPolicy(snapshot, configuration.processId);
	const instanceDefault = candidate(configuration.defaultProfileId, "instance_default");
	if (instanceDefault) return instanceDefault;
	const configured = candidate(policy.defaultProfileId, "process_config_default");
	if (configured) return configured;
	return candidate(snapshot.defaultProfileId, "catalog_default");
}

export function resolveDefault(
	snapshot: PolicySnapshot,
	configuration: ValidModelConfiguration,
	availability?: ProcessModelAvailabilitySnapshot,
): ProcessModelPolicyEvaluation {
	return validateSelection(
		snapshot,
		configuration.processId,
		resolvedDefault(snapshot, configuration),
		availability,
	);
}

function invalidConfiguration(
	configuration: Extract<ModelConfiguration, { kind: "invalid" }>,
): ProcessModelPolicyEvaluation {
	return {
		ok: false,
		code: "invalid_model_configuration",
		source: "configuration",
		selection: null,
		issues: configuration.issues,
	};
}

export function resolveTurn(
	snapshot: PolicySnapshot,
	configuration: ModelConfiguration,
	turnId: string,
	preservePinnedSelection: boolean,
	existingSelection: ExistingTurnSelection,
	override: ModelOverride,
	availability?: ProcessModelAvailabilitySnapshot,
): ProcessModelPolicyEvaluation {
	const policy = processPolicy(snapshot, configuration.processId);
	if (!policy.llmTurnIds.has(turnId)) return { ok: true, selection: null };
	if (configuration.kind === "invalid") return invalidConfiguration(configuration);
	const validate = (selection: DurableModelSelection | null) =>
		validateSelection(snapshot, configuration.processId, selection, availability, turnId);
	// A configured code-defined purpose is authoritative over launch/action overrides.
	const purposeProfileId = policy.purposeProfileIdsByTurn[turnId];
	if (purposeProfileId) return validate(candidate(purposeProfileId, "fixed_purpose"));
	if (existingSelection.kind === "invalid" && existingSelection.turnId === turnId)
		return {
			ok: false,
			code: "invalid_model_configuration",
			source: "selection_provenance",
			selection: null,
			issues: existingSelection.issues,
			...(availability ? { availabilityRevision: availability.revision } : {}),
		};
	if (override.kind === "clear") {
		existingSelection = { kind: "none" };
	}
	if (override.kind === "profile")
		return validate({
			modelProfileId: override.profileId,
			provenance: { kind: "explicit", source: override.source },
		});
	if (
		existingSelection.kind === "selected" &&
		preservePinnedSelection &&
		existingSelection.turnId === turnId &&
		isPinnedModelSelection(existingSelection.selection)
	)
		return validate(existingSelection.selection);
	try {
		const skippedPreferences: SkippedModelPreference[] = [];
		const explain = (result: ProcessModelPolicyEvaluation): ProcessModelPolicyEvaluation => ({
			...result,
			skippedPreferences,
		});
		const preferences = [
			() => candidate(configuration.turnProfileIds.get(turnId), "instance_turn_config"),
			() => candidate(configuration.defaultProfileId, "instance_default"),
			() => candidate(policy.scopedProfileIdForTurn?.(turnId), "scoped_purpose_default"),
			() => candidate(policy.turnProfileIds[turnId], "process_config_turn"),
			() => candidate(policy.defaultProfileId, "process_config_default"),
			() => candidate(snapshot.defaultProfileId, "catalog_default"),
		];
		for (const getPreference of preferences) {
			const preference = getPreference();
			if (!preference) continue;
			const result = validate(preference);
			if (
				!result.ok &&
				result.code === "model_profile_not_allowed" &&
				preference.provenance.source !== "instance_turn_config"
			) {
				skippedPreferences.push({
					profileId: preference.modelProfileId,
					source: preference.provenance.source,
					rejections: result.rejections ?? [],
				});
				continue;
			}
			return explain(result);
		}
		const ranked = rankedProfiles(policy, snapshot.profiles, turnId);
		if (!ranked.profiles.length)
			return {
				ok: false,
				code: "model_required",
				selection: null,
				skippedPreferences,
				...(availability ? { availabilityRevision: availability.revision } : {}),
				requirements: requirementLayers(policy, turnId),
			};
		return {
			...explain(
				validate(candidate(ranked.profiles[0]?.id, ranked.marked ? "marked_default" : "automatic")),
			),
			ranking: {
				kind: ranked.marked ? "marked_defaults" : "cost_id",
				tiedProfileIds: ranked.tiedProfileIds,
			},
		};
	} catch (error) {
		return {
			ok: false,
			code: "invalid_model_configuration",
			source: "configuration",
			selection: null,
			issues: [],
			message: error instanceof Error ? error.message : "Invalid scoped settings",
		};
	}
}

export function recoverPreparation(
	snapshot: PolicySnapshot,
	cause: "availability_transition" | "startup_reconciliation",
	configuration: ModelConfiguration,
	currentStart: TurnStartRecord,
	availability: ProcessModelAvailabilitySnapshot,
): ProcessModelPolicyEvaluation {
	const state = currentStart.state;
	if (
		state.kind !== "preparation_failed" ||
		(state.code !== "model_unavailable" && state.code !== "model_stale") ||
		state.availabilityRevision === undefined ||
		(cause === "availability_transition" && state.availabilityRevision >= availability.revision)
	)
		return {
			ok: false,
			code: "model_unavailable",
			reason: "This start is not eligible for automatic model recovery",
			selection: null,
			availabilityRevision: availability.revision,
		};
	const profileId = trimToNull(state.requestedModelProfileId);
	const provenance = state.modelSelectionProvenance;
	return validateSelection(
		snapshot,
		configuration.processId,
		profileId && provenance ? { modelProfileId: profileId, provenance } : null,
		availability,
		currentStart.turnId,
	);
}
