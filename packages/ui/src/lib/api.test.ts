import { afterEach, describe, expect, it, vi } from "vitest";
import {
	ApiResponseError,
	deleteFutureExecution,
	evaluateLauncherDraft,
	fetchAuthMeWithRetry,
	fetchFutureExecution,
	fetchSkills,
	launchLauncher,
	logout,
	postProcessAction,
	postProcessRetry,
	postProcessTurnContinue,
	registerSkill,
	submitQuestionAnswers,
	updateScheduledAction,
	updateScheduledLaunch,
} from "./api.js";

const CONFIG_KEY = Symbol.for("leitwerk.uiRuntimeTransportConfig");
type GlobalWithConfig = typeof globalThis & {
	[CONFIG_KEY]?: { fetchImpl: typeof fetch };
};

afterEach(() => {
	delete (globalThis as GlobalWithConfig)[CONFIG_KEY];
});

describe("fetchAuthMeWithRetry", () => {
	it("recovers from temporary proxy failures", async () => {
		const fetchImpl = vi
			.fn()
			.mockResolvedValueOnce(new Response(null, { status: 502 }))
			.mockResolvedValueOnce(new Response(null, { status: 503 }))
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						authEnabled: false,
						actor: { id: "admin", kind: "user", provider: null },
					}),
					{
						status: 200,
						headers: { "content-type": "application/json" },
					},
				),
			);
		(globalThis as GlobalWithConfig)[CONFIG_KEY] = {
			fetchImpl: fetchImpl as unknown as typeof fetch,
		};
		const retries: number[] = [];

		const result = await fetchAuthMeWithRetry({
			maxAttempts: 3,
			sleep: async () => {},
			onRetry: (_error, attempt) => retries.push(attempt),
		});

		expect(result.actor?.id).toBe("admin");
		expect(retries).toEqual([1, 2]);
	});

	it("does not retry non-transient HTTP failures", async () => {
		const fetchImpl = vi.fn(async () => new Response(null, { status: 500 }));
		(globalThis as GlobalWithConfig)[CONFIG_KEY] = {
			fetchImpl: fetchImpl as unknown as typeof fetch,
		};

		await expect(
			fetchAuthMeWithRetry({ maxAttempts: 3, sleep: async () => {} }),
		).rejects.toMatchObject({ status: 500 });
		expect(fetchImpl).toHaveBeenCalledTimes(1);
	});
});

it("retains the response status when a scheduled launch is missing from a successful response", async () => {
	const fetchImpl = vi
		.fn()
		.mockResolvedValueOnce(Response.json({ futureExecution: null }, { status: 201 }))
		.mockResolvedValueOnce(Response.json({}, { status: 202 }));
	(globalThis as GlobalWithConfig)[CONFIG_KEY] = { fetchImpl };
	const schedule = { mode: "once", runAt: "2030-01-01T10:00:00Z" } as const;
	await expect(launchLauncher("plan", null, {}, {}, schedule)).resolves.toMatchObject({
		kind: "failure",
		status: 201,
	});
	await expect(updateScheduledLaunch("future", null, {}, {}, schedule)).resolves.toEqual({
		kind: "failure",
		status: 202,
		error: "Couldn't update this scheduled launch: 202",
	});
});

it("returns the committed object and its warning across launch and schedule changes", async () => {
	const warning = "Saved. Live updates may be incomplete.";
	const process = { id: "proc" };
	const futureExecution = { id: "scheduled" };
	const scheduledAction = { id: "action" };
	const responses = [
		{ kind: "scheduled", futureExecution },
		{ process },
		{ kind: "scheduled", scheduledAction },
		{ process },
		{ ok: true },
	];
	const fetchImpl = vi.fn(async () =>
		Response.json({ ...responses.shift(), error: warning, code: "broadcast_failed" }),
	);
	(globalThis as GlobalWithConfig)[CONFIG_KEY] = { fetchImpl: fetchImpl as typeof fetch };
	const schedule = { mode: "once", runAt: "2030-01-01T10:00:00Z" } as const;
	await expect(launchLauncher("plan", null, {}, {}, schedule)).resolves.toEqual({
		kind: "scheduled",
		futureExecution,
		warning,
	});
	await expect(updateScheduledLaunch("future", null, {}, {}, { mode: "now" })).resolves.toEqual({
		kind: "success",
		process,
		projects: [],
		warning,
	});
	await expect(postProcessAction("proc", "approve", {}, { schedule })).resolves.toEqual({
		kind: "scheduled",
		scheduledAction,
		warning,
	});
	await expect(updateScheduledAction("action", {}, { schedule: { mode: "now" } })).resolves.toEqual(
		{ kind: "success", warning },
	);
	await expect(deleteFutureExecution("future")).resolves.toBe(warning);
});

describe("logout", () => {
	it("posts to the logout endpoint", async () => {
		const fetchImpl = vi.fn(
			async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
		);
		(globalThis as GlobalWithConfig)[CONFIG_KEY] = {
			fetchImpl: fetchImpl as unknown as typeof fetch,
		};

		await logout();

		expect(fetchImpl).toHaveBeenCalledWith("/auth/logout", { method: "POST" });
	});

	it("preserves logout failures", async () => {
		const fetchImpl = vi.fn(async () => new Response(null, { status: 503 }));
		(globalThis as GlobalWithConfig)[CONFIG_KEY] = {
			fetchImpl: fetchImpl as unknown as typeof fetch,
		};

		await expect(logout()).rejects.toMatchObject({ status: 503 });
	});
});

describe("recovery mutations", () => {
	it.each([
		undefined,
		null,
		"profile",
	])("serializes model selection %s and accepts an empty success", async (model) => {
		const fetchImpl = vi.fn(async () => new Response(null, { status: 204 }));
		(globalThis as GlobalWithConfig)[CONFIG_KEY] = { fetchImpl };
		await expect(
			postProcessTurnContinue("process/id", "turn/id", undefined, model),
		).resolves.toBeUndefined();
		expect(fetchImpl).toHaveBeenCalledWith(
			"/api/processes/process%2Fid/turn-records/turn%2Fid/continue",
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: model === undefined ? "{}" : JSON.stringify({ nextTurnModelProfileId: model }),
			},
		);
	});

	it.each([
		['{"error":"Cannot continue"}', "Cannot continue"],
		['{"message":"Turn changed"}', "Turn changed"],
		["not json", "Couldn't continue this failed turn: 409"],
	])("preserves mutation errors from %s", async (body, message) => {
		(globalThis as GlobalWithConfig)[CONFIG_KEY] = {
			fetchImpl: async () => new Response(body, { status: 409 }),
		};
		await expect(postProcessTurnContinue("process", "turn")).rejects.toThrow(message);
	});
});

describe("API errors", () => {
	it.each([
		[() => fetchSkills(), "Couldn't load the skill catalog"],
		[() => postProcessRetry("process"), "Couldn't retry this process"],
	] as const)("preserves status-only errors for %s", async (request, message) => {
		(globalThis as GlobalWithConfig)[CONFIG_KEY] = {
			fetchImpl: async () => new Response('{"error":"server detail"}', { status: 503 }),
		};
		await expect(request()).rejects.toThrow(`${message}: 503`);
	});

	it.each(["null", "[]", "not json"])("rejects malformed JSON objects: %s", async (body) => {
		(globalThis as GlobalWithConfig)[CONFIG_KEY] = {
			fetchImpl: async () => new Response(body),
		};
		await expect(fetchSkills()).rejects.toThrow(
			"Malformed skill catalog response: response body must be a JSON object",
		);
	});

	it("preserves a skill registration conflict from the server", async () => {
		const fetchImpl = vi.fn(
			async () =>
				new Response(JSON.stringify({ error: "Skill 'review' has conflicting candidates" }), {
					status: 409,
				}),
		);
		(globalThis as GlobalWithConfig)[CONFIG_KEY] = {
			fetchImpl: fetchImpl as unknown as typeof fetch,
		};

		await expect(registerSkill("shared", "review")).rejects.toThrow(
			"Skill 'review' has conflicting candidates",
		);
	});

	it("preserves a question-submission error from the server", async () => {
		const fetchImpl = vi.fn(
			async () =>
				new Response(JSON.stringify({ message: "Question request is no longer active" }), {
					status: 409,
				}),
		);
		(globalThis as GlobalWithConfig)[CONFIG_KEY] = {
			fetchImpl: fetchImpl as unknown as typeof fetch,
		};

		await expect(
			submitQuestionAnswers({ instanceId: "agt_1", requestId: "qst_1", draft: [] }),
		).rejects.toMatchObject({ message: "Question request is no longer active", status: 409 });
	});

	it("preserves a non-success HTTP status on the thrown error", async () => {
		const fetchImpl = vi.fn(async () => new Response(null, { status: 404 }));
		(globalThis as GlobalWithConfig)[CONFIG_KEY] = {
			fetchImpl: fetchImpl as unknown as typeof fetch,
		};

		const error = await fetchFutureExecution("fut_missing").catch((reason: unknown) => reason);

		expect(error).toBeInstanceOf(ApiResponseError);
		expect(error).toMatchObject({ status: 404 });
	});
});

describe("evaluateLauncherDraft", () => {
	const request = {
		title: null,
		launcherInput: { prompt: "Draft" },
		modelConfig: {},
		schedule: { mode: "now" as const },
		skillIds: [],
	};
	it("passes schedule context separately from launch inputs", async () => {
		const fetchImpl = vi.fn(async () => Response.json({ errors: [], preview: null }));
		(globalThis as GlobalWithConfig)[CONFIG_KEY] = { fetchImpl: fetchImpl as typeof fetch };
		await evaluateLauncherDraft("test", { ...request, futureExecutionId: "schedule/id" });
		expect(fetchImpl).toHaveBeenCalledWith(
			"/api/launchers/test/draft?futureExecutionId=schedule%2Fid",
			expect.objectContaining({ method: "POST", body: JSON.stringify(request) }),
		);
	});
	it.each([200, 400])("preserves structured validation errors from HTTP %s", async (status) => {
		const errors = [{ code: "required", fieldId: "repo", message: "Choose a repository" }];
		const fetchImpl = vi.fn(async () => Response.json({ errors, preview: null }, { status }));
		(globalThis as GlobalWithConfig)[CONFIG_KEY] = { fetchImpl: fetchImpl as typeof fetch };
		const controller = new AbortController();
		await expect(
			evaluateLauncherDraft("test/launcher", request, controller.signal),
		).resolves.toEqual({ errors, preview: null });
		expect(fetchImpl).toHaveBeenCalledWith(
			"/api/launchers/test%2Flauncher/draft",
			expect.objectContaining({
				method: "POST",
				body: JSON.stringify(request),
				signal: controller.signal,
			}),
		);
	});
	it.each([
		{ status: 503, body: { error: "Validation unavailable" } },
		{ status: 200, body: {} },
		{ status: 200, body: { errors: [{}], preview: null } },
		{ status: 200, body: { errors: [], preview: {} } },
	])("rejects unavailable or malformed validation results: $status $body", async ({
		status,
		body,
	}) => {
		const fetchImpl = vi.fn(async () => Response.json(body, { status }));
		(globalThis as GlobalWithConfig)[CONFIG_KEY] = { fetchImpl: fetchImpl as typeof fetch };
		await expect(evaluateLauncherDraft("test", request)).rejects.toThrow();
	});
});
