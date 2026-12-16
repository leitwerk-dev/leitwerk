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

async function retryDelay(error: unknown, tries: number) {
	if (tries >= 3 || (error instanceof DeploymentError && error.status < 500)) throw error;
	await delay(250 * (tries + 1));
}

/** @internal */
export class DeploymentClient {
	private readonly url: URL;
	private unconfirmed?: Upload;
	private owned?: string;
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
				await retryDelay(error, tries);
			}
		}
	}

	private async settled(upload: Upload, response?: Upload) {
		const route = `uploads/${upload.id}`;
		let result = response ?? (await this.status(route));
		while (result.phase === "checking" || result.phase === "activating") {
			await delay(150);
			result = await this.status(route);
		}
		if (
			result.id !== upload.id ||
			result.revision !== upload.revision ||
			result.expectedGeneration !== upload.expectedGeneration
		)
			throw new Error("Unexpected upload from deployment service");
		return result;
	}

	private recordActivation(upload: Upload, result: Upload) {
		this.unconfirmed = undefined;
		// A compatible recovery can restart our own revision with a new
		// generation. A superseded upload can never transfer ownership.
		const recovered =
			result.phase === "rejected" &&
			this.owned === upload.expectedGeneration &&
			upload.active &&
			result.active === upload.active;
		if (result.phase === "active" || recovered) this.owned = result.generation;
		else if (result.generation !== this.owned) this.owned = undefined;
	}

	/** Reconnect by original upload ID even when a later push has identical bytes. @internal */
	async reconcileActivation() {
		const upload = this.unconfirmed;
		if (upload) {
			try {
				this.recordActivation(upload, await this.settled(upload));
			} catch (error) {
				if (!(error instanceof DeploymentError && error.status === 404)) throw error;
				// The uploader expired or lost this transfer. Never infer ownership.
				this.unconfirmed = undefined;
				this.owned = undefined;
			}
		}
		return this.owned;
	}

	private async change(upload: Upload, action: "check" | "activate"): Promise<Upload> {
		const route = `uploads/${upload.id}`;
		const { revision, expectedGeneration } = upload;
		if (action === "activate") this.unconfirmed = upload;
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
		result = await this.settled(upload, result);
		if (action === "activate") this.recordActivation(upload, result);
		if (result.phase === "checked" && action === "activate" && result.error)
			throw new DeploymentError(423, result.error);
		if (result.phase !== (action === "check" ? "checked" : "active"))
			throw new Error(`${result.revision.slice(0, 12)} ${result.error ?? result.phase}`);
		return result;
	}

	activate(upload: Upload) {
		return this.change(upload, "activate");
	}

	push(revision: ExportedRevision): Promise<Upload>;
	push(revision: ExportedRevision, stale: () => boolean): Promise<Upload | undefined>;
	async push({ manifest, blobs }: ExportedRevision, stale: () => boolean = () => false) {
		await this.reconcileActivation();
		const revision = revisionId(manifest);
		let u = await this.request<Upload>("uploads", manifest);
		if (u.revision !== revision) throw new Error("The uploader computed a different revision");
		if (u.generation !== this.owned) this.owned = undefined;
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
				await retryDelay(error, tries);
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
