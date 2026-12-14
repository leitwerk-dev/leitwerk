import * as v from "valibot";
import { trimToNull } from "./string-normalize.js";
import { copiedUnknownRecordSchema, isUnknownRecord } from "./unknown-record.js";

/** @internal */
export interface InstanceTurnConfigInput {
	/** @internal */
	modelProfileId?: string | null;
}

/** @internal */
export type InstanceTurnConfigMap = Record<string, InstanceTurnConfigInput>;

/** @public */
export interface LaunchModelConfigInput {
	/** @internal */
	defaultModelProfileId?: string | null;
	/** @internal */
	turnConfigs?: InstanceTurnConfigMap;
}

/** @internal */
export interface SparseModelConfigPatch {
	/** @internal */
	defaultModelProfileId?: string | null;
	/** @internal */
	turnConfigs?: Record<
		string,
		{
			/** @internal */
			modelProfileId: string | null;
		}
	>;
}

/** @internal */
export interface InstanceTurnConfigsJsonError {
	/** @internal */
	code: "invalid_turn_configs_json";
	/** @internal */
	processId: string;
	/** @internal */
	reason: "invalid_json" | "not_object" | "turn_config_not_object";
	/** @internal */
	turnId?: string;
}

const instanceTurnConfigSchema = v.pipe(
	copiedUnknownRecordSchema,
	v.object({
		modelProfileId: v.optional(v.unknown()),
	}),
);

const strictInstanceTurnConfigsJsonSchema = v.pipe(
	v.string(),
	v.parseJson(),
	copiedUnknownRecordSchema,
	v.record(v.string(), instanceTurnConfigSchema),
);

function normalizeInstanceTurnConfigs(
	turnConfigs: Record<string, { modelProfileId?: unknown }>,
): InstanceTurnConfigMap {
	const next: InstanceTurnConfigMap = {};
	for (const [turnId, turnConfig] of Object.entries(turnConfigs)) {
		const modelProfileId = trimToNull(turnConfig.modelProfileId);
		next[turnId] = modelProfileId ? { modelProfileId } : {};
	}
	return next;
}

function getFirstIssuePathKey(issue: v.BaseIssue<unknown>): string | undefined {
	const pathItem = issue.path?.[0] as { key?: unknown } | undefined;
	return typeof pathItem?.key === "string" ? pathItem.key : undefined;
}

/** @internal */
export function parseStrictInstanceTurnConfigsJson(
	processId: string,
	turnConfigsJson: string | null | undefined,
):
	| {
			/** @internal */
			ok: true;
			/** @internal */
			value: InstanceTurnConfigMap;
	  }
	| {
			/** @internal */
			ok: false;
			/** @internal */
			error: InstanceTurnConfigsJsonError;
	  } {
	if (!turnConfigsJson) return { ok: true, value: {} };
	const result = v.safeParse(strictInstanceTurnConfigsJsonSchema, turnConfigsJson, {
		abortEarly: true,
	});
	if (!result.success) {
		const issue = result.issues[0];
		if (issue?.type === "parse_json") {
			return {
				ok: false,
				error: { code: "invalid_turn_configs_json", processId, reason: "invalid_json" },
			};
		}
		const turnId = issue ? getFirstIssuePathKey(issue) : undefined;
		return {
			ok: false,
			error: {
				code: "invalid_turn_configs_json",
				processId,
				reason: turnId !== undefined ? "turn_config_not_object" : "not_object",
				...(turnId !== undefined ? { turnId } : {}),
			},
		};
	}
	return { ok: true, value: normalizeInstanceTurnConfigs(result.output) };
}

/** @internal */
export function serializeInstanceTurnConfigs(turnConfigs: InstanceTurnConfigMap): string | null {
	const normalizedEntries = Object.entries(turnConfigs)
		.map(([turnId, turnConfig]) => {
			const modelProfileId = trimToNull(turnConfig.modelProfileId);
			return [turnId, modelProfileId ? { modelProfileId } : {}] as const;
		})
		.filter(([, turnConfig]) => Object.keys(turnConfig).length > 0);
	return normalizedEntries.length === 0
		? null
		: JSON.stringify(Object.fromEntries(normalizedEntries));
}

/** @internal */
export function normalizeLaunchModelConfigInput(
	input: LaunchModelConfigInput,
): LaunchModelConfigInput {
	const defaultModelProfileId = trimToNull(input.defaultModelProfileId);
	const nextTurnConfigs: InstanceTurnConfigMap = {};
	for (const [turnId, turnConfig] of Object.entries(input.turnConfigs ?? {})) {
		const modelProfileId = trimToNull(turnConfig.modelProfileId);
		if (modelProfileId) nextTurnConfigs[turnId] = { modelProfileId };
	}
	return { defaultModelProfileId, turnConfigs: nextTurnConfigs };
}

function parseCopiedRecord(
	value: unknown,
	context: string,
): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
	const parsed = v.safeParse(copiedUnknownRecordSchema, value);
	return parsed.success
		? { ok: true, value: parsed.output }
		: { ok: false, error: `${context} must be an object` };
}

function isProfileIdOrNull(value: unknown): value is string | null {
	return value === null || (typeof value === "string" && value.trim().length > 0);
}

/** @internal */
export function parseInstanceTurnConfigMap(
	value: unknown,
	options: { context?: string; allowLegacyAlias?: boolean } = {},
): { ok: true; value: InstanceTurnConfigMap } | { ok: false; error: string } {
	const context = options.context ?? "turnConfigs";
	const record = parseCopiedRecord(value, context);
	if (!record.ok) return record;
	const turnConfigs: InstanceTurnConfigMap = {};
	for (const [turnId, turnConfigValue] of Object.entries(record.value)) {
		const turnConfig = parseCopiedRecord(turnConfigValue, `${context}.${turnId}`);
		if (!turnConfig.ok) return turnConfig;
		const modelProfileId =
			trimToNull(turnConfig.value.modelProfileId) ??
			(options.allowLegacyAlias ? trimToNull(turnConfig.value.model_profile) : null);
		turnConfigs[turnId] = modelProfileId ? { modelProfileId } : {};
	}
	return { ok: true, value: turnConfigs };
}

/** @internal */
export function parseLaunchModelConfigInput(
	value: unknown,
	context = "modelConfig",
): { ok: true; value: LaunchModelConfigInput } | { ok: false; error: string } {
	if (value === undefined || value === null) {
		return { ok: true, value: {} };
	}
	const record = parseCopiedRecord(value, context);
	if (!record.ok) return record;
	const defaultModelProfileId = trimToNull(record.value.defaultModelProfileId);
	if (
		Object.hasOwn(record.value, "defaultModelProfileId") &&
		record.value.defaultModelProfileId !== null &&
		typeof record.value.defaultModelProfileId !== "string"
	) {
		return { ok: false, error: `${context}.defaultModelProfileId must be a string or null` };
	}
	let turnConfigs: InstanceTurnConfigMap | undefined;
	if (record.value.turnConfigs !== undefined) {
		const parsedTurns = parseInstanceTurnConfigMap(record.value.turnConfigs, {
			context: `${context}.turnConfigs`,
			allowLegacyAlias: true,
		});
		if (!parsedTurns.ok) return parsedTurns;
		turnConfigs = parsedTurns.value;
	}
	return {
		ok: true,
		value: normalizeLaunchModelConfigInput({
			...(defaultModelProfileId ? { defaultModelProfileId } : {}),
			...(turnConfigs ? { turnConfigs } : {}),
		}),
	};
}

/** Parse sparse input without dropping explicit clears. @internal */
export function parseSparseModelConfigPatch(
	value: unknown,
): { ok: true; value: SparseModelConfigPatch } | { ok: false; error: string } {
	if (
		!isUnknownRecord(value) ||
		Object.keys(value).some((key) => key !== "defaultModelProfileId" && key !== "turnConfigs")
	) {
		return { ok: false, error: "Expected defaultModelProfileId and/or turnConfigs" };
	}
	const patch: SparseModelConfigPatch = {};
	if (Object.hasOwn(value, "defaultModelProfileId")) {
		if (!isProfileIdOrNull(value.defaultModelProfileId)) {
			return { ok: false, error: "defaultModelProfileId must be a profile ID or null" };
		}
		patch.defaultModelProfileId = value.defaultModelProfileId?.trim() ?? null;
	}
	if (Object.hasOwn(value, "turnConfigs")) {
		if (!isUnknownRecord(value.turnConfigs)) {
			return { ok: false, error: "turnConfigs must be an object" };
		}
		const turnConfigs: NonNullable<SparseModelConfigPatch["turnConfigs"]> = {};
		for (const [id, config] of Object.entries(value.turnConfigs)) {
			if (
				!isUnknownRecord(config) ||
				Object.keys(config).length !== 1 ||
				!isProfileIdOrNull(config.modelProfileId)
			) {
				return {
					ok: false,
					error: `Step '${id}' requires modelProfileId as a profile ID or null`,
				};
			}
			turnConfigs[id] = { modelProfileId: config.modelProfileId?.trim() ?? null };
		}
		patch.turnConfigs = turnConfigs;
	}
	return { ok: true, value: patch };
}
