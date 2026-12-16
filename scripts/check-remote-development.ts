import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { hash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { copyFile, mkdir, mkdtempDisposable, readdir, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { text } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

async function bind(server: ReturnType<typeof createServer>) {
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Missing port");
	return address.port;
}

async function freePort() {
	await using server = createServer();
	return await bind(server);
}

async function end(child: ChildProcess) {
	if (child.exitCode !== null || child.signalCode !== null) return;
	const exit = once(child, "exit");
	child.kill("SIGTERM");
	const timeout = setTimeout(() => child.kill("SIGKILL"), 30_000);
	try {
		await exit;
	} finally {
		clearTimeout(timeout);
	}
}

/** Exercise the installed CLI, server, UI and worker together on disposable storage. @internal */
export async function checkRemoteDevelopment() {
	await using workspace = await mkdtempDisposable(path.join(tmpdir(), "lw-remote-"));
	const root = workspace.path;
	const cli = path.resolve("packages/dev-tools/dist/cli.js");
	const [backend, ui, upload] = await Promise.all([freePort(), freePort(), freePort()]);
	const browser = `http://127.0.0.1:${ui}`;
	const deployment = `http://127.0.0.1:${upload}`;
	const modelKey = randomUUID(),
		grant = randomUUID();
	const calls: string[] = [];
	const release = Promise.withResolvers<void>();
	const finishWrite = Promise.withResolvers<void>();
	let writing = false;
	await using gateway = createServer(async (req, res) => {
		const body = await text(req);
		if (req.url === "/effect") {
			writing = true;
			await finishWrite.promise;
			res.end();
			return;
		}
		if (req.headers.authorization !== `Bearer ${modelKey}`) {
			res.writeHead(401);
			res.end();
			return;
		}
		calls.push(body.includes("AFTER_EDIT") ? "edited" : "original");
		await release.promise;
		const chunk = (delta: object, finish_reason: string | null) =>
			`data: ${JSON.stringify({ id: randomUUID(), object: "chat.completion.chunk", created: 1, model: "fixture", choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.end(
			`${chunk({ role: "assistant", content: "Draft" }, null) + chunk({}, "stop")}data: [DONE]\n\n`,
		);
	});
	const provider = await bind(gateway);
	await symlink(path.resolve("node_modules"), path.join(root, "node_modules"), "dir");
	await mkdir(path.join(root, "ext/src"), { recursive: true });
	await copyFile("docs/examples/first-process.ts", path.join(root, "ext/src/example.ts"));
	const save = (file: string, value: unknown) =>
		writeFile(path.join(root, file), typeof value === "string" ? value : JSON.stringify(value));
	// This path extension is deliberately outside npm workspaces.
	await save("package.json", { name: "fixture", private: true });
	const author = {
		name: "@example/author",
		version: "0.1.0",
		type: "module",
		leitwerk: { extension: { source: "./src/index.ts", import: "./dist/index.js" } },
	};
	await save("ext/package.json", {
		...author,
		scripts: { build: "rm -rf ./dist && tsc -p tsconfig.json" },
	});
	// The upload must shadow an operator-selected image package with the same name and version.
	const installed = "host/node_modules/@example/author";
	await mkdir(path.join(root, installed, "dist"), { recursive: true });
	await save(`${installed}/package.json`, author);
	await save(`${installed}/dist/index.js`, 'throw new Error("Unpatched image extension loaded")');
	for (const dir of ["host/pinned", "patch", "renamed"]) {
		await mkdir(path.join(root, dir, "dist"), { recursive: true });
		await save(`${dir}/package.json`, {
			...author,
			name: dir === "renamed" ? "@example/renamed" : "@example/pinned",
			leitwerk: { extension: { import: "./dist/index.js" } },
		});
		await save(
			`${dir}/dist/index.js`,
			dir === "patch"
				? 'throw new TypeError("Imported a conflicting package")'
				: "export default { manifest: { id: 'pinned', version: '1' } };",
		);
	}
	await save("ext/tsconfig.json", {
		compilerOptions: {
			target: "ES2023",
			module: "NodeNext",
			types: ["node"],
			strict: true,
			skipLibCheck: true,
			noEmitOnError: true,
			rootDir: "./src",
			outDir: "./dist",
		},
		include: ["src/**/*.ts"],
	});
	const edit = (src: string) => save("ext/src/index.ts", src);
	const sample = (prompt = "ctx.params.prompt", setup = "") => `
import type { LeitwerkExtensionModule } from "@leitwerk-dev/process-sdk";
import example, { firstProcess } from "./example.js";
const draft = firstProcess.turns.draft;
if (draft.kind !== "llm") throw new Error("Expected a draft turn");
draft.prompt = (ctx) => ${prompt};
export default { ...example, setupServer(api) { ${setup} } } satisfies LeitwerkExtensionModule;
`;
	await edit(
		sample(
			undefined,
			`api.events.on("turn_outcome", async () => {
				await fetch("http://127.0.0.1:${provider}/effect", { method: "POST" });
			});`,
		),
	);
	await save("leitwerk.composition.yaml", {
		version: 1,
		runtime_config: "./local.yaml",
		extensions: ["./ext"],
	});
	const localSources = (...extra: string[]) =>
		save("local.yaml", { extension_loading: { sources: ["@leitwerk-dev/models", ...extra] } });
	await localSources();
	await save("test.yaml", {
		extension_loading: {
			sources: [author.name, pathToFileURL(path.join(root, "host/pinned/package.json")).href],
		},
		server: { host: "127.0.0.1", port: backend, base_url: `http://127.0.0.1:${backend}` },
		workers: { runner: "local" },
		storage: {
			sqlite_path: path.join(root, "state/db.sqlite"),
			process_workspaces_dir: path.join(root, "state/work"),
			tree_files_dir: path.join(root, "state/trees"),
		},
		pi: {
			agent_dir: path.join(root, "state/pi"),
			default_model_profile: "test",
			model_profiles: [{ id: "test", provider: "loopback", model_id: "fixture" }],
		},
		extensions: {
			models: {
				custom_gateways: {
					loopback: {
						base_url: `http://127.0.0.1:${provider}/v1`,
						api_key: "env:TEST_MODEL_API_KEY",
						models: [{ id: "fixture" }],
					},
				},
			},
		},
	});
	const serviceEnv = {
		LEITWERK_DEV_ROOT: path.join(root, "host/files"),
		LEITWERK_DEV_SOCKET: path.join(root, "socket"),
		LEITWERK_DEV_UI_URL: browser,
		LEITWERK_UI_PORT: String(ui),
	};
	const children: ChildProcess[] = [];
	let output = "";
	const start = (command: string, settings: NodeJS.ProcessEnv) => {
		const child = spawn(process.execPath, [cli, command], {
			cwd: root,
			env: {
				PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH}`,
				HOME: root,
				TMPDIR: process.env.TMPDIR,
				npm_config_offline: "true",
				...settings,
			},
		});
		children.push(child);
		for (const stream of [child.stdout, child.stderr])
			stream.on("data", (chunk) => {
				output += String(chunk);
			});
		return child;
	};
	const wait = async (fn: () => boolean | Promise<boolean>) => {
		const deadline = Date.now() + 30_000;
		while (!(await fn())) {
			if (Date.now() >= deadline)
				throw new Error(
					`Timed out waiting for development session.\n${output.replaceAll(grant, "[grant]").replaceAll(modelKey, "[key]")}`,
				);
			await delay(100);
		}
	};
	const session = async () => {
		const res = await fetch(`${deployment}/v1/session`, {
			headers: { authorization: `Bearer ${grant}` },
		});
		return res.json() as Promise<{ generation: string; active: string | null }>;
	};
	const launch = async () => {
		const result = await fetch(`${browser}/api/launchers/first_process.start/launch-runs`, {
			method: "POST",
			headers: { "content-type": "application/json", "idempotency-key": randomUUID() },
			body: JSON.stringify({
				title: "Example",
				launcherInput: { prompt: "LOOP_CHECK" },
				modelConfig: { defaultModelProfileId: "test" },
			}),
		});
		const launched = await result.json();
		assert.ok(result.ok, JSON.stringify(launched));
		return launched.launchRunId;
	};
	const instance = async (id: string) => {
		const { launchRun } = await (await fetch(`${browser}/api/launch-runs/${id}`)).json();
		if (!launchRun.instanceId) return undefined;
		const proc = await (await fetch(`${browser}/api/processes/${launchRun.instanceId}`)).json();
		return proc.process;
	};
	const reviewed = async (id: string) => (await instance(id))?.selectedTurnId === "review";
	const scratch = path.join(root, "runtime-tmp");
	await mkdir(scratch);
	try {
		start("dev:runtime", {
			...serviceEnv,
			TMPDIR: scratch,
			LEITWERK_CONFIG_PATH: path.join(root, "test.yaml"),
			LEITWERK_CREDENTIAL_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
			TEST_MODEL_API_KEY: modelKey,
		});
		start("dev:upload", {
			...serviceEnv,
			LEITWERK_DEV_TOKEN_SHA256: hash("sha256", grant),
			LEITWERK_DEV_EXPIRES_AT: new Date(Date.now() + 600_000).toISOString(),
			LEITWERK_DEV_TARGET: "fixture",
			LEITWERK_DEV_UPLOAD_PORT: String(upload),
		});
		await wait(() =>
			fetch(`${deployment}/healthz`)
				.then((r) => r.ok)
				.catch(() => false),
		);
		const client = start("dev:test", { LEITWERK_DEV_TOKEN: grant, LEITWERK_DEV_URL: deployment });
		await wait(() => output.includes("Ready "));
		const a = await session();
		assert.ok(a.active);
		assert.match((await fetch(browser)).headers.get("content-type") ?? "", /html/);
		assert.equal((await fetch(`${browser}/internal/workers/connect`)).status, 404);
		// Kubernetes may replace the mounted Secret. The next check, activation and
		// recovery must use the launcher's original validated configuration.
		await save("test.yaml", {});

		// A later-sorting package can claim the same extension ID under another name.
		for (const [source, message] of [
			["./patch", "An operator path pins this extension"],
			["./renamed", "Preflight failed (DuplicateExtensionIdError)"],
		]) {
			const start = output.length;
			await localSources(source);
			await wait(() => output.slice(start).includes(message));
			assert.deepEqual(await session(), a);
		}
		await localSources();
		await wait(() => output.includes("is already active"));

		await edit(`${sample()}\nconsole.log(({}).badField);`);
		await wait(() => output.includes("TS2339"));
		assert.deepEqual(await session(), a);
		await edit(
			`${sample()}\nconst absent: unknown = undefined;\nconsole.log((absent as {x:string}).x);`,
		);
		await wait(() => output.includes("Preflight failed (TypeError)"));
		assert.match(output, /at node_modules\/@example\/author\/dist\/index\.js:\d+:\d+/);
		assert.deepEqual(await session(), a);
		// The check child cannot run its scratch disposer after an abrupt exit.
		await edit(sample(undefined, "process.exit(1);"));
		await wait(() => output.includes("Preflight failed (child exited)"));
		assert.deepEqual(await session(), a);
		const old = await launch();
		await wait(() => calls.length === 1);

		const check = async (source: string) => {
			const start = output.length;
			await edit(source);
			await wait(() => output.slice(start).includes("Press Enter to apply."));
		};
		await check(sample('"SUPERSEDED " + ctx.params.prompt'));
		const busy = await fetch(`${deployment}/v1/session/stop`, {
			method: "POST",
			headers: { authorization: `Bearer ${grant}`, "content-type": "application/json" },
			body: JSON.stringify({ expectedGeneration: a.generation }),
		});
		assert.equal(busy.status, 423, "a running worker must prevent shutdown");
		release.resolve();
		// The worker has handed the process back for review. The post-commit
		// listener still owns an unfinished external write outside the lock.
		await wait(() => writing);
		assert.ok(await reviewed(old));
		const applyWhileBusy = async () => {
			const start = output.length;
			client.stdin.write("\n");
			await wait(() => output.slice(start).includes("Waiting for active work"));
			assert.deepEqual(await session(), a);
		};
		await applyWhileBusy();
		// A save stops retries for the old edit. Only the new edit should reach the worker.
		const changed = sample('"AFTER_EDIT " + ctx.params.prompt');
		await check(changed);
		await applyWhileBusy();
		finishWrite.resolve();
		await wait(() => output.split("Ready ").length === 3);
		const b = await session();
		assert.notEqual(b.active, a.active);
		assert.ok(await reviewed(old));
		const second = await launch();
		await wait(() => reviewed(second));
		assert.deepEqual(calls, ["original", "edited"]);

		await check(
			sample(undefined, "api.onStart(() => { throw new Error(process.env.TEST_MODEL_API_KEY); });"),
		);
		client.stdin.write("\n");
		await wait(() => output.includes("Previous revision restored"));
		assert.equal((await session()).active, b.active);
		assert.ok(await reviewed(old));
		assert.equal(calls.length, 2);

		// Code that runs only inside a turn can pass preflight. A reload must not
		// replay the failed attempt or an earlier external write.
		const apply = async (source: string) => {
			await check(source);
			const start = output.length;
			client.stdin.write("\n");
			await wait(() => output.slice(start).includes("Ready "));
		};
		await apply(sample("(undefined as unknown as { value: string }).value"));
		const failed = await launch();
		await wait(async () => (await instance(failed))?.lifecycleStatus === "error");
		await apply(changed);
		const parked = await instance(failed);
		assert.equal(parked.lifecycleStatus, "error");
		assert.equal(parked.selectedTurnId, "draft");
		assert.deepEqual(calls, ["original", "edited"]);
		const retry = await fetch(`${browser}/api/processes/${parked.id}/retry`, { method: "POST" });
		assert.ok(retry.ok);
		await wait(() => reviewed(failed));
		assert.deepEqual(calls, ["original", "edited", "edited"]);
		assert.ok(!output.includes(modelKey));
		assert.ok(!output.includes(grant));
		await end(client);
		assert.equal(client.signalCode, null, "dev:test must finish its shutdown handler");
		assert.equal(client.exitCode, 0, "dev:test must exit successfully");
		assert.equal((await session()).active, null);
		assert.deepEqual(
			(await readdir(scratch, { recursive: true })).filter((name) => name.endsWith(".sqlite")),
			[],
			"preflight must dispose its database copies after the candidate closes",
		);
		console.info(
			"[test:parity] Applied an extension override, recovered and retried on the remote development runtime",
		);
	} finally {
		release.resolve();
		finishWrite.resolve();
		for (const child of children.reverse()) await end(child);
	}
}
