import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import {
	chmod,
	copyFile,
	mkdir,
	mkdtempDisposable,
	open,
	readdir,
	readFile,
	rename,
	rm,
	writeFile,
} from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import path from "node:path";
import { DeploymentError, digestPattern, type Manifest, type RuntimeFile } from "./protocol.js";

/** One cache per Pod. Only the uploader mounts this volume read/write. @internal */
export class RevisionStore {
	private readonly cached = new Set<string>();
	private readonly cache: string;
	private readonly releases: string;
	private readonly incoming: string;

	constructor(root: string) {
		this.cache = path.join(root, "blobs");
		this.releases = path.join(root, "revisions");
		this.incoming = path.join(root, "incoming");
	}

	async init() {
		for (const directory of [this.cache, this.releases, this.incoming])
			await mkdir(directory, { recursive: true });
		for (const hash of await readdir(this.cache))
			if (digestPattern.test(hash)) this.cached.add(hash);
		for (const file of await readdir(this.incoming))
			await rm(path.join(this.incoming, file), { recursive: true, force: true });
	}

	missing(manifest: Manifest): string[] {
		return [...new Set(manifest.files.map((f) => f.sha256).filter((h) => !this.cached.has(h)))];
	}

	async receive(file: RuntimeFile, req: IncomingMessage) {
		if (req.headers["content-length"] !== String(file.size))
			throw new DeploymentError(422, "File length mismatch");
		const temp = path.join(this.incoming, randomUUID());
		try {
			const hash = createHash("sha256");
			let size = 0;
			{
				await using output = await open(temp, "wx", 0o600);
				for await (const bytes of req) {
					size += bytes.length;
					hash.update(bytes);
					await output.writeFile(bytes);
				}
			}
			if (size !== file.size || hash.digest("hex") !== file.sha256)
				throw new DeploymentError(422, "File digest mismatch");
			await rename(temp, path.join(this.cache, file.sha256));
			this.cached.add(file.sha256);
		} finally {
			await rm(temp, { force: true });
		}
	}

	async assemble(revision: string, manifest: Manifest) {
		if (this.missing(manifest).length) throw new DeploymentError(409, "Upload is incomplete");
		const destination = path.join(this.releases, revision);
		const metadata = JSON.stringify(manifest);
		const saved = await readFile(path.join(destination, "manifest.json"), "utf8").catch(() => null);
		if (saved === metadata) return;
		await using stage = await mkdtempDisposable(path.join(this.incoming, "revision-"));
		for (const file of manifest.files) {
			const target = path.join(stage.path, file.path);
			await mkdir(path.dirname(target), { recursive: true });
			const blob = path.join(this.cache, file.sha256);
			await copyFile(blob, target, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
			const hash = createHash("sha256");
			for await (const bytes of createReadStream(target)) hash.update(bytes);
			if (hash.digest("hex") !== file.sha256) {
				this.cached.delete(file.sha256);
				await rm(blob, { force: true });
				throw new DeploymentError(422, "Corrupt cached file. Resubmit the manifest");
			}
			await chmod(target, file.mode);
		}
		await writeFile(path.join(stage.path, "manifest.json"), metadata);
		await rename(stage.path, destination);
	}

	async prune(retained: Set<string>, pending: Manifest[]) {
		const keep = new Set(pending.flatMap((m) => m.files.map((f) => f.sha256)));
		for (const revision of await readdir(this.releases)) {
			if (!digestPattern.test(revision)) continue;
			const dir = path.join(this.releases, revision);
			if (!retained.has(revision)) {
				await rm(dir, { recursive: true, force: true });
				continue;
			}
			const manifest: Manifest = JSON.parse(
				await readFile(path.join(dir, "manifest.json"), "utf8"),
			);
			for (const file of manifest.files) keep.add(file.sha256);
		}
		for (const hash of this.cached)
			if (!keep.has(hash)) {
				this.cached.delete(hash);
				await rm(path.join(this.cache, hash), { force: true });
			}
	}
}
