import type { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ProcessInstance } from "@leitwerk-dev/domain";
import { buildExtensionCatalogFromModules } from "@leitwerk-dev/extension-runtime/testing";
import type { WatchersResponseBody } from "@leitwerk-dev/protocol/http-contracts";
import { fixtureModelProviders } from "@leitwerk-dev/test-support";
import {
	createIntegrationHarness,
	type IntegrationHarness,
	waitForValue,
} from "@leitwerk-dev/test-support/integration";
import { describe, expect, it } from "vitest";
import showcaseProcessesExtension from "./index.js";

const filesystemWatcherFixtureProviderExtension = {
	manifest: { id: "filesystem-watcher-fixture-provider", version: "1.0.0" },
	modelProviders: fixtureModelProviders({
		id: "filesystem-watcher-fixture-provider",
		modelId: "fixture-model",
		server: true,
	}),
};

const extensionCatalog = buildExtensionCatalogFromModules([
	showcaseProcessesExtension,
	filesystemWatcherFixtureProviderExtension,
]);

function listPoemProcesses(harness: IntegrationHarness<Record<string, never>>): ProcessInstance[] {
	return harness.ctx.deps.processes
		.listAll()
		.filter((process) => process.processId === "poem_creator_process");
}

async function readWatcher(harness: IntegrationHarness<Record<string, never>>) {
	const response = await harness.ctx.app.inject({ url: "/api/watchers" });
	expect(response.statusCode).toBe(200);
	const body = response.json() as WatchersResponseBody;
	return body.watchers[0];
}

async function createFilesystemWatcherHarness(args: {
	filePath: string;
	pollInterval?: string;
	inProcessWorkers?: boolean;
	localWorkerSpawnImpl?: typeof spawn;
}) {
	const harness = await createIntegrationHarness({
		extensionCatalog,
		inProcessWorkers: args.inProcessWorkers,
		...(args.localWorkerSpawnImpl
			? { appOverrides: { localWorkerSpawnImpl: args.localWorkerSpawnImpl } }
			: {}),
		configOverride(config) {
			config.process_configs = {
				poem_creator_process: {
					default_model_profile: "filesystem-watcher-model",
					turn_configs: {},
					watchers: {
						create_poem: {
							enabled: true,
							poll_interval: args.pollInterval ?? "500ms",
							file_path: args.filePath,
						},
					},
				},
			};
			config.pi.default_model_profile = "filesystem-watcher-model";
			config.pi.model_profiles = [
				{
					id: "filesystem-watcher-model",
					provider: "filesystem-watcher-fixture-provider",
					model_id: "fixture-model",
				},
			];
		},
	});
	await harness.ctx.listen();
	return harness;
}

describe("showcase filesystem watcher", () => {
	it("launches a poem creator process from the watched file contents and consumes the file", async () => {
		const dir = await mkdtemp(path.join(tmpdir(), "o2-showcase-filesystem-watcher-"));
		const filePath = path.join(dir, "create-poem");
		const prompt = "\n  Write a short poem about rain over Berlin.  \n";
		await writeFile(filePath, prompt, "utf8");

		let harness: IntegrationHarness<Record<string, never>> | null = null;
		try {
			harness = await createFilesystemWatcherHarness({
				filePath,
				inProcessWorkers: true,
			});

			const process = await waitForValue(
				() => listPoemProcesses(harness)[0] ?? null,
				(candidate) =>
					candidate !== null &&
					candidate.lifecycleStatus === "waiting" &&
					candidate.selectedTurnId === "poem_review",
			);

			expect(JSON.parse(process.paramsJson ?? "{}")).toEqual({
				prompt: "Write a short poem about rain over Berlin.",
			});
			expect(listPoemProcesses(harness)).toHaveLength(1);
			await waitForValue(
				() => existsSync(filePath),
				(exists) => exists === false,
			);
			await writeFile(filePath, prompt.trim(), "utf8");
			const replay = await waitForValue(
				() => readWatcher(harness),
				(watcher) =>
					watcher.recentChecks.some(({ matched, started }) => matched === 1 && started === 0),
			);
			expect(replay).toMatchObject({ status: "healthy", lastProcessStartedAt: process.createdAt });
			expect(replay.targetSummary).toContain("the same text will not start another run");
			expect(existsSync(filePath)).toBe(false);
			expect(listPoemProcesses(harness)).toHaveLength(1);
		} finally {
			await harness?.close();
			await rm(dir, { recursive: true, force: true });
		}
	}, 15_000);

	it("consumes the trigger file after durable creation even if immediate worker startup fails", async () => {
		const dir = await mkdtemp(path.join(tmpdir(), "o2-showcase-filesystem-watcher-"));
		const filePath = path.join(dir, "create-poem");
		await writeFile(filePath, "Write a short poem about launch retries.", "utf8");

		const failingSpawn = (() => {
			throw new Error("spawn failed intentionally");
		}) as typeof spawn;

		let harness: IntegrationHarness<Record<string, never>> | null = null;
		try {
			harness = await createFilesystemWatcherHarness({
				filePath,
				pollInterval: "2s",
				inProcessWorkers: false,
				localWorkerSpawnImpl: failingSpawn,
			});

			const createdProcess = await waitForValue(
				() => listPoemProcesses(harness)[0] ?? null,
				(candidate) => candidate?.lifecycleStatus === "error",
			);
			await waitForValue(
				() => existsSync(filePath),
				(exists) => exists === false,
			);
			const watcher = await waitForValue(
				() => readWatcher(harness),
				(view) => view.recentChecks.some(({ matched, started }) => matched === 1 && started === 1),
			);
			expect(watcher.lastProcessStartedAt).toBe(createdProcess.createdAt);
			expect(listPoemProcesses(harness).map((process) => process.id)).toEqual([createdProcess.id]);
			expect(JSON.parse(createdProcess.paramsJson ?? "{}")).toEqual({
				prompt: "Write a short poem about launch retries.",
			});
		} finally {
			await harness?.close();
			await rm(dir, { recursive: true, force: true });
		}
	});
});
