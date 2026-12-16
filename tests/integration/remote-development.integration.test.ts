import { type ChildProcess, spawn } from "node:child_process";
import { hash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtempDisposable, readFile, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { text } from "node:stream/consumers";
import { expect, it, vi } from "vitest";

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
	await exit;
}

it("watches an installed composition, preserves in-flight work and recovers from rejected builds", async () => {
	await using workspace = await mkdtempDisposable(path.join(tmpdir(), "lw-remote-"));
	const root = workspace.path;
	const cli = path.resolve("packages/dev-tools/dist/cli.js");
	const sample = await readFile("docs/examples/first-process.ts", "utf8");
	const [backend, ui, upload] = await Promise.all([freePort(), freePort(), freePort()]);
	const browser = `http://127.0.0.1:${ui}`;
	const deployment = `http://127.0.0.1:${upload}`;
	const modelKey = randomUUID(),
		grant = randomUUID();
	const calls: string[] = [];
	const release = Promise.withResolvers<void>();
	await using gateway = createServer(async (req, res) => {
		const body = await text(req);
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
	const save = (file: string, value: unknown) =>
		writeFile(path.join(root, file), typeof value === "string" ? value : JSON.stringify(value));
	await save("package.json", { name: "fixture", private: true, workspaces: ["ext"] });
	await save("ext/package.json", {
		name: "@example/author",
		version: "0.1.0",
		type: "module",
		scripts: { build: "tsc -p tsconfig.json" },
		leitwerk: { extension: { source: "./src/index.ts", import: "./dist/index.js" } },
	});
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
	await edit(sample);
	await save("leitwerk.composition.yaml", {
		version: 1,
		runtime_config: "./local.yaml",
		extensions: ["./ext"],
	});
	await save("local.yaml", { extension_loading: { sources: ["@leitwerk-dev/models"] } });
	await save("test.yaml", {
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
		LEITWERK_DEV_ROOT: path.join(root, "files"),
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
	const wait = (fn: () => boolean | Promise<boolean>) =>
		vi.waitFor(async () => expect(await fn(), output).toBe(true), {
			timeout: 30_000,
			interval: 100,
		});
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
		expect(result.ok, JSON.stringify(launched)).toBe(true);
		return launched.launchRunId;
	};
	const instance = async (id: string) => {
		const { launchRun } = await (await fetch(`${browser}/api/launch-runs/${id}`)).json();
		if (!launchRun.instanceId) return undefined;
		const proc = await (await fetch(`${browser}/api/processes/${launchRun.instanceId}`)).json();
		return proc.process;
	};
	const reviewed = async (id: string) => (await instance(id))?.selectedTurnId === "review";
	try {
		start("dev:runtime", {
			...serviceEnv,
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
		expect(a.active).toBeTruthy();
		expect((await fetch(browser)).headers.get("content-type")).toContain("html");
		expect((await fetch(`${browser}/internal/workers/connect`)).status).toBe(404);

		await edit(`${sample}\nconsole.log(({}).badField);`);
		await wait(() => output.includes("TS2339"));
		expect(await session()).toMatchObject(a);
		await edit(
			`${sample}\nconst absent: unknown = undefined;\nconsole.log((absent as {x:string}).x);`,
		);
		await wait(() => output.includes("Preflight failed (TypeError)"));
		expect(output).toMatch(/at node_modules\/@example\/author\/dist\/index\.js:\d+:\d+/);
		expect(await session()).toMatchObject(a);
		const old = await launch();
		await wait(() => calls.length === 1);

		const changed = sample.replace(
			"prompt: (ctx) => ctx.params.prompt,",
			'prompt: (ctx) => "AFTER_EDIT " + ctx.params.prompt,',
		);
		await edit(changed);
		await wait(() => output.includes("Press Enter to apply."));
		client.stdin.write("\n");
		await wait(() => output.includes("Waiting for active work"));
		expect(await session()).toMatchObject(a);
		release.resolve();
		await wait(() => output.split("Ready ").length === 3);
		const b = await session();
		expect(b.active).not.toEqual(a.active);
		expect(await reviewed(old)).toBe(true);
		const second = await launch();
		await wait(() => reviewed(second));
		expect(calls).toEqual(["original", "edited"]);

		await edit(
			changed.replace(
				"setupCatalog(api) {",
				"setupServer(api) { api.onStart(() => { throw new Error(process.env.TEST_MODEL_API_KEY); }); }, setupCatalog(api) {",
			),
		);
		await wait(() => output.split("Press Enter to apply.").length === 3);
		client.stdin.write("\n");
		await wait(() => output.includes("Previous revision restored"));
		expect((await session()).active).toEqual(b.active);
		expect(await reviewed(old)).toBe(true);
		expect(calls).toHaveLength(2);

		// Code that runs only inside a turn can pass preflight. A reload must not
		// replay the failed attempt or an earlier external write.
		const apply = async (source: string) => {
			const start = output.length;
			await edit(source);
			await wait(() => output.slice(start).includes("Press Enter to apply."));
			client.stdin.write("\n");
			await wait(() => output.slice(start).includes("Ready "));
		};
		await apply(
			sample.replace(
				"prompt: (ctx) => ctx.params.prompt,",
				"prompt: () => (undefined as unknown as { value: string }).value,",
			),
		);
		const failed = await launch();
		await wait(async () => (await instance(failed))?.lifecycleStatus === "error");
		await apply(changed);
		const parked = await instance(failed);
		expect(parked).toMatchObject({ lifecycleStatus: "error", selectedTurnId: "draft" });
		expect(calls).toEqual(["original", "edited"]);
		const retry = await fetch(`${browser}/api/processes/${parked.id}/retry`, { method: "POST" });
		expect(retry.ok).toBe(true);
		await wait(() => reviewed(failed));
		expect(calls).toEqual(["original", "edited", "edited"]);
		expect(output).not.toContain(modelKey);
		expect(output).not.toContain(grant);
		await end(client);
		expect((await session()).active).toBeNull();
	} finally {
		release.resolve();
		for (const child of children.reverse()) await end(child);
	}
}, 120_000);
