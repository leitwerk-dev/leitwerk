import { type ChildProcess, fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { LeitwerkConfig } from "@leitwerk-dev/server";
import * as v from "valibot";
import { signalProcessGroup, stopAttached, waitForSuccess } from "../child-process.js";
import type { Controller } from "./http.js";
import {
	DeploymentError,
	diagnosticSchema,
	type Manifest,
	parseManifest,
	type RuntimeState,
	revisionId,
} from "./protocol.js";

type Child = { revision: string; process: ChildProcess };

/** Snapshot validated by the launcher. Only passed over a private child IPC channel. @internal */
export interface OperatorConfig {
	config: LeitwerkConfig;
	filePath: string;
}

type Request =
	| { stage: "Preflight" | "Startup"; manifest: Manifest }
	| { stage: "Pause"; pauseBefore: number };

function reply(child: ChildProcess, request: Request): Promise<string> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			// The child may have paused even though its reply was delayed.
			// It can disconnect between the connected check and this send.
			if (request.stage === "Pause" && child.connected)
				child.send({ cancelPause: request.pauseBefore }, () => {});
			failed("timeout");
		}, 30_000);
		function cleanup() {
			clearTimeout(timer);
			child.off("message", message);
			child.off("exit", exited);
			child.off("error", exited);
		}
		function failed(reason: string, source = "") {
			cleanup();
			reject(new DeploymentError(422, `${request.stage} failed (${reason})${source}`));
		}
		function exited() {
			failed("child exited");
		}
		function message(value: unknown) {
			if (request.stage === "Pause") {
				if (
					!value ||
					typeof value !== "object" ||
					!("pauseBefore" in value) ||
					value.pauseBefore !== request.pauseBefore ||
					!("paused" in value) ||
					typeof value.paused !== "boolean"
				)
					return;
				cleanup();
				resolve(value.paused ? "paused" : "busy");
				return;
			}
			if (value === "pinned-source")
				return failed(
					"An operator path pins this extension. Use a package name to allow an override",
				);
			if (typeof value !== "string") {
				const diagnostic = v.safeParse(diagnosticSchema, value);
				if (!diagnostic.success) return;
				const { kind, location } = diagnostic.output;
				const file = location && request.manifest.files[location.index];
				return failed(
					kind,
					file && location ? ` at ${file.path}:${location.line}:${location.column}` : "",
				);
			}
			if (!["checked", "ready"].includes(value)) return;
			cleanup();
			resolve(value);
		}
		child.on("message", message);
		child.once("exit", exited);
		child.once("error", exited);
	});
}

/** A late reply must neither leave the UI fenced nor authorize a later shutdown. @internal */
export async function pauseChild(child: ChildProcess) {
	const pauseBefore = Date.now() + 25_000;
	const paused = reply(child, { stage: "Pause", pauseBefore });
	child.send({ pauseBefore });
	if ((await paused) !== "paused")
		throw new DeploymentError(423, "Session is busy. Finish active work before applying");
}

/** Own exactly one serving child. No upload request can choose a command, config path or environment. @internal */
export class Launcher implements Controller {
	private active?: Child;
	private previous: string | null = null;
	private generation: string = randomUUID();
	private readonly checked = new Set<string>();
	private changing = false;
	private closed = false;
	private candidate?: ChildProcess;

	constructor(
		private readonly root: string,
		private readonly base: string,
		private readonly operator: OperatorConfig,
	) {}

	async status(): Promise<RuntimeState> {
		return {
			active: this.active?.revision ?? null,
			generation: this.generation,
			previous: this.previous,
			profile: this.operator.config.pi.default_model_profile,
		};
	}

	private advance() {
		this.generation = randomUUID();
		this.checked.clear();
	}

	private async exclusive(work: () => Promise<void>) {
		if (this.changing || this.closed) throw new DeploymentError(409, "Deployment in progress");
		this.changing = true;
		try {
			await work();
			return this.status();
		} finally {
			this.changing = false;
		}
	}

	private async boot(revision: string, check: boolean) {
		const dir = path.join(this.root, "revisions", revision);
		const manifest = parseManifest(
			JSON.parse(await readFile(path.join(dir, "manifest.json"), "utf8")),
			this.base,
		);
		if (revisionId(manifest) !== revision)
			throw new DeploymentError(422, "Revision digest mismatch");
		if (this.closed) throw new DeploymentError(503, "Launcher stopping");
		const child = fork(
			fileURLToPath(new URL("./remote-child.js", import.meta.url)),
			[dir, check ? "check" : "serve"],
			{
				execArgv: [],
				stdio: ["ignore", "ignore", "ignore", "ipc"],
				serialization: "advanced",
				detached: true,
				env: {
					...process.env,
					LEITWERK_RUNTIME_LANE: "dist",
					LEITWERK_DEV_TOKEN: undefined,
					LEITWERK_DEV_TOKEN_SHA256: undefined,
				},
			},
		);
		this.candidate = child;
		child.once("exit", () => {
			// A crash must not leave the old worker process group serving from retired files.
			signalProcessGroup(child, "SIGKILL");
			if (this.active?.process === child) {
				this.previous = revision;
				this.active = undefined;
				this.advance();
			}
		});
		try {
			// A Secret volume can rotate between checking, starting and recovering.
			// Every child must use the exact configuration approved at launcher startup.
			const response = reply(child, { stage: check ? "Preflight" : "Startup", manifest });
			child.send(this.operator);
			const result = await response;
			if (result !== (check ? "checked" : "ready") || this.closed)
				throw new DeploymentError(422, "Unexpected startup response");
			if (!check) this.active = { process: child, revision };
		} finally {
			this.candidate = undefined;
			if (this.active?.process !== child) await stopAttached(child, { graceMs: 2000 });
		}
	}

	private async retire() {
		const serving = this.active;
		if (!serving) return;
		const child = serving.process;
		await pauseChild(child);
		this.previous = serving.revision;
		this.active = undefined;
		const ended = waitForSuccess(child, AbortSignal.timeout(30_000));
		child.send("shutdown");
		if (!(await ended)) {
			await stopAttached(child);
			this.advance();
			throw new DeploymentError(503, "Unclean shutdown. Check session state before restarting");
		}
	}

	check(revision: string) {
		return this.exclusive(async () => {
			await this.boot(revision, true);
			this.checked.add(revision);
		});
	}

	activate(revision: string, generation: string) {
		return this.exclusive(async () => {
			if (this.generation !== generation || !this.checked.has(revision))
				throw new DeploymentError(409, "Stale or unchecked revision");
			if (this.active?.revision === revision) return;
			const old = this.active?.revision;
			await this.retire();
			this.advance();
			try {
				await this.boot(revision, false);
			} catch (error) {
				if (old && !this.closed) {
					const startup = error instanceof DeploymentError ? error.message : "Startup failed";
					try {
						// The failed start may already have migrated storage. Never restore an old database.
						await this.boot(old, true);
						await this.boot(old, false);
					} catch (recovery) {
						const reason = recovery instanceof DeploymentError ? recovery.message : "Launch failed";
						throw new DeploymentError(
							503,
							`${startup}. Recovery unsuccessful. ${reason}. Storage preserved for inspection`,
						);
					}
					throw new DeploymentError(422, `${startup}. Previous revision restored`);
				}
				throw error;
			}
		});
	}

	stop(generation: string) {
		return this.exclusive(async () => {
			if (this.generation !== generation)
				throw new DeploymentError(409, "Session changed. Refusing stale stop");
			await this.retire();
			this.advance();
		});
	}

	async shutdown() {
		this.closed = true;
		const child = this.active?.process;
		if (this.candidate) await stopAttached(this.candidate, { graceMs: 2000 });
		if (child?.connected) {
			const ended = waitForSuccess(child, AbortSignal.timeout(25_000));
			child.send("shutdown");
			if (!(await ended)) await stopAttached(child, { graceMs: 1000 });
		}
	}
}
