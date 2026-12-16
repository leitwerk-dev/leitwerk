import { request } from "node:http";
import { buildExtensionCatalogFromModules } from "@leitwerk-dev/extension-runtime/testing";
import { createPersistentIntegrationFixture } from "@leitwerk-dev/test-support/integration";
import Fastify from "fastify";
import { expect, it, vi } from "vitest";
import { createPollingCoordinator } from "../polling-coordinator.js";
import {
	createFixtureAutomaticTurn,
	createFixtureProcess,
} from "../test-helpers/process-fixtures.js";
import { createDevelopmentReload } from "./development-reload.js";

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
		expect(await ctx.pauseForDevelopmentReload?.()).toBe(false);
		ready.resolve(false);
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
