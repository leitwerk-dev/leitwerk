import { setTimeout as delay } from "node:timers/promises";
import type { ExportedRevision } from "./export.js";
import {
	DeploymentError,
	endpoint,
	type RuntimeState,
	revisionId,
	type Session,
	type Upload,
} from "./protocol.js";

/** @internal */
export class RejectedUpload extends Error {
	constructor(readonly status: Upload) {
		super(`${status.revision.slice(0, 12)} ${status.error ?? status.phase}`);
	}
}

/** @internal */
export class DeploymentClient {
	private readonly url: URL;
	constructor(
		address: string,
		private readonly token: string,
	) {
		this.url = endpoint(address);
		if (!/^[A-Za-z0-9._~-]{32,512}$/.test(token))
			throw new Error("Supply a deployment grant in LEITWERK_DEV_TOKEN or --token-file");
	}

	private async request<T>(route: string, body?: object): Promise<T> {
		const binary = Buffer.isBuffer(body);
		const response = await fetch(new URL(`v1/${route}`, this.url), {
			method: body === undefined ? "GET" : binary ? "PUT" : "POST",
			headers: {
				authorization: `Bearer ${this.token}`,
				"content-type": binary ? "application/octet-stream" : "application/json",
			},
			body: binary ? new Uint8Array(body) : JSON.stringify(body),
			redirect: "error",
			signal: AbortSignal.timeout(60_000),
		});
		const result = await response.json().catch(() => null);
		if (!response.ok || !result)
			throw new DeploymentError(
				response.status,
				result?.error ?? `Deployment request failed (HTTP ${response.status})`,
			);
		return result as T;
	}

	session() {
		return this.request<Session>("session");
	}

	stop(generation: string) {
		return this.request<RuntimeState>("session/stop", { expectedGeneration: generation });
	}

	private async status(route: string) {
		for (let tries = 0; ; tries++) {
			try {
				return await this.request<Upload>(route);
			} catch (error) {
				if (tries >= 3 || (error instanceof DeploymentError && error.status < 500)) throw error;
				await delay(250 * (tries + 1));
			}
		}
	}

	private async change(upload: Upload, action: "check" | "activate"): Promise<Upload> {
		const route = `uploads/${upload.id}`;
		const { revision, expectedGeneration } = upload;
		let result: Upload;
		try {
			result = await this.request<Upload>(
				`${route}/${action}`,
				action === "check" ? {} : { revision, expectedGeneration },
			);
		} catch (error) {
			if (error instanceof DeploymentError && error.status < 500) throw error;
			// A gateway timeout is ambiguous. Read the operation's status before doing anything else.
			result = await this.status(route);
			if (result.phase === upload.phase && !result.error) throw error;
		}
		while (result.phase === "checking" || result.phase === "activating") {
			await delay(150);
			result = await this.status(route);
		}
		if (result.revision !== revision)
			throw new Error("Unexpected revision from deployment service");
		if (result.phase === "checked" && action === "activate" && result.error)
			throw new DeploymentError(423, result.error);
		if (result.phase !== (action === "check" ? "checked" : "active"))
			throw new RejectedUpload(result);
		return result;
	}

	activate(upload: Upload) {
		return this.change(upload, "activate");
	}

	async push({ manifest, blobs }: ExportedRevision, stale: () => boolean = () => false) {
		const revision = revisionId(manifest);
		let u = await this.request<Upload>("uploads", manifest);
		if (u.revision !== revision) throw new Error("The uploader computed a different revision");
		if (u.active === revision) return u;
		const route = `uploads/${u.id}`;
		const sent = new Set<string>();
		for (let tries = 0; ; tries++) {
			try {
				for (let i = 0; i < u.missing.length; i += 6) {
					if (stale()) return;
					await Promise.all(
						u.missing.slice(i, i + 6).map(async (hash) => {
							const content = blobs.get(hash);
							if (!content) throw new DeploymentError(400, "Uploader requested undeclared content");
							await this.request(`${route}/blobs/${hash}`, content);
							sent.add(hash);
						}),
					);
				}
				break;
			} catch (error) {
				if (tries >= 3 || (error instanceof DeploymentError && error.status < 500)) throw error;
				await delay(250 * (tries + 1));
				u = await this.status(route);
			}
		}
		if (stale()) return;
		console.info(
			`${revision.slice(0, 12)} sent ${sent.size} new files for ${manifest.files.length} paths. Checking in the test environment.`,
		);
		return this.change(u, "check");
	}
}
