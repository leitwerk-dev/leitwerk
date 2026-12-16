import type { SpawnOptions, spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ExtensionCatalog } from "@leitwerk-dev/extension-runtime";
import type { AppContext, LeitwerkConfig } from "@leitwerk-dev/server";
import { getDefaultConfig } from "@leitwerk-dev/server";
import { createTestAppContext } from "@leitwerk-dev/test-support/integration";
import {
	createInProcessWorkerSpawn,
	type StubToolCallScriptResolver,
} from "@leitwerk-dev/test-support/worker-testing";
import { test as base, expect, type Locator, type Page } from "@playwright/test";

const API_PORT = Number(process.env.LEITWERK_BROWSER_API_PORT);

export interface BrowserServerOptions {
	tempPrefix: string;
	configure?: (config: LeitwerkConfig, tempRoot: string) => void | Promise<void>;
	createExtensionCatalog: (
		config: LeitwerkConfig,
		tempRoot: string,
	) => ExtensionCatalog | Promise<ExtensionCatalog>;
	useInProcessWorker?: boolean;
	toolCallScriptResolver?: StubToolCallScriptResolver;
	extensionLoadingStartDir?: string;
}

function browserWorkerSpawn(
	extensionCatalog: ExtensionCatalog,
	options: BrowserServerOptions,
): typeof spawn {
	const spawnWorker = createInProcessWorkerSpawn({
		extensionCatalog,
		toolCallScriptResolver: options.toolCallScriptResolver,
	});
	// The public UI origin belongs to Vite, which does not proxy the internal worker route.
	return ((command: string, args: readonly string[], spawnOptions: SpawnOptions) =>
		spawnWorker(command, args, {
			...spawnOptions,
			env: { ...spawnOptions.env, LEITWERK_SERVER_URL: `http://127.0.0.1:${API_PORT}` },
		})) as typeof spawn;
}

export interface BrowserServer {
	ctx: AppContext;
	tempRoot: string;
}

type BrowserWorkerFixtures = {
	browserServerOptions: BrowserServerOptions;
	leitwerk: BrowserServer;
};

export const test = base.extend<Record<string, never>, BrowserWorkerFixtures>({
	browserServerOptions: [
		{
			tempPrefix: "leitwerk-browser-",
			createExtensionCatalog: () => {
				throw new Error("browserServerOptions.createExtensionCatalog is required");
			},
		},
		{ option: true, scope: "worker" },
	],
	leitwerk: [
		async ({ browserServerOptions }, use) => {
			const tempRoot = await mkdtemp(path.join(os.tmpdir(), browserServerOptions.tempPrefix));
			let ctx: AppContext | null = null;
			try {
				const config = getDefaultConfig();
				// The browser suite does not require a live Docker daemon.
				config.workers.runner = "local";
				config.workers.shutdown_grace_period = "100ms";
				config.server.base_url = `http://127.0.0.1:${process.env.LEITWERK_BROWSER_UI_PORT}`;
				await browserServerOptions.configure?.(config, tempRoot);
				const extensionCatalog = await browserServerOptions.createExtensionCatalog(
					config,
					tempRoot,
				);
				ctx = await createTestAppContext({
					logger: false,
					config,
					extensionCatalog,
					extensionUiRuntimeLane: "dist",
					...(browserServerOptions.useInProcessWorker
						? {
								localWorkerSpawnImpl: browserWorkerSpawn(extensionCatalog, browserServerOptions),
							}
						: {}),
					...(browserServerOptions.extensionLoadingStartDir
						? { extensionLoadingStartDir: browserServerOptions.extensionLoadingStartDir }
						: {}),
				});
				await ctx.listen({ host: "127.0.0.1", port: API_PORT });
				await use({ ctx, tempRoot });
			} finally {
				try {
					await ctx?.close();
				} finally {
					// In-process worker filesystem operations can settle just after shutdown.
					// Retry transient removal races; persistent cleanup failures still fail the fixture.
					await rm(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
				}
			}
		},
		{ scope: "worker" },
	],
});

export async function box(locator: Locator) {
	const bounds = await locator.boundingBox();
	if (!bounds) throw new Error("Expected a visible layout element");
	return bounds;
}

export async function getScrollMetrics(locator: Locator) {
	return locator.evaluate((el) => ({
		scrollTop: el.scrollTop,
		scrollHeight: el.scrollHeight,
		clientHeight: el.clientHeight,
	}));
}

export async function waitForScrollToSettle(locator: Locator) {
	let previous = (await getScrollMetrics(locator)).scrollTop;
	let stableSamples = 0;
	await expect
		.poll(
			async () => {
				const current = (await getScrollMetrics(locator)).scrollTop;
				stableSamples = Math.abs(current - previous) < 1 ? stableSamples + 1 : 0;
				previous = current;
				return stableSamples;
			},
			{ timeout: 5_000, intervals: [100] },
		)
		.toBeGreaterThanOrEqual(3);
	return getScrollMetrics(locator);
}

export async function expectNoPageOverflow(page: Page) {
	expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
		true,
	);
}

export { expect };
