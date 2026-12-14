import {
	type ProcessInstance,
	parseSparseModelConfigPatch,
	parseStrictInstanceTurnConfigsJson,
	serializeInstanceTurnConfigs,
} from "@leitwerk-dev/domain";
import type { ProcessModelConfigPatch } from "@leitwerk-dev/protocol/http-contracts";
import {
	type ProcessModelAvailabilitySnapshot,
	presentProcessModelPolicyFailure,
	type ServerProcessModelPolicy,
} from "./process-model-policy/index.js";

/** Parse sparse input without dropping explicit clears. @internal */
export function parseProcessModelConfigPatch(value: unknown): ProcessModelConfigPatch {
	const parsed = parseSparseModelConfigPatch(value);
	if (!parsed.ok) throw new Error(parsed.error);
	return parsed.value;
}

/** Shared preview/save validation and sparse merge against the latest persisted settings. @internal */
export function prepareProcessModelConfig(input: {
	process: ProcessInstance;
	patch: ProcessModelConfigPatch;
	policy: ServerProcessModelPolicy;
	availability: ProcessModelAvailabilitySnapshot;
}) {
	const { process, policy, availability } = input;
	const patch = parseProcessModelConfigPatch(input.patch);
	if (process.lifecycleStatus === "completed" || process.lifecycleStatus === "aborted")
		throw new Error("Completed and aborted processes have read-only model settings");
	const parsed = parseStrictInstanceTurnConfigsJson(process.processId, process.turnConfigsJson);
	if (!parsed.ok)
		throw new Error("Saved model configuration is malformed and must be repaired before editing");
	const current = policy.project({ kind: "process_configuration", process, availability });
	const turns = new Map(current.turns.map((turn) => [turn.turnId, turn]));
	const turnConfigs = { ...parsed.value };
	for (const [id, config] of Object.entries(patch.turnConfigs ?? {})) {
		const turn = turns.get(id);
		if (!turn) throw new Error(`Step '${id}' is unknown or does not use a model`);
		if (turn.fixedModelProfileId) throw new Error(`Step '${id}' uses a fixed system model`);
		if (config.modelProfileId === null) delete turnConfigs[id];
		else turnConfigs[id] = { ...turnConfigs[id], modelProfileId: config.modelProfileId };
	}
	const selections = [
		{ id: patch.defaultModelProfileId, target: { kind: "process_default" } as const },
		...Object.entries(patch.turnConfigs ?? {}).map(([turnId, config]) => ({
			id: config.modelProfileId,
			target: { kind: "turn", turnId } as const,
		})),
	];
	for (const { id, target } of selections) {
		if (!id) continue;
		const validation = policy.evaluate({
			kind: "runtime_selection",
			target,
			processId: process.processId,
			availability,
			selection: {
				modelProfileId: id,
				provenance: { kind: "explicit", source: "instance_default" },
			},
		});
		if (!validation.ok) throw new Error(presentProcessModelPolicyFailure(validation));
	}
	const settings = {
		defaultModelProfileId: Object.hasOwn(patch, "defaultModelProfileId")
			? (patch.defaultModelProfileId ?? null)
			: process.defaultModelProfileId,
		turnConfigsJson: Object.hasOwn(patch, "turnConfigs")
			? serializeInstanceTurnConfigs(turnConfigs)
			: process.turnConfigsJson,
	};
	const candidate = { ...process, ...settings };
	return {
		settings,
		modelConfiguration: policy.project({
			kind: "process_configuration",
			process: candidate,
			availability,
		}),
	};
}
