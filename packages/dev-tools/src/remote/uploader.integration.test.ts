import { randomUUID } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import path from "node:path";
import { text } from "node:stream/consumers";
import { expect, it, onTestFinished, vi } from "vitest";
import { testWorkspace } from "../../test-workspace.js";
import { type Controller, listen } from "./http.js";
import { DeploymentError, parseManifest, type RuntimeState, sha256 } from "./protocol.js";
import { DeploymentClient } from "./transport.js";
import { uploadService } from "./uploader.js";

function build(script: string, extra?: string) {
	const entries = [
		["package.json", "{}"],
		["dist/index.js", script],
	];
	if (extra) entries.push(["dist/old.js", extra]);
	const files = entries.map(([relative, body]) => ({
		path: `node_modules/example/${relative}`,
		sha256: sha256(body),
		size: Buffer.byteLength(body),
		mode: 0o644,
	}));
	return {
		manifest: parseManifest(
			{ version: 1, base: "test", mode: "release", sources: ["example"], files },
			"test",
		),
		blobs: new Map(entries.map(([, body]) => [sha256(body), Buffer.from(body)])),
	};
}

async function fixture(expiresAt = new Date(Date.now() + 60_000).toISOString()) {
	const { root } = testWorkspace();
	const token = randomUUID();
	const state: RuntimeState = {
		generation: randomUUID(),
		profile: "test",
		changing: false,
		active: null,
		previous: null,
	};
	let busy = false;
	const controller: Controller = {
		status: async () => state,
		check: async () => state,
		async activate(revision) {
			if (busy) throw new DeploymentError(423, "Busy");
			state.previous = state.active;
			state.active = revision;
			state.generation = randomUUID();
			return state;
		},
		stop: async () => state,
	};
	const app = await uploadService(
		{
			root,
			base: "test",
			target: "test",
			uiUrl: "https://ui.test",
			tokenHash: sha256(token),
			expiresAt,
		},
		controller,
	);
	await listen(app, { host: "127.0.0.1", port: 0 });
	onTestFinished(() => app.close());
	const address = app.address();
	if (!address || typeof address === "string") throw new Error("Missing port");
	const url = `http://127.0.0.1:${address.port}`;
	const api = (route: string, method = "GET", body?: unknown) =>
		fetch(`${url}/v1/${route}`, {
			method,
			headers: { authorization: `Bearer ${token}` },
			body: typeof body === "string" ? body : JSON.stringify(body),
		});
	return {
		root,
		state,
		controller,
		api,
		url,
		token,
		client: new DeploymentClient(url, token),
		markBusy: (value: boolean) => {
			busy = value;
		},
	};
}

it("requires a deployment grant before exposing session state or accepting a manifest", async () => {
	const { url } = await fixture();
	expect((await fetch(`${url}/v1/session`)).status).toBe(401);
	expect((await fetch(`${url}/v1/uploads`, { method: "POST", body: "{}" })).status).toBe(401);
	const expired = await fixture(new Date(0).toISOString());
	await expect(expired.client.session()).rejects.toMatchObject({ status: 401 });
});

it("resumes verified files, rejects unknown or corrupt bytes and keeps the previous tree intact", async () => {
	const { client, root, api } = await fixture();
	const first = await client.push(build("a", "old"));
	await client.activate(first);
	const change = build("b");
	const offer = await api("uploads", "POST", change.manifest);
	const { id, missing, revision, expectedGeneration } = await offer.json();
	expect(missing).toEqual([sha256("b")]);
	const route = `uploads/${id}`;
	expect((await api(`${route}/blobs/${sha256("x")}`, "PUT", "x")).status).toBe(404);
	const blob = `${route}/blobs/${sha256("b")}`;
	expect((await api(blob, "PUT", "c")).status).toBe(422);
	expect((await api(blob, "PUT", "different length")).status).toBe(422);
	expect((await api(`${route}/check`, "POST", {})).status).toBe(409);
	expect((await api(`${route}/activate`, "POST", { revision, expectedGeneration })).status).toBe(
		409,
	);
	expect((await api(blob, "PUT", "b")).ok).toBe(true);
	expect((await api(blob, "PUT", "b")).ok).toBe(true);
	expect(await (await api(route)).json()).toMatchObject({ missing: [], active: first.revision });
	const prepared = await client.push(change);
	expect((await api(`uploads/${prepared.id}/blobs/${sha256("b")}`, "PUT", "b")).status).toBe(409);
	await client.activate(prepared);
	const asset = (digest: string) =>
		readFile(path.join(root, "revisions", digest, "node_modules/example/dist/old.js"), "utf8");
	expect(await asset(first.revision)).toBe("old");
	await expect(asset(revision)).rejects.toMatchObject({ code: "ENOENT" });
});

it.each([
	"manifest.json",
	"node_modules/example/dist/index.js",
])("recovers after rejecting a corrupt staged %s", async (file) => {
	const { client, root } = await fixture();
	const candidate = build("expected");
	const staged = await client.push(candidate);
	const target = path.join(root, "revisions", staged.revision, file);
	const original = await readFile(target, "utf8");
	await writeFile(target, "modified");
	await expect(client.push(candidate)).rejects.toThrow(/corrupt/i);
	expect((await client.push(candidate)).phase).toBe("checked");
	expect(await readFile(target, "utf8")).toBe(original);
});

it("keeps completed files and discards a partial request across a disconnect", async () => {
	const { api, root, token, url } = await fixture();
	const { manifest } = build("incomplete");
	const { id } = await (await api("uploads", "POST", manifest)).json();
	const route = `uploads/${id}`;
	const content = sha256("incomplete");
	expect((await api(`${route}/blobs/${sha256("{}")}`, "PUT", "{}")).ok).toBe(true);
	const interrupted = request(`${url}/v1/${route}/blobs/${content}`, {
		method: "PUT",
		headers: { authorization: `Bearer ${token}`, "content-length": 10 },
	});
	interrupted.on("error", () => {});
	const incoming = () => readdir(path.join(root, "incoming"));
	try {
		interrupted.write("inco");
		await vi.waitFor(async () => expect(await incoming()).toHaveLength(1));
	} finally {
		interrupted.destroy();
	}
	await vi.waitFor(async () => expect(await incoming()).toEqual([]));
	expect((await (await api(route)).json()).missing).toEqual([content]);
	expect((await api(`${route}/check`, "POST")).status).toBe(409);
	const resumed = await (await api("uploads", "POST", manifest)).json();
	expect(resumed.missing).toEqual([content]);
	expect((await api(`uploads/${resumed.id}/blobs/${content}`, "PUT", "incomplete")).ok).toBe(true);
	expect((await api(`uploads/${resumed.id}/check`, "POST")).status).toBe(202);
	await vi.waitFor(async () =>
		expect((await (await api(`uploads/${resumed.id}`)).json()).phase).toBe("checked"),
	);
});

it("keeps ownership when a status reply arrives after activation finishes", async () => {
	const { api, client, controller, state } = await fixture();
	const upload = await client.push(build("one"));
	const { id, revision, expectedGeneration } = upload;
	const route = `uploads/${id}`;
	const poll = async () => (await api(route)).json();
	const finish = Promise.withResolvers<void>();
	const activate = controller.activate;
	controller.activate = async (...args) => {
		await finish.promise;
		return activate(...args);
	};
	const accepted = await api(`${route}/activate`, "POST", { revision, expectedGeneration });
	expect(accepted.status).toBe(202);
	// Hold one launcher reply until another poll observes the completed swap.
	vi.spyOn(controller, "status").mockImplementationOnce(async () => {
		const previous = { ...state };
		finish.resolve();
		await vi.waitFor(async () => expect((await poll()).phase).toBe("active"));
		return previous;
	});
	const result = await poll();
	expect(result).toMatchObject({ phase: "active", active: revision, generation: state.generation });
});

it("does not attribute a later activation of identical bytes to a stale watcher", async () => {
	const { api, client } = await fixture();
	const activate = async (script: string) => client.activate(await client.push(build(script)));
	const first = await activate("one");
	await activate("two");
	const latest = await activate("one");
	expect(latest.revision).toBe(first.revision);
	expect(latest.generation).not.toBe(first.generation);
	const status = async (id: string) => (await api(`uploads/${id}`)).json();
	expect(await status(first.id)).toMatchObject({ phase: "superseded" });
	expect(await status(latest.id)).toMatchObject({ phase: "active", generation: latest.generation });
});

it.each([
	false,
	true,
])("recovers ownership after losing all activation responses only for the original generation (replaced: %s)", async (replaced) => {
	const { client, api, token } = await fixture();
	const candidate = build("one");
	const upload = await client.push(candidate);
	let interrupted = true;
	await using proxy = createServer(async (req, res) => {
		const route = (req.url ?? "").slice("/v1/".length);
		// The first activation reaches the uploader, but even polling
		// through this gateway fails until the developer reconnects.
		if (interrupted && req.method === "GET") {
			res.writeHead(503).end("{}");
			return;
		}
		const result = await api(route, req.method, req.method === "GET" ? undefined : await text(req));
		const body = await result.text();
		if (interrupted) res.writeHead(504).end("{}");
		else res.writeHead(result.status).end(body);
	});
	await listen(proxy, { host: "127.0.0.1", port: 0 });
	const address = proxy.address();
	if (!address || typeof address === "string") throw new Error("Missing port");
	const watcher = new DeploymentClient(`http://127.0.0.1:${address.port}`, token);
	await expect(watcher.activate(upload)).rejects.toMatchObject({ status: 503 });
	const first = await client.session();
	expect(first.active).toBe(upload.revision);
	if (replaced) {
		for (const change of [build("two"), candidate])
			await client.activate(await client.push(change));
	}
	interrupted = false;
	expect((await watcher.push(candidate)).active).toBe(upload.revision);
	expect(await watcher.reconcileActivation()).toBe(replaced ? undefined : first.generation);
});

it("preserves the starting revision if the uploader restarts during a launch", async () => {
	const { client, state, root } = await fixture();
	const starting = await client.push(build("starting"));
	// The separate launcher is still starting its child. The new uploader has no lock.
	state.changing = true;
	await expect(client.push(build("next"))).rejects.toMatchObject({ status: 409 });
	expect(await readdir(path.join(root, "revisions"))).toEqual([starting.revision]);
});

it("rebuilds a checked candidate on demand and supersedes competing checks after activation", async () => {
	const { api, client, markBusy, root } = await fixture();
	const first = await client.push(build("one"));
	const next = await client.push(build("two"));
	expect(await readdir(path.join(root, "revisions"))).toEqual([next.revision]);
	markBusy(true);
	await expect(client.activate(first)).rejects.toMatchObject({ status: 423 });
	markBusy(false);
	await client.activate(first);
	expect(await (await api(`uploads/${next.id}`)).json()).toMatchObject({ phase: "superseded" });
	await expect(client.activate(next)).rejects.toMatchObject({ status: 409 });
	expect((await client.session()).active).toBe(first.revision);
	expect(await readdir(path.join(root, "revisions"))).toEqual([first.revision]);
});
