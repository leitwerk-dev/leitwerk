import { chmod, lstat, mkdir, unlink } from "node:fs/promises";
import path from "node:path";
import { dependencyBase } from "./export.js";
import { controlClient, controlServer, listen, port } from "./http.js";
import { Launcher } from "./launcher.js";
import { endpoint } from "./protocol.js";
import { uploadService } from "./uploader.js";

function required(name: string) {
	const value = process.env[name];
	if (!value) throw new Error(`Set ${name} before starting a development service`);
	return value;
}

/** @internal */
export async function runService(command: string, args: string[]) {
	if (args.includes("--help")) {
		console.info(
			"Use dev:upload and dev:runtime in a dedicated development Pod. Set LEITWERK_DEV_ROOT, LEITWERK_DEV_SOCKET and LEITWERK_DEV_UI_URL for both. The uploader requires LEITWERK_DEV_TOKEN_SHA256, LEITWERK_DEV_EXPIRES_AT and LEITWERK_DEV_TARGET. The runtime requires LEITWERK_CONFIG_PATH.",
		);
		return;
	}
	if (args.length) throw new Error(`Unexpected argument for ${command}`);
	const root = path.resolve(required("LEITWERK_DEV_ROOT"));
	const socket = path.resolve(required("LEITWERK_DEV_SOCKET"));
	const ui = endpoint(required("LEITWERK_DEV_UI_URL"));
	if (ui.pathname !== "/") throw new Error("The development UI must use a dedicated origin");
	const uiUrl = ui.href;
	const host = process.env.LEITWERK_DEV_HOST ?? "127.0.0.1";
	const base = process.env.LEITWERK_DEV_BASE ?? dependencyBase(process.cwd());
	if (command === "dev:upload") {
		const http = await uploadService(
			{
				root,
				base,
				uiUrl,
				tokenHash: required("LEITWERK_DEV_TOKEN_SHA256"),
				expiresAt: required("LEITWERK_DEV_EXPIRES_AT"),
				target: required("LEITWERK_DEV_TARGET"),
			},
			controlClient(socket),
		);
		const address = { host, port: port("LEITWERK_DEV_UPLOAD_PORT", 8090) };
		await listen(http, address);
		console.info(`Development uploader listening on ${host}:${address.port}`);
		return;
	}

	const { loadConfig } = await import("@leitwerk-dev/server");
	const loaded = loadConfig(required("LEITWERK_CONFIG_PATH"));
	if (!loaded.ok) throw new Error("Cannot load development runtime configuration");
	const { server, storage, workers, internal_tls, pi, local_worker, auth } = loaded.config;
	if (
		server.host !== "127.0.0.1" ||
		internal_tls?.enabled ||
		server.port === port("LEITWERK_UI_PORT", 5173)
	) {
		throw new Error("Use a loopback backend on a separate port from the UI");
	}
	if (
		workers.runner !== "local" ||
		local_worker?.allow_host_docker ||
		local_worker?.command !== "node" ||
		local_worker.args.join(" ") !== "@leitwerk-dev/worker/worker-entry" ||
		storage.sqlite_path === ":memory:"
	) {
		throw new Error("Use the standard local worker and a private file-backed database");
	}
	if (
		host !== "127.0.0.1" &&
		!auth?.enabled &&
		process.env.LEITWERK_DEV_AUTHENTICATED_GATEWAY !== "1"
	) {
		throw new Error("Use Leitwerk authentication or an authenticated private UI gateway");
	}
	const launcher = new Launcher(root, base, pi.default_model_profile);
	const control = controlServer(launcher);
	await mkdir(path.dirname(socket), { recursive: true });
	if ((await lstat(socket).catch(() => null))?.isSocket()) await unlink(socket);
	await listen(control, socket);
	await chmod(socket, 0o660);
	console.info("Development launcher ready");
	const stop = async () => {
		control.close();
		await launcher.shutdown();
	};
	process.once("SIGTERM", () => void stop());
	process.once("SIGINT", () => void stop());
}
