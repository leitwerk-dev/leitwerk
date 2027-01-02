import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "@leitwerk-dev/server";
import chokidar, { type FSWatcher } from "chokidar";
import { createServer, type ViteDevServer } from "vite";
import { stopAttached, waitForBackendReady, waitForSuccess } from "./child-process.js";
import { createCoalescedRunner } from "./coalesced-runner.js";
import { devWatchPaths } from "./composition.js";
import { buildPackages } from "./development.js";
import {
	assertSelection,
	compositionPath,
	type DevelopmentOptions,
	workspaceRoot,
} from "./selection.js";
import { packageDirectory } from "./workspace.js";

export async function develop(
	options: DevelopmentOptions,
	initial: ReturnType<typeof assertSelection>,
): Promise<void> {
	const root = workspaceRoot(options);
	const manifestPath = compositionPath(options);
	const backendEntry =
		process.env.LEITWERK_DEV_BACKEND_ENTRY ??
		fileURLToPath(new URL("./server.js", import.meta.url));
	const preflightEntry = process.env.LEITWERK_DEV_PREFLIGHT_ENTRY ?? backendEntry;
	const extraWatchPaths = devWatchPaths();
	const uiRoot = path.join(packageDirectory("@leitwerk-dev/ui", root), "dist");
	if (!existsSync(path.join(uiRoot, "index.html")))
		throw new Error("Installed Leitwerk UI has no dist/index.html");
	let backend: ChildProcess | undefined;
	let candidate: ChildProcess | undefined;
	let expectedExit: ChildProcess | undefined;
	let ui: ViteDevServer | undefined;
	let watcher: FSWatcher | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let stopping = false;
	let shutdownPromise: Promise<void> | undefined;
	const settings = (selection = assertSelection(options, "build")) => {
		if (selection.mode !== "release")
			throw new Error("Restart dev after selecting a local core checkout");
		const { input, packages } = selection;
		if (!input) throw new Error(`Missing development composition at ${manifestPath}`);
		const configPath = process.env.LEITWERK_CONFIG_PATH ?? input.runtimeConfigPath;
		const loaded = loadConfig(configPath);
		if (!loaded.ok) throw new Error(loaded.error);
		const host = process.env.HOST ?? loaded.config.server.host;
		const port = Number(process.env.PORT ?? loaded.config.server.port);
		const uiPort = Number(process.env.LEITWERK_UI_PORT ?? 5173);
		if (![port, uiPort].every((value) => Number.isInteger(value) && value > 0 && value <= 65535))
			throw new Error("Development ports must be integers from 1 to 65535");
		if (port === uiPort) throw new Error("Backend and UI ports must differ");
		const proxyHost = ["0.0.0.0", "::"].includes(host) ? "127.0.0.1" : host;
		return {
			packages,
			watchPaths: [
				manifestPath,
				configPath,
				path.join(root, "package.json"),
				path.join(input.workspaceRoot, "package.json"),
				...extraWatchPaths,
				...packages.flatMap(({ dir }) => [path.join(dir, "src"), path.join(dir, "package.json")]),
			],
			configPath,
			host,
			port,
			uiPort,
			baseUrl: loaded.config.server.base_url,
			backendUrl: `http://${proxyHost.includes(":") ? `[${proxyHost}]` : proxyHost}:${port}`,
		};
	};
	async function stopBackend() {
		const child = backend;
		if (!child || child.exitCode !== null || child.signalCode !== null) return;
		expectedExit = child;
		await stopAttached(child, { graceMs: 25_000 });
	}
	function shutdown(code: number): Promise<void> {
		if (shutdownPromise) return shutdownPromise;
		stopping = true;
		clearTimeout(timer);
		process.off("SIGINT", interrupt);
		process.off("SIGTERM", terminate);
		process.exitCode = code;
		shutdownPromise = (async () => {
			await watcher?.close();
			if (candidate) await stopAttached(candidate, { graceMs: 5_000 });
			await stopBackend();
			await ui?.close();
		})();
		return shutdownPromise;
	}
	const interrupt = () => void shutdown(130);
	const terminate = () => void shutdown(143);
	const spawnServer = (input: ReturnType<typeof settings>, preflight = false) =>
		spawn(process.execPath, [preflight ? preflightEntry : backendEntry], {
			cwd: root,
			stdio: "inherit",
			env: {
				...process.env,
				LEITWERK_RUNTIME_LANE: "dist",
				LEITWERK_DEV_PREFLIGHT: preflight ? "1" : undefined,
				LEITWERK_COMPOSITION_PATH: manifestPath,
				LEITWERK_CONFIG_PATH: input.configPath,
				HOST: input.host,
				PORT: String(input.port),
				LEITWERK_BASE_URL: process.env.LEITWERK_BASE_URL ?? input.baseUrl,
			},
		});
	async function start(input: ReturnType<typeof settings>) {
		if (stopping) return;
		const child = spawnServer(input);
		backend = child;
		child.once("error", (error) => {
			console.error(error.message);
			void shutdown(1);
		});
		child.once("exit", () => {
			if (!stopping && expectedExit !== child) void shutdown(1);
		});
		const ready = await waitForBackendReady(child, `${input.backendUrl}/api/ready`, () => stopping);
		if (stopping) return;
		if (!ready) throw new Error(`Backend did not become ready at ${input.backendUrl}`);
		ui = await createServer({
			configFile: false,
			root: uiRoot,
			cacheDir: path.join(root, ".leitwerk", "vite"),
			server: {
				host: "127.0.0.1",
				port: input.uiPort,
				strictPort: true,
				proxy: {
					"/api": input.backendUrl,
					"/ext-ui": input.backendUrl,
					"/ws": { target: input.backendUrl, ws: true },
				},
			},
		});
		if (stopping) {
			await ui.close();
			return;
		}
		await ui.listen();
		if (stopping) {
			await ui.close();
			return;
		}
		ui.printUrls();
	}
	const restart = createCoalescedRunner(
		async () => {
			try {
				let input: ReturnType<typeof settings>;
				try {
					input = settings();
					watcher?.add(input.watchPaths);
					await buildPackages(input.packages);
					if (stopping) return;
					candidate = spawnServer(input, true);
					const ok = await waitForSuccess(candidate, AbortSignal.timeout(30_000));
					if (!ok) await stopAttached(candidate, { graceMs: 5_000 });
					candidate = undefined;
					if (!ok && !stopping) throw new Error("Built candidate preflight failed");
				} catch (error) {
					console.error(
						error instanceof Error ? error.message : "Build or candidate preflight failed",
					);
					return;
				}
				if (stopping) return;
				await stopBackend();
				await ui?.close();
				if (!stopping) await start(input);
			} catch (error) {
				console.error(error instanceof Error ? error.message : "Restart failed");
				await shutdown(1);
			}
		},
		() => stopping,
	);
	process.once("SIGINT", interrupt);
	process.once("SIGTERM", terminate);
	try {
		const input = settings(initial);
		await buildPackages(input.packages);
		if (stopping) return;
		watcher = chokidar.watch(input.watchPaths, {
			ignoreInitial: true,
			ignored: /(?:^|\/)node_modules\/|\.(?:test|spec)\.[cm]?[jt]s$/,
			awaitWriteFinish: { stabilityThreshold: 100, pollInterval: 25 },
		});
		watcher.on("all", () => {
			clearTimeout(timer);
			timer = setTimeout(restart.run, 200);
		});
		watcher.on("error", (error) => {
			console.error(error instanceof Error ? error.message : "Source watcher failed");
			void shutdown(1);
		});
		await start(input);
		console.info("Watching extensions against installed Leitwerk packages.");
	} catch (error) {
		await shutdown(1);
		throw error;
	}
}
