import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import chokidar from "chokidar";
import { createCoalescedRunner } from "../coalesced-runner.js";
import { remoteWorkspace } from "./build.js";
import { DeploymentError, type Upload } from "./protocol.js";
import { DeploymentClient, RejectedUpload } from "./transport.js";

function isBusy(error: unknown) {
	return error instanceof DeploymentError && error.status === 423;
}
function report(error: unknown) {
	console.error(error instanceof Error ? error.message : "Deployment failed");
}

/** @internal */
export async function runRemote(args: string[]) {
	const { values } = parseArgs({
		args,
		options: {
			url: { type: "string" },
			workspace: { type: "string" },
			composition: { type: "string" },
			"token-file": { type: "string" },
			once: { type: "boolean" },
			help: { type: "boolean", short: "h" },
		},
	});
	if (values.help) {
		console.info(`Usage: leitwerk-dev dev:test [--url URL] [--token-file PATH] [--workspace DIR] [--composition PATH] [--once]

Set LEITWERK_DEV_URL and LEITWERK_DEV_TOKEN or LEITWERK_DEV_TOKEN_FILE.
Build locally and send changed files to a private HTTPS development session.
Press Enter to apply a checked revision. Ctrl+C drains a session started here.
--once checks and applies one revision if idle, then leaves it running.`);
		return;
	}
	const url = values.url ?? process.env.LEITWERK_DEV_URL;
	if (!url) throw new Error("Set LEITWERK_DEV_URL or supply --url");
	const tokenFile = values["token-file"] ?? process.env.LEITWERK_DEV_TOKEN_FILE;
	const token = tokenFile
		? readFileSync(tokenFile, "utf8").trim()
		: (process.env.LEITWERK_DEV_TOKEN ?? "");
	// npm scripts and compiler plugins must not inherit the deployment grant.
	delete process.env.LEITWERK_DEV_TOKEN;
	delete process.env.LEITWERK_DEV_TOKEN_FILE;
	const client = new DeploymentClient(url, token);
	const options = {
		workspaceRoot: values.workspace,
		compositionPath: values.composition ?? process.env.LEITWERK_COMPOSITION_PATH,
	};
	const session = await client.session();
	console.info(`Target ${session.target} · profile ${session.profile} · ${session.uiUrl}`);
	console.info(
		`Active revision ${session.active?.slice(0, 12) ?? "none"}. Deployment access expires ${session.expiresAt}.`,
	);
	let stopping = false;
	let edit = 0;
	let owned: string | undefined;
	let pending: Upload | undefined;
	let apply = false;
	let watcher: ReturnType<typeof chokidar.watch> | undefined;

	async function activate(u: Upload, sequence: number) {
		let waiting = false;
		while (!stopping && sequence === edit) {
			try {
				const result = await client.activate(u);
				owned = result.generation;
				console.info(`Ready ${u.revision.slice(0, 12)} · ${session.uiUrl}`);
				return;
			} catch (error) {
				// A compatible rollback restarted our own revision with a new generation.
				if (
					error instanceof RejectedUpload &&
					error.status.phase === "rejected" &&
					owned === u.expectedGeneration &&
					error.status.active === u.active &&
					u.active
				)
					owned = error.status.generation;
				if (!isBusy(error) || values.once) throw error;
				if (!waiting)
					console.info("Waiting for active work to finish. A new edit cancels this request.");
				waiting = true;
				await delay(1000);
			}
		}
	}

	async function push() {
		const sequence = edit;
		const stale = () => stopping || edit !== sequence;
		const workspace = remoteWorkspace(options);
		watcher?.add(workspace.watchPaths);
		if (workspace.base !== session.base)
			throw new Error(
				`Dependency base mismatch. Workspace ${workspace.base}, target ${session.base}`,
			);
		const built = await workspace.build();
		if (stale()) return;
		const u = await client.push(built, stale);
		if (!u || stale()) return;
		if (u.active === u.revision) {
			console.info(`${u.revision.slice(0, 12)} is already active.`);
			return;
		}
		if (values.once || !u.active) return activate(u, sequence);
		pending = u;
		console.info(
			`Checked ${u.revision.slice(0, 12)}. Serving ${u.active.slice(0, 12)}. Press Enter to apply.`,
		);
	}

	if (values.once) return push();
	watcher = chokidar.watch(remoteWorkspace(options).watchPaths, {
		ignoreInitial: true,
		ignored:
			/(?:^|\/)(?:node_modules|\.git|\.turbo|\.leitwerk|dist|coverage)(?:\/|$)|\.tsbuildinfo$/,
		awaitWriteFinish: { stabilityThreshold: 120, pollInterval: 30 },
	});
	const input = createInterface({ input: process.stdin, terminal: false });
	const queue = createCoalescedRunner(
		async () => {
			try {
				if (apply && pending) {
					const checked = pending;
					pending = undefined;
					apply = false;
					await activate(checked, edit);
				} else await push();
			} catch (error) {
				report(error);
			}
		},
		() => stopping,
	);
	let timer: NodeJS.Timeout | undefined;
	watcher.on("all", () => {
		edit++;
		pending = undefined;
		apply = false;
		clearTimeout(timer);
		timer = setTimeout(queue.run, 200);
	});
	input.on("line", () => {
		if (pending && !queue.isRunning()) {
			apply = true;
			queue.run();
		} else if (!queue.isRunning()) queue.run();
	});
	const stop = async () => {
		if (stopping) return;
		stopping = true;
		clearTimeout(timer);
		input.close();
		await watcher?.close();
		while (queue.isRunning()) await delay(100);
		if (!owned) return;
		console.info("Stopping after active work finishes. Session storage is retained.");
		while (true) {
			try {
				await client.stop(owned);
				return;
			} catch (error) {
				if (!isBusy(error)) throw error;
				await delay(1000);
			}
		}
	};
	const shutdown = () =>
		void stop().catch((error) => {
			report(error);
			process.exitCode = 1;
		});
	process.once("SIGINT", shutdown);
	process.once("SIGTERM", shutdown);
	watcher.on("error", (error) => {
		report(error);
		process.exitCode = 1;
		shutdown();
	});
	watcher.once("ready", queue.run);
	console.info("Watching local files. Press Enter to apply or retry, Ctrl+C to stop.");
}
