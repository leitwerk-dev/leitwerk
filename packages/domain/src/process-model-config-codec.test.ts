import { assert, describe, expect, it } from "vitest";
import {
	normalizeLaunchModelConfigInput,
	parseLaunchModelConfigInput,
	parseSparseModelConfigPatch,
	parseStrictInstanceTurnConfigsJson,
	serializeInstanceTurnConfigs,
} from "./process-model-config.js";

describe("process model configuration codecs", () => {
	it.each([
		"turn.with.dot",
		"",
	])("reports turn id %j when its config is not an object", (turnId) => {
		expect(
			parseStrictInstanceTurnConfigsJson("test_process", JSON.stringify({ [turnId]: [] })),
		).toEqual({
			ok: false,
			error: {
				code: "invalid_turn_configs_json",
				processId: "test_process",
				reason: "turn_config_not_object",
				turnId,
			},
		});
	});

	it("normalizes and serializes model configuration input", () => {
		const normalized = normalizeLaunchModelConfigInput({
			defaultModelProfileId: " first ",
			turnConfigs: { run: { modelProfileId: " second " }, empty: { modelProfileId: " " } },
		});
		expect(normalized).toEqual({
			defaultModelProfileId: "first",
			turnConfigs: { run: { modelProfileId: "second" } },
		});
		const serialized = serializeInstanceTurnConfigs(normalized.turnConfigs ?? {});
		assert(typeof serialized === "string", "Non-empty turn configuration must serialize to JSON");
		expect(JSON.parse(serialized)).toEqual({ run: { modelProfileId: "second" } });
	});

	it("parses launch model configuration input including model_profile aliases", () => {
		expect(
			parseLaunchModelConfigInput({
				defaultModelProfileId: " fast ",
				turnConfigs: {
					plan: { modelProfileId: " deep " },
					review: { model_profile: " balanced " },
					ignored: { modelProfileId: " " },
				},
			}),
		).toEqual({
			ok: true,
			value: {
				defaultModelProfileId: "fast",
				turnConfigs: {
					plan: { modelProfileId: "deep" },
					review: { modelProfileId: "balanced" },
				},
			},
		});

		expect(parseLaunchModelConfigInput({ defaultModelProfileId: 123 })).toEqual({
			ok: false,
			error: "modelConfig.defaultModelProfileId must be a string or null",
		});
		expect(parseLaunchModelConfigInput({ turnConfigs: { run: "bad" } })).toEqual({
			ok: false,
			error: "modelConfig.turnConfigs.run must be an object",
		});
	});

	it("parses sparse model config patches preserving explicit clears", () => {
		expect(
			parseSparseModelConfigPatch({
				defaultModelProfileId: null,
				turnConfigs: { run: { modelProfileId: " second " }, clear: { modelProfileId: null } },
			}),
		).toEqual({
			ok: true,
			value: {
				defaultModelProfileId: null,
				turnConfigs: {
					run: { modelProfileId: "second" },
					clear: { modelProfileId: null },
				},
			},
		});

		for (const invalid of [
			null,
			[],
			{ defaultModelProfileId: " " },
			{ turnConfigs: { run: null } },
			{ turnConfigs: { run: { modelProfileId: 5 } } },
			{ turnConfigs: { run: { modelProfileId: "ok", extra: 1 } } },
			{ other: "first" },
		]) {
			expect(parseSparseModelConfigPatch(invalid)).toMatchObject({ ok: false });
		}
	});
});
