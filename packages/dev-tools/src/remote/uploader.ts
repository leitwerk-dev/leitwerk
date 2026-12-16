import { randomUUID, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import * as v from "valibot";
import { type Controller, readJsonBody, respond, service } from "./http.js";
import {
	activationSchema,
	DeploymentError,
	digestPattern,
	generationSchema,
	type Manifest,
	maxManifestBytes,
	parseManifest,
	type RuntimeState,
	revisionId,
	sha256,
	type Upload,
} from "./protocol.js";
import { RevisionStore } from "./store.js";

interface Grant {
	tokenHash: string;
	expiresAt: string;
}
interface Settings extends Grant {
	base: string;
	root: string;
	uiUrl: string;
	target: string;
}
interface Transfer {
	id: string;
	revision: string;
	manifest: Manifest;
	expectedGeneration: string;
	activationGeneration?: string;
	phase: Upload["phase"];
	updated: number;
	error?: string;
}

function authorize(req: IncomingMessage, grant: Grant) {
	const token = /^Bearer ([A-Za-z0-9._~-]{32,512})$/.exec(req.headers.authorization ?? "")?.[1];
	if (
		!token ||
		Date.now() >= Date.parse(grant.expiresAt) ||
		!timingSafeEqual(Buffer.from(sha256(token), "hex"), Buffer.from(grant.tokenHash, "hex"))
	)
		throw new DeploymentError(401, "Invalid or expired deployment grant");
}

/** @internal */
export async function uploadService(options: Settings, runtime: Controller) {
	const { tokenHash, base, uiUrl, target, expiresAt } = options;
	if (!digestPattern.test(tokenHash) || !Number.isFinite(Date.parse(expiresAt)))
		throw new Error("Provide a SHA-256 deployment token hash and an expiration time");
	const store = new RevisionStore(options.root);
	await store.init();
	const uploads = new Map<string, Transfer>();
	function status(u: Transfer, state: RuntimeState): Upload {
		// A later watcher can serve identical bytes. Only this activation (or
		// the recovery it triggered) can confer ownership of a serving process.
		const superseded =
			(u.phase !== "activating" &&
				(u.activationGeneration ?? u.expectedGeneration) !== state.generation) ||
			(u.phase === "active" && state.active !== u.revision);
		return {
			...state,
			id: u.id,
			revision: u.revision,
			expectedGeneration: u.expectedGeneration,
			phase: superseded ? "superseded" : u.phase,
			missing: store.missing(u.manifest),
			error: u.error,
		};
	}

	let outstanding = 0;
	let maintenance: Promise<void> | undefined;
	let changing = false;
	const maintain = async () => {
		const state = await runtime.status();
		// A restarted uploader has no local lock while the launcher finishes a swap.
		if (state.changing) return;
		const pending: Manifest[] = [];
		for (const [id, u] of uploads) {
			if (Date.now() - u.updated > 30 * 60_000 || Date.now() >= Date.parse(expiresAt))
				uploads.delete(id);
			else if (
				u.expectedGeneration === state.generation &&
				(u.phase === "uploading" || u.phase === "checked")
			)
				pending.push(u.manifest);
		}
		await store.prune([state.active, state.previous], pending);
	};

	const server = service(async (req, res) => {
		if (req.method === "GET" && req.url === "/healthz") {
			await runtime.status();
			return respond(res, 200, { ok: true });
		}
		authorize(req, options);
		outstanding++;
		try {
			if (maintenance) await maintenance;
			if (req.method === "GET" && req.url === "/v1/session")
				return respond(res, 200, { ...(await runtime.status()), base, uiUrl, target, expiresAt });
			if (req.method === "POST" && req.url === "/v1/session/stop") {
				const input = v.safeParse(
					v.strictObject({ expectedGeneration: generationSchema }),
					await readJsonBody(req),
				);
				if (!input.success) throw new DeploymentError(400, "Expected an activation generation");
				if (changing) throw new DeploymentError(409, "Deployment in progress");
				return respond(res, 200, await runtime.stop(input.output.expectedGeneration));
			}
			if (req.method === "POST" && req.url === "/v1/uploads") {
				const manifest = parseManifest(await readJsonBody(req, maxManifestBytes), base);
				const state = await runtime.status();
				const u: Transfer = {
					id: randomUUID(),
					revision: revisionId(manifest),
					manifest,
					expectedGeneration: state.generation,
					phase: "uploading",
					updated: Date.now(),
				};
				uploads.set(u.id, u);
				return respond(res, 201, status(u, state));
			}
			const match =
				/^\/v1\/uploads\/([a-f0-9-]+)(?:\/(check|activate|blobs\/([a-f0-9]{64})))?$/.exec(
					req.url ?? "",
				);
			const u = match && uploads.get(match[1]);
			if (!u) throw new DeploymentError(404, "Unknown or expired upload");
			u.updated = Date.now();
			if (req.method === "GET" && !match[2]) {
				// Activation or recovery can finish while the launcher's previous status is in flight.
				const generation = u.activationGeneration;
				let state = await runtime.status();
				if (generation !== u.activationGeneration) state = await runtime.status();
				return respond(res, 200, status(u, state));
			}
			if (req.method === "PUT" && match[3]) {
				if (u.phase !== "uploading") throw new DeploymentError(409, "Upload is sealed");
				const file = u.manifest.files.find((f) => f.sha256 === match[3]);
				if (!file) throw new DeploymentError(404, "Undeclared content");
				await store.receive(file, req);
				return respond(res, 200, { ok: true });
			}
			if (req.method !== "POST" || !["check", "activate"].includes(match[2]))
				throw new DeploymentError(404, "Unknown upload operation");
			const checking = match[2] === "check";
			const body = await readJsonBody(req);
			if (changing) throw new DeploymentError(409, "Deployment in progress");
			if (checking) {
				if (u.phase !== "uploading" || store.missing(u.manifest).length)
					throw new DeploymentError(409, "Incomplete or sealed upload");
			} else {
				const input = v.safeParse(activationSchema, body);
				if (
					u.phase !== "checked" ||
					!input.success ||
					input.output.revision !== u.revision ||
					input.output.expectedGeneration !== u.expectedGeneration
				)
					throw new DeploymentError(
						409,
						"Expected a checked revision and its activation generation",
					);
			}
			changing = true;
			try {
				const state = await runtime.status();
				if (state.changing) throw new DeploymentError(409, "Deployment in progress");
				if (state.generation !== u.expectedGeneration)
					throw new DeploymentError(409, "Stale activation generation. Push again");
				u.phase = checking ? "checking" : "activating";
				u.error = undefined;
				// Keep an observable status even if the submitting client or its gateway disconnects.
				respond(res, 202, status(u, state));
				try {
					await store.assemble(u.revision, u.manifest, state);
					if (checking) {
						await runtime.check(u.revision);
						u.phase = "checked";
					} else {
						const serving = await runtime.activate(u.revision, u.expectedGeneration);
						u.activationGeneration = serving.generation;
						u.phase = "active";
					}
				} catch (error) {
					const phase =
						error instanceof DeploymentError && error.status === 423 ? "checked" : "rejected";
					if (!checking && phase === "rejected") {
						// A compatible recovery can restart the previous revision. Read its
						// identity while this operation still excludes all other activations.
						const recovered = await runtime.status().catch(() => undefined);
						u.activationGeneration = recovered?.generation ?? u.expectedGeneration;
					}
					u.phase = phase;
					u.error =
						error instanceof DeploymentError ? error.message : "Revision could not be prepared";
				}
				u.updated = Date.now();
			} finally {
				changing = false;
			}
		} finally {
			outstanding--;
		}
	});
	const timer = setInterval(() => {
		if (maintenance || outstanding || changing) return;
		maintenance = maintain()
			.catch(() => console.warn("Could not prune the development cache"))
			.finally(() => {
				maintenance = undefined;
			});
	}, 60_000);
	timer.unref();
	server.once("close", () => clearInterval(timer));
	return server;
}
