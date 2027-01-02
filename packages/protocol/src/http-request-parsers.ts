import {
	type LaunchModelConfigInput,
	normalizeActor,
	normalizeLaunchModelConfigInput,
	PROCESS_LIFECYCLE_STATUSES,
	PROCESS_SELECTED_TURN_MODEL_SOURCES,
	parseLaunchModelConfigInput,
	trimToNull,
} from "@leitwerk-dev/domain";
import * as v from "valibot";
import type { LauncherModelConfigDefaults, ScheduleMode } from "./http-contracts.js";
import {
	err,
	nullableStringSchema,
	ok,
	optionalNullableStringSchema,
	type ParseResult,
	parseLiteral,
	parseSchema,
	unknownRecordSchema,
} from "./protocol.js";

/** @internal */
export type ParsedLauncherRequestBody = {
	title: string | null;
	titleProvided: boolean;
	launcherInput: Record<string, unknown>;
	launcherInputProvided: boolean;
	skillIds?: string[];
	modelConfig: LauncherModelConfigDefaults;
	modelConfigProvided: boolean;
	schedule: ParsedScheduleRequest;
	scheduleProvided: boolean;
};

/** @internal */
export type ParsedActionRequestBody = {
	input: Record<string, unknown>;
	inputProvided: boolean;
	nextTurnModelProfileId?: string | null;
	nextTurnModelProfileIdProvided: boolean;
	schedule: ParsedScheduleRequest;
	scheduleProvided: boolean;
};

const SCHEDULE_MODES = ["now", "once", "cron"] as const;
const launcherStructuredBodySchema = v.strictObject({
	title: v.optional(nullableStringSchema),
	launcherInput: v.optional(unknownRecordSchema),
	skillIds: v.optional(v.array(v.string())),
	modelConfig: v.optional(v.unknown()),
	schedule: v.optional(v.unknown()),
});
const actionStructuredBodySchema = v.strictObject({
	input: v.optional(unknownRecordSchema),
	nextTurnModelProfileId: optionalNullableStringSchema,
	schedule: v.optional(v.unknown()),
});
// Read and write the same durable representation. Missing fields on older rows
// take their defaults here. Request validation has separate presence semantics.
const storedString = v.nullish(v.string(), null);
const storedLabel = v.pipe(
	storedString,
	v.transform((value) => trimToNull(value)),
);
const storedMetadata = v.pipe(
	v.nullish(unknownRecordSchema, null),
	v.transform((value) => value && { ...value }),
);
const storedInput = v.pipe(
	v.nullish(unknownRecordSchema, () => ({})),
	v.transform((value) => ({ ...value })),
);
const storedActor = v.pipe(
	v.nullish(unknownRecordSchema, null),
	v.transform((value) => normalizeActor(value)),
);
const storedTurnConfig = v.pipe(unknownRecordSchema, v.object({ modelProfileId: storedString }));
const storedModelConfig = v.pipe(
	v.nullish(
		v.pipe(
			unknownRecordSchema,
			v.object({
				defaultModelProfileId: storedString,
				turnConfigs: v.nullish(
					v.pipe(unknownRecordSchema, v.record(v.string(), storedTurnConfig)),
					() => ({}),
				),
			}),
		),
		() => ({}),
	),
	v.transform((config) => {
		const normalized = normalizeLaunchModelConfigInput(config);
		return {
			defaultModelProfileId: normalized.defaultModelProfileId ?? null,
			turnConfigs: normalized.turnConfigs ?? {},
		};
	}),
);
const futureLaunchPayloadSchema = v.pipe(
	v.object({
		/** @internal */
		launcherInput: storedInput,
		/** @internal */
		modelConfig: storedModelConfig,
		/** @internal */
		actor: storedActor,
		/** Keep field order stable when deriving legacy selections from revisions. @internal */
		selectedSkillIds: v.optional(v.array(v.string()), () => undefined),
		/** @internal */
		resourceSelections: v.optional(
			v.array(
				v.object({
					/** @internal */
					skillId: v.string(),
					/** @internal */
					revisionId: v.string(),
				}),
			),
			() => [],
		),
		/** @internal */
		launchPlan: v.object({
			/** @internal */
			launcherId: v.string(),
			/** @internal */
			processId: v.string(),
			/** @internal */
			handoffDedupKey: storedLabel,
			/** @internal */
			processInput: v.object({
				/** @internal */
				processId: v.string(),
				/** @internal */
				selectedTurnId: storedString,
				/** @internal */
				lifecycleStatus: v.picklist(PROCESS_LIFECYCLE_STATUSES),
				/** @internal */
				title: storedString,
				/** @internal */
				externalId: storedString,
				/** @internal */
				externalUrl: storedString,
				/** @internal */
				metadata: storedMetadata,
				/** @internal */
				defaultModelProfileId: storedString,
				/** @internal */
				turnConfigsJson: storedString,
				/** @internal */
				selectedTurnModelProfileId: storedString,
				/** @internal */
				selectedTurnModelKind: v.nullish(v.picklist(["explicit", "inherited"]), null),
				/** @internal */
				selectedTurnModelSource: v.nullish(v.picklist(PROCESS_SELECTED_TURN_MODEL_SOURCES), null),
				/** @internal */
				paramsJson: storedString,
				/** @internal */
				stateJson: storedString,
			}),
			/** @internal */
			titleSourceFields: v.nullish(
				v.array(
					v.object({
						/** @internal */
						label: v.string(),
						/** @internal */
						value: v.string(),
					}),
				),
				() => [],
			),
			/** @internal */
			projectInputs: v.nullish(
				v.array(
					v.object({
						/** @internal */
						key: v.string(),
						/** @internal */
						repoLocator: v.string(),
						/** @internal */
						baseBranch: v.string(),
						/** @internal */
						workBranch: storedString,
						/** @internal */
						externalId: storedString,
						/** @internal */
						externalUrl: storedString,
						/** @internal */
						metadata: storedMetadata,
					}),
				),
				() => [],
			),
			/** @internal */
			startTurnId: storedString,
		}),
	}),
	v.transform((payload) => ({
		...payload,
		selectedSkillIds:
			payload.selectedSkillIds ?? payload.resourceSelections.map(({ skillId }) => skillId),
	})),
);
const futureActionPayloadSchema = v.object({
	/** @internal */
	input: storedInput,
	/** @internal */
	nextTurnModelProfileId: storedLabel,
	/** @internal */
	actionLabel: storedLabel,
	/** @internal */
	actor: storedActor,
});

/** @internal */
export type ParsedScheduleRequest =
	| {
			/** @internal */
			mode: "now";
	  }
	| {
			/** @internal */
			mode: "once";
			/** @internal */
			runAt: string;
	  }
	| {
			/** @internal */
			mode: "cron";
			/** @internal */
			cronExpression: string;
	  };
/** @internal */
type ValidatedScheduleRequest =
	| {
			/** @internal */
			mode: "now";
			/** @internal */
			nextRunAt: null;
			/** @internal */
			cronExpression: null;
	  }
	| {
			/** @internal */
			mode: "once";
			/** @internal */
			nextRunAt: string;
			/** @internal */
			cronExpression: null;
	  }
	| {
			/** @internal */
			mode: "cron";
			/** @internal */
			nextRunAt: string;
			/** @internal */
			cronExpression: string;
	  };

/** @internal */
export type FutureLaunchPayload = v.InferOutput<typeof futureLaunchPayloadSchema>;
/** @internal */
export type FutureActionPayload = v.InferOutput<typeof futureActionPayloadSchema>;

function parseJsonPayload(payloadJson: string, context: string): ParseResult<unknown> {
	try {
		return ok(JSON.parse(payloadJson));
	} catch {
		return err(`${context} must be valid JSON`);
	}
}

function parseRecord(value: unknown, context: string): ParseResult<Record<string, unknown>> {
	return parseSchema(unknownRecordSchema, value, context);
}

/** @internal */
export function parseScheduleRequestInput(value: unknown): ParseResult<ParsedScheduleRequest> {
	if (value === undefined || value === null) {
		return ok({ mode: "now" });
	}
	const record = parseRecord(value, "schedule");
	if (!record.ok) {
		return record;
	}
	const mode = parseLiteral(record.value.mode ?? "now", SCHEDULE_MODES, "schedule.mode");
	if (!mode.ok || mode.value === "now") {
		return mode.ok ? ok({ mode: "now" }) : mode;
	}
	if (mode.value === "once") {
		const runAt = typeof record.value.runAt === "string" ? record.value.runAt : null;
		return runAt && !Number.isNaN(Date.parse(runAt))
			? ok({ mode: "once", runAt: new Date(runAt).toISOString() })
			: err("runAt must be a valid ISO datetime");
	}
	const cronExpression = trimToNull(record.value.cronExpression);
	return cronExpression
		? ok({ mode: "cron", cronExpression })
		: err("cronExpression is required for cron schedules");
}

/** @internal */
export function validateScheduleRequestInput(
	schedule: ParsedScheduleRequest,
	allowedModes: readonly ScheduleMode[],
	options: {
		/** @internal */
		now?: () => Date;
		/** @internal */
		resolveCronNextRunAt?: (expression: string, now: Date) => string;
	} = {},
): ParseResult<ValidatedScheduleRequest> {
	if (!allowedModes.includes(schedule.mode)) {
		return err(`Unsupported schedule mode '${schedule.mode}'`);
	}
	if (schedule.mode === "now") {
		return ok({ mode: "now", nextRunAt: null, cronExpression: null });
	}
	const now = options.now ?? (() => new Date());
	if (schedule.mode === "once") {
		const runAt = new Date(schedule.runAt);
		return Number.isNaN(runAt.getTime())
			? err("runAt must be a valid ISO datetime")
			: runAt.getTime() <= now().getTime()
				? err("Scheduled time must be in the future")
				: ok({ mode: "once", nextRunAt: runAt.toISOString(), cronExpression: null });
	}
	if (!options.resolveCronNextRunAt) {
		return err("resolveCronNextRunAt is required for cron schedules");
	}
	try {
		return ok({
			mode: "cron",
			nextRunAt: options.resolveCronNextRunAt(schedule.cronExpression, now()),
			cronExpression: schedule.cronExpression,
		});
	} catch (error) {
		return err(error instanceof Error ? error.message : "Invalid cron expression");
	}
}

/** @internal */
export function parseLauncherInputJson(
	launcherInputJson: string | null | undefined,
	context = "launcherInputJson",
): ParseResult<Record<string, unknown>> {
	if (launcherInputJson === undefined || launcherInputJson === null) {
		return ok({});
	}
	const parsed = parseJsonPayload(launcherInputJson, context);
	return parsed.ok ? parseRecord(parsed.value, context) : parsed;
}

/** @internal */
export function parseLauncherModelConfigInput(
	value: unknown,
	context = "modelConfig",
): ParseResult<LaunchModelConfigInput> {
	return parseLaunchModelConfigInput(value, context);
}

function hasInlineScheduleFields(object: Record<string, unknown>): boolean {
	return (
		Object.hasOwn(object, "mode") ||
		Object.hasOwn(object, "runAt") ||
		Object.hasOwn(object, "cronExpression")
	);
}

/** @internal */
export function parseLauncherRequestBody(value: unknown): ParseResult<ParsedLauncherRequestBody> {
	if (value === undefined || value === null) {
		return ok({
			title: null,
			titleProvided: false,
			launcherInput: {},
			launcherInputProvided: false,
			modelConfig: {},
			modelConfigProvided: false,
			schedule: { mode: "now" },
			scheduleProvided: false,
		});
	}
	const record = parseRecord(value, "launcher request body");
	if (!record.ok) {
		return record;
	}
	if (
		Object.hasOwn(record.value, "title") ||
		record.value.launcherInput !== undefined ||
		record.value.skillIds !== undefined ||
		record.value.modelConfig !== undefined ||
		record.value.schedule !== undefined
	) {
		if (
			Object.keys(record.value).some(
				(key) => !Object.hasOwn(launcherStructuredBodySchema.entries, key),
			)
		) {
			return err(
				"launcher request body must use { title, launcherInput, skillIds, modelConfig, schedule }",
			);
		}
		const parsed = parseSchema(launcherStructuredBodySchema, value, "launcher request body");
		if (!parsed.ok) {
			return parsed;
		}
		const modelConfig = parseLauncherModelConfigInput(parsed.value.modelConfig);
		if (!modelConfig.ok) {
			return modelConfig;
		}
		const schedule = parseScheduleRequestInput(parsed.value.schedule);
		if (!schedule.ok) {
			return schedule;
		}
		const skillIds = parsed.value.skillIds ?? [];
		if (new Set(skillIds).size !== skillIds.length) {
			return err("skillIds must not contain duplicates");
		}
		return ok({
			title: parsed.value.title ?? null,
			titleProvided: Object.hasOwn(record.value, "title"),
			launcherInput: parsed.value.launcherInput ?? {},
			launcherInputProvided: Object.hasOwn(record.value, "launcherInput"),
			...(Object.hasOwn(record.value, "skillIds") ? { skillIds: [...skillIds] } : {}),
			modelConfig: modelConfig.value,
			modelConfigProvided: Object.hasOwn(record.value, "modelConfig"),
			schedule: schedule.value,
			scheduleProvided: Object.hasOwn(record.value, "schedule"),
		});
	}
	const modelConfig = parseLauncherModelConfigInput(record.value, "modelConfig");
	if (!modelConfig.ok) {
		return modelConfig;
	}
	const schedule = parseScheduleRequestInput(record.value);
	if (!schedule.ok) {
		return schedule;
	}
	return ok({
		title: null,
		titleProvided: false,
		launcherInput: record.value,
		launcherInputProvided: true,
		modelConfig: modelConfig.value,
		modelConfigProvided: true,
		schedule: schedule.value,
		scheduleProvided: hasInlineScheduleFields(record.value),
	});
}

/** @internal */
export function parseActionRequestBody(value: unknown): ParseResult<ParsedActionRequestBody> {
	if (value === undefined || value === null) {
		return ok({
			input: {},
			inputProvided: false,
			nextTurnModelProfileIdProvided: false,
			schedule: { mode: "now" },
			scheduleProvided: false,
		});
	}
	const record = parseRecord(value, "action request body");
	if (!record.ok) {
		return record;
	}
	const nextTurnModelProfileIdProvided = Object.hasOwn(record.value, "nextTurnModelProfileId");
	if (
		record.value.input !== undefined ||
		nextTurnModelProfileIdProvided ||
		record.value.schedule !== undefined
	) {
		if (
			Object.keys(record.value).some(
				(key) => !Object.hasOwn(actionStructuredBodySchema.entries, key),
			)
		) {
			return err("action request body must use { input, nextTurnModelProfileId }");
		}
		const parsed = parseSchema(actionStructuredBodySchema, value, "action request body");
		if (!parsed.ok) {
			return parsed;
		}
		const schedule = parseScheduleRequestInput(parsed.value.schedule);
		if (!schedule.ok) {
			return schedule;
		}
		return ok({
			input: parsed.value.input ?? {},
			inputProvided: Object.hasOwn(record.value, "input"),
			nextTurnModelProfileIdProvided,
			schedule: schedule.value,
			scheduleProvided: Object.hasOwn(record.value, "schedule"),
			...(nextTurnModelProfileIdProvided
				? { nextTurnModelProfileId: parsed.value.nextTurnModelProfileId ?? null }
				: {}),
		});
	}
	const schedule = parseScheduleRequestInput(record.value);
	if (!schedule.ok) {
		return schedule;
	}
	return ok({
		input: record.value,
		inputProvided: true,
		nextTurnModelProfileIdProvided,
		schedule: schedule.value,
		scheduleProvided: hasInlineScheduleFields(record.value),
	});
}

/** @internal */
export function serializeFutureLaunchPayload(payload: unknown): string {
	return JSON.stringify(v.parse(futureLaunchPayloadSchema, payload));
}

/** @internal */
export function parseFutureLaunchPayloadObject(
	value: unknown,
	context = "Scheduled launch payload",
): ParseResult<FutureLaunchPayload> {
	return parseSchema(futureLaunchPayloadSchema, value, context);
}

/** @internal */
export function parseFutureLaunchPayloadJson(
	payloadJson: string,
): ParseResult<FutureLaunchPayload> {
	const parsed = parseJsonPayload(payloadJson, "Scheduled launch payload");
	return parsed.ok ? parseFutureLaunchPayloadObject(parsed.value) : parsed;
}

/** @internal */
export function serializeFutureActionPayload(payload: unknown): string {
	return JSON.stringify(v.parse(futureActionPayloadSchema, payload));
}

/** @internal */
export function parseFutureActionPayloadObject(
	value: unknown,
	context = "Scheduled action payload",
): ParseResult<FutureActionPayload> {
	return parseSchema(futureActionPayloadSchema, value, context);
}

/** @internal */
export function parseFutureActionPayloadJson(
	payloadJson: string,
): ParseResult<FutureActionPayload> {
	const parsed = parseJsonPayload(payloadJson, "Scheduled action payload");
	return parsed.ok ? parseFutureActionPayloadObject(parsed.value) : parsed;
}
