import { once } from "node:events";
import { existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { resolveExtensionEntries } from "@leitwerk-dev/extension-runtime";
import type { AppContext } from "@leitwerk-dev/server";
import { type PreviewServer, preview } from "vite";
import { port } from "./remote/http.js";
import type { OperatorConfig } from "./remote/launcher.js";
import type { Manifest } from "./remote/protocol.js";
import { isPackageName, packageDirectory, readJson } from "./workspace.js";

const root = process.argv[2];
const manifest = readJson<Manifest>(path.join(root, "manifest.json"));

function locationOf(error: unknown) {
	if (!(error instanceof Error)) return;
	for (const frame of error.stack?.split("\n").slice(1) ?? []) {
		const start = frame.indexOf(`${root}/`);
		if (start === -1) continue;
		const match = /^([^:]+):(\d{1,8}):(\d{1,8})\)?$/.exec(frame.slice(start + root.length + 1));
		if (!match) continue;
		const index = manifest.files.findIndex((f) => f.path === match[1]);
		if (index >= 0) return { index, line: Number(match[2]), column: Number(match[3]) };
	}
}

// Only this disposable child imports code from an uploaded revision.
async function run() {
	const [loaded] = (await once(process, "message")) as [OperatorConfig];
	const server = packageDirectory("@leitwerk-dev/server", root);
	const ui = packageDirectory("@leitwerk-dev/ui", root);
	if (!existsSync(path.join(ui, "dist/index.html"))) throw new Error("Missing UI");
	const core: typeof import("@leitwerk-dev/server") = await import(
		pathToFileURL(path.join(server, "dist/index.js")).href
	);
	const config = loaded.config;
	const uiUrl = new URL(process.env.LEITWERK_DEV_UI_URL as string);
	const backend = `http://127.0.0.1:${config.server.port}`;
	// Auth callbacks, secure cookies and origin checks use the browser's external URL.
	config.server.base_url = uiUrl.origin;
	const pinned = await resolveExtensionEntries({
		startDir: path.dirname(loaded.filePath),
		sources: config.extension_loading.sources.filter((source) => !isPackageName(source)),
	});
	// A path pin and an uploaded package can resolve to two distinct entries
	// with the same extension ID. Detect the collision before importing either.
	if (
		pinned.some(
			({ packageName }) =>
				manifest.sources.includes(packageName) &&
				manifest.files.some((f) => f.path === `node_modules/${packageName}/package.json`),
		)
	) {
		process.send?.("pinned-source", () => process.exit(1));
		return;
	}
	const sources = [...config.extension_loading.sources, ...manifest.sources].map((name) =>
		isPackageName(name)
			? packageDirectory(name, root)
			: path.resolve(path.dirname(loaded.filePath), name),
	);
	config.extension_loading.sources = [...new Set(sources)];
	const options = { extensionLoadingStartDir: root };
	if (process.argv[3] === "check") {
		await core.runExtensionBootCheck(config, options, "deployment");
		process.send?.("checked", () => process.exit(0));
		return;
	}

	let gateway: PreviewServer | undefined;
	let context: AppContext | undefined;
	let closing = false;
	let fenced = false;
	const shutdown = async () => {
		if (closing) return;
		closing = true;
		await gateway?.close();
		await context?.close();
		process.exit(0);
	};
	process.once("disconnect", () => void shutdown());
	process.once("SIGINT", () => void shutdown());
	process.once("SIGTERM", () => void shutdown());
	try {
		context = await core.createAppContext({
			config,
			...options,
			development: { localWorkerServerUrl: backend },
		});
		const app = context;
		if (!app.pauseForDevelopmentReload)
			throw new Error("The runtime lacks support for safe development reloads");
		await app.listen({ host: "127.0.0.1", port: config.server.port });
		const ready = await fetch(`${backend}/api/ready`, { signal: AbortSignal.timeout(2000) });
		if (!ready.ok) throw new Error("Server failed readiness check");
		await ready.body?.cancel();

		// Serve compiled assets only. There is no Vite source server or filesystem endpoint.
		gateway = await preview({
			configFile: false,
			envFile: false,
			root: ui,
			logLevel: "silent",
			preview: {
				host: process.env.LEITWERK_DEV_HOST ?? "127.0.0.1",
				port: port("LEITWERK_UI_PORT", 5173),
				strictPort: true,
				cors: false,
				allowedHosts: [uiUrl.hostname],
				headers: { "cache-control": "no-store" },
				proxy: { "^/(api|auth|ext-ui)/": backend, "^/ws(?:\\?|$)": { target: backend, ws: true } },
			},
			plugins: [
				{
					name: "development-gateway",
					configurePreviewServer(server) {
						server.middlewares.use((req, res, next) => {
							if (fenced || req.url?.startsWith("/internal/")) {
								res.statusCode = fenced ? 503 : 404;
								res.end();
								return;
							}
							next();
						});
					},
				},
			],
		});
		process.on("message", async (message) => {
			if (message === "shutdown") return shutdown();
			if (
				typeof message !== "object" ||
				!message ||
				!("pauseBefore" in message) ||
				typeof message.pauseBefore !== "number" ||
				Date.now() >= message.pauseBefore ||
				closing ||
				fenced
			)
				return;
			fenced = true;
			try {
				if (await app.pauseForDevelopmentReload?.()) {
					process.send?.("paused");
					return;
				}
			} catch {
				// An uncertain pause must never interrupt the session.
			}
			fenced = false;
			process.send?.("busy");
		});
		process.send?.("ready");
	} catch (error) {
		await gateway?.close();
		await context?.close();
		throw error;
	}
}

try {
	await run();
} catch (error) {
	// Never send exception messages or stacks to a workstation. They may contain credentials.
	const kind =
		error instanceof SyntaxError
			? "SyntaxError"
			: error instanceof TypeError
				? "TypeError"
				: error instanceof ReferenceError
					? "ReferenceError"
					: "Error";
	process.send?.({ kind, location: locationOf(error) }, () => process.exit(1));
	if (!process.connected) process.exit(1);
}
