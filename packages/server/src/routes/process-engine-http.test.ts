import { createTestProcessInstance } from "@leitwerk-dev/extension-runtime/testing";
import { describe, expect, it } from "vitest";
import type { EngineFailure } from "../process-engine/types.js";
import { mapEngineFailure } from "./process-engine-http.js";

function makeFailure<T>(overrides: Partial<EngineFailure<T>> = {}): EngineFailure<T> {
	return {
		ok: false,
		code: "invalid_transition",
		message: "Operation failed",
		...overrides,
	} as EngineFailure<T>;
}

describe("mapEngineFailure", () => {
	it("maps process_not_found to 404", () => {
		expect(
			mapEngineFailure(
				makeFailure({
					code: "process_not_found",
					message: "Process not found",
				}),
				"steer",
			),
		).toEqual({
			status: 404,
			body: { error: "Process not found" },
		});
	});

	it("maps new-turn transfer reservations to a retryable conflict", () => {
		expect(
			mapEngineFailure(
				makeFailure({
					code: "session_transfer_in_progress",
					message: "A local session transfer is waiting for a stable process snapshot",
				}),
				"retry",
			),
		).toEqual({
			status: 409,
			body: {
				error: "A local session transfer is waiting for a stable process snapshot",
				code: "session_transfer_in_progress",
			},
		});
	});

	it("preserves the steer route's code-only 400 behavior", () => {
		const result = mapEngineFailure(
			makeFailure({
				code: "invalid_transition",
				message: "Steering failed",
			}),
			"steer",
		);

		expect(result).toEqual({
			status: 400,
			body: { error: "Steering failed", code: "invalid_transition" },
		});
	});

	it("maps internal engine failures to sanitized 500 responses", () => {
		const result = mapEngineFailure(
			makeFailure({
				code: "record_failed",
				message:
					"SQLITE_BUSY: database unavailable at /private/tmp/leitwerk.sqlite\n    at Database.prepare (/repo/internal.js:10:5)",
				stage: "pre_commit",
			}),
			"retry",
		);

		expect(result.status).toBe(500);
		expect(result.body).toMatchObject({
			code: "record_failed",
			error: "Process operation failed during durable recording",
		});
		const serialized = JSON.stringify(result.body);
		expect(serialized).not.toContain("SQLITE_BUSY");
		expect(serialized).not.toContain("/private/tmp/leitwerk.sqlite");
		expect(serialized).not.toContain("Database.prepare");
	});

	it("uses the direct engine code for default abort 400 responses", () => {
		const result = mapEngineFailure(
			makeFailure({
				code: "invalid_transition",
				message: "Transition rejected",
			}),
			"abort",
		);

		expect(result).toEqual({
			status: 400,
			body: { error: "Transition rejected", code: "invalid_transition" },
		});
	});

	it.each([
		["abort", "Process was aborted, but the worker could not be stopped cleanly"],
		["abort-turn", "Turn abort request was recorded, but the worker could not be signaled"],
		["retry", "Process was reactivated, but the worker could not be started cleanly"],
		["continue", "Process was reactivated, but the worker could not be started cleanly"],
	] as const)("returns the committed process and a safe message if %s fails to reconcile", (variant, error) => {
		const process = createTestProcessInstance({ id: "agt_reconcile" });
		const failure = makeFailure({
			code: "worker_reconcile_failed",
			message: "internal worker detail",
			process,
		});
		expect(mapEngineFailure(failure, variant)).toEqual({ status: 503, body: { error, process } });
	});
});
