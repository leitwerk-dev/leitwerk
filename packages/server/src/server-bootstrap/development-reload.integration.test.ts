import { request } from "node:http";
import cookie from "@fastify/cookie";
import websocket from "@fastify/websocket";
import { buildExtensionCatalogFromModules } from "@leitwerk-dev/extension-runtime/testing";
import { emptyPollResult } from "@leitwerk-dev/process-sdk";
import { createPersistentIntegrationFixture } from "@leitwerk-dev/test-support/integration";
import Fastify from "fastify";
import { expect, it, vi } from "vitest";
import { createAuthService } from "../auth/auth-service.js";
import { createTestOidcClient, testAuthConfig } from "../auth/auth-test-helpers.js";
import { registerAuthRoutes } from "../auth/routes.js";
import { createAllRepos } from "../db/repositories.js";
import { createPollingCoordinator } from "../polling-coordinator.js";
import { createOwnedInMemoryDatabase } from "../test-helpers/owned-test-deps.js";
import {
	createFixtureAutomaticTurn,
	createFixtureProcess,
} from "../test-helpers/process-fixtures.js";
import { createDevelopmentReload } from "./development-reload.js";

it("keeps the worker WebSocket handler intact when tracking HTTP mutations", async () => {
	const app = Fastify();
	const reload = createDevelopmentReload(app);
	await app.register(websocket);
	let connected = false;
	app.get("/worker", { websocket: true }, (socket, request) => {
		connected = request.url === "/worker" && socket.readyState === socket.OPEN;
	});
	await app.ready();
	const client = await app.injectWS("/worker");
	try {
		expect(connected).toBe(true);
		expect(reload.pending.busy).toBe(false);
	} finally {
		client.terminate();
		await app.close();
	}
});

it.each([
	"while stopping pollers",
	"after pausing",
])("resumes polling and accepts writes when a reload is cancelled %s", async (stage) => {
	const app = Fastify();
	const reload = createDevelopmentReload(app);
	app.post("/write", async () => ({ ok: true }));
	const write = () => app.inject({ method: "POST", url: "/write" });
	const polling = createPollingCoordinator(app.log);
	const pollOnce = vi.fn(async () => emptyPollResult());
	const poller = polling.create({
		id: "work",
		isEnabled: () => true,
		pollInterval: () => "1m",
		pollOnce,
	});
	const controller = new AbortController();
	try {
		polling.start();
		await poller.poll();
		const pausing = reload.pause(polling, () => false, controller.signal);
		if (stage === "while stopping pollers") {
			controller.abort();
			expect(await pausing).toBe(false);
		} else {
			expect(await pausing).toBe(true);
			controller.abort();
		}
		expect((await write()).statusCode).toBe(200);
		expect(pollOnce).toHaveBeenCalledTimes(2);
		await vi.waitFor(async () => expect(await reload.pause(polling, () => false)).toBe(true));
		expect((await write()).statusCode).toBe(503);
	} finally {
		await polling.stop();
		await app.close();
	}
});

it("waits for a one-time login callback to issue its session before pausing", async () => {
	const app = Fastify();
	const reload = createDevelopmentReload(app);
	const polling = createPollingCoordinator(app.log);
	const pause = () => reload.pause(polling, () => false);
	const started = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	const oidc = createTestOidcClient({
		idTokenClaims: { sub: "subject-alice", preferred_username: "alice" },
	});
	const auth = createAuthService({
		config: testAuthConfig(),
		repos: createAllRepos(createOwnedInMemoryDatabase()),
		oidcClient: {
			...oidc,
			async exchangeCallback(input) {
				started.resolve();
				await finish.promise;
				return oidc.exchangeCallback(input);
			},
		},
	});
	await app.register(cookie);
	registerAuthRoutes(app, auth);
	const flow = await auth.startLogin();
	const url = "/auth/callback?code=example&state=state";
	const callback = app.inject({
		url,
		cookies: { [auth.config.loginFlowCookieName]: flow.cookieValue },
	});
	try {
		await started.promise;
		expect(await pause()).toBe(false);
		finish.resolve();
		const response = await callback;
		expect(response.statusCode).toBe(302);
		const session = response.cookies.find((c) => c.name === auth.config.sessionCookieName);
		expect(await auth.resolveSession(session?.value)).toMatchObject({ id: "identity:alice" });
		await vi.waitFor(async () => expect(await pause()).toBe(true));
		expect((await app.inject(url)).statusCode).toBe(503);
	} finally {
		finish.resolve();
		await app.close();
	}
});

it("waits for the first readiness check even after the process is parked and the lock released", async () => {
	const fixture = createPersistentIntegrationFixture("development-reload-");
	const started = Promise.withResolvers<void>();
	const ready = Promise.withResolvers<boolean>();
	const definition = createFixtureProcess({
		id: "waiting_process",
		entry: "work",
		turns: {
			work: {
				...createFixtureAutomaticTurn(),
				waitFor() {
					started.resolve();
					return ready.promise;
				},
			},
		},
	});
	try {
		const { ctx } = await fixture.open({
			appOverrides: { development: { localWorkerServerUrl: "http://127.0.0.1" } },
			extensionCatalog: buildExtensionCatalogFromModules([
				{
					manifest: { id: "waiting", version: "1" },
					setupCatalog: (api) => api.registerProcess(definition),
				},
			]),
		});
		const instance = ctx.deps.processes.create({
			processId: definition.id,
			paramsJson: "{}",
			stateJson: "{}",
		});
		const result = await ctx.deps.processEngine.startProcess(instance.id, "work");
		expect(result.ok).toBe(true);
		await started.promise;
		expect(ctx.deps.processes.getById(instance.id)?.lifecycleStatus).toBe("waiting");
		const refused = new AbortController();
		expect(await ctx.pauseForDevelopmentReload?.(refused.signal)).toBe(false);
		ready.resolve(false);
		const accepted = new AbortController();
		await vi.waitFor(async () =>
			expect(await ctx.pauseForDevelopmentReload?.(accepted.signal)).toBe(true),
		);
		refused.abort();
		expect(await ctx.pauseForDevelopmentReload?.()).toBe(false);
		accepted.abort();
		await vi.waitFor(async () => expect(await ctx.pauseForDevelopmentReload?.()).toBe(true));
	} finally {
		ready.resolve(false);
		await fixture.dispose();
	}
});

it.each([
	"reading the body",
	"running the handler",
])("recovers from a disconnect while %s and drains outstanding writes", async (stage) => {
	const app = Fastify();
	const reload = createDevelopmentReload(app);
	const polling = createPollingCoordinator(app.log);
	const pause = () => reload.pause(polling, () => false);
	const received = Promise.withResolvers<void>();
	const disconnected = Promise.withResolvers<void>();
	const started = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	let written = false;
	app.post("/write", async () => {
		started.resolve();
		await finish.promise;
		written = true;
		return { ok: true };
	});
	app.server.once("request", (_request, response) => {
		response.once("close", () => disconnected.resolve());
		received.resolve();
	});
	const url = await app.listen({ host: "127.0.0.1", port: 0 });
	const client = request(`${url}/write`, {
		method: "POST",
		headers: { "content-type": "application/json", "content-length": 2 },
	});
	client.on("error", () => {});
	try {
		if (stage === "reading the body") {
			client.write("{");
			await received.promise;
		} else {
			client.end("{}");
			await started.promise;
		}
		expect(await pause()).toBe(false);
		client.destroy();
		await disconnected.promise;
		if (stage === "running the handler") {
			expect(await pause()).toBe(false);
			finish.resolve();
		}
		await vi.waitFor(async () => expect(await pause()).toBe(true));
		expect(written).toBe(stage === "running the handler");
		const fenced = await app.inject({ method: "POST", url: "/write" });
		expect(fenced.statusCode).toBe(503);
	} finally {
		finish.resolve();
		client.destroy();
		await app.close();
	}
});
