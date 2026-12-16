import { hash } from "node:crypto";
import * as v from "valibot";
import { isPackageName } from "../workspace.js";

/** @internal */
export const digestPattern = /^[a-f0-9]{64}$/;
/** @internal */
export const maxManifestBytes = 2 * 1024 * 1024;
/** @internal */
export const maxFileBytes = 64 * 1024 * 1024;
/** @internal */
export const maxRevisionBytes = 256 * 1024 * 1024;
/** @internal */
export const maxFiles = 8192;
const packageName = v.pipe(
	v.string(),
	v.maxLength(214),
	v.check((name: string) => isPackageName(name)),
);
const digest = v.pipe(v.string(), v.regex(digestPattern));
const manifestSchema = v.strictObject({
	version: v.literal(1),
	base: v.pipe(v.string(), v.regex(/^[a-zA-Z0-9._+-]{1,128}$/)),
	mode: v.picklist(["release", "local"]),
	sources: v.pipe(v.array(packageName), v.maxLength(256)),
	files: v.pipe(
		v.array(
			v.strictObject({
				path: v.pipe(v.string(), v.maxLength(1024)),
				mode: v.picklist([0o644, 0o755]),
				size: v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(maxFileBytes)),
				sha256: digest,
			}),
		),
		v.nonEmpty(),
		v.maxLength(maxFiles),
	),
});

/** @internal */
export type Manifest = v.InferOutput<typeof manifestSchema>;
/** @internal */
export type RuntimeFile = Manifest["files"][number];

/** Only errors with fixed, developer-safe messages may cross the deployment boundary. @internal */
export class DeploymentError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

/** @internal */
export function sha256(data: string | Uint8Array): string {
	return hash("sha256", data);
}

/** @internal */
export function revisionId(manifest: Manifest): string {
	return sha256(JSON.stringify(manifest));
}

/** Published JS dependencies can use src/ as their runtime entry point. @internal */
export function excludedFile(file: string, portable: boolean): boolean {
	if (/(^|\/)src(?:\/|$)/i.test(file) && !(portable && /\.(?:[cm]?js|json)$/i.test(file)))
		return true;
	return /(^|\/)(?:\.[^/]*|node_modules|leitwerk(?:\.composition)?\.ya?ml|(?:npm-)?shrinkwrap\.json|package-lock\.json|tsconfig[^/]*\.json)(?:\/|$)|\.(?:map|[cm]?tsx?|tsbuildinfo|pem|key|p12|pfx|sqlite|db|env|log|node)$/i.test(
		file,
	);
}

function invalid(reason: string): never {
	throw new DeploymentError(400, reason);
}

function checkPath(file: string, { mode, sources }: Manifest): string {
	const parts = file.split("/");
	if (
		parts.shift() !== "node_modules" ||
		parts.some(
			(p) => !p || p.startsWith(".") || /[\\:\p{Cc}]/u.test(p) || Buffer.byteLength(p) > 255,
		)
	) {
		invalid("Invalid runtime path");
	}
	const name = parts.splice(0, parts[0]?.startsWith("@") ? 2 : 1).join("/");
	const portable = !name.startsWith("@leitwerk-dev/") && !sources.includes(name);
	if (!isPackageName(name) || !parts.length || excludedFile(parts.join("/"), portable))
		invalid("File outside the runtime layout");
	if (mode === "release" && name.startsWith("@leitwerk-dev/"))
		invalid("Select local core to replace a host package");
	return name;
}

/** Validate the full tree before accepting any bytes. Canonical order also makes the digest portable. @internal */
export function parseManifest(input: unknown, base: string): Manifest {
	const parsed = v.safeParse(manifestSchema, input, { abortEarly: true });
	if (!parsed.success) invalid("Invalid runtime manifest");
	const m = parsed.output;
	if (m.base !== base) throw new DeploymentError(409, "Dependency base mismatch");
	if (new Set(m.sources).size !== m.sources.length) invalid("Duplicate extension source");
	const files = new Set<string>();
	const sizes = new Map<string, number>();
	const packages = new Set<string>();
	let total = 0;
	for (const f of m.files) {
		packages.add(checkPath(f.path, m));
		if (files.has(f.path)) invalid("Duplicate runtime path");
		files.add(f.path);
		if (sizes.has(f.sha256) && sizes.get(f.sha256) !== f.size) invalid("Inconsistent content size");
		sizes.set(f.sha256, f.size);
		total += f.size;
		if (total > maxRevisionBytes) throw new DeploymentError(413, "Revision exceeds the size limit");
	}
	for (const file of files) {
		for (let i = file.indexOf("/"); i >= 0; i = file.indexOf("/", i + 1)) {
			if (files.has(file.slice(0, i))) invalid("Conflicting runtime paths");
		}
	}
	for (const name of [...packages, ...m.sources.filter((n) => !n.startsWith("@leitwerk-dev/"))]) {
		if (!files.has(`node_modules/${name}/package.json`)) invalid("Missing package metadata");
	}
	if (m.mode === "local") {
		for (const entry of [
			"server/dist/index.js",
			"worker/dist/worker-entry.js",
			"ui/dist/index.html",
		]) {
			if (!files.has(`node_modules/@leitwerk-dev/${entry}`)) invalid("Incomplete local core");
		}
	}
	m.files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	if (Buffer.byteLength(JSON.stringify(m)) > maxManifestBytes)
		throw new DeploymentError(413, "Manifest exceeds the size limit");
	return m;
}

/** @internal */
export const generationSchema = v.pipe(v.string(), v.uuid());

/** @internal */
export const activationSchema = v.strictObject({
	revision: digest,
	expectedGeneration: generationSchema,
});

// Never relay exception messages or stacks. The launcher can map this index
// back to a file the developer uploaded, without disclosing any host paths.
const coordinate = v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(99_999_999));
/** @internal */
export const diagnosticKind = v.picklist([
	"Error",
	"SyntaxError",
	"TypeError",
	"ReferenceError",
	"DuplicateExtensionIdError",
]);
/** @internal */
export const diagnosticSchema = v.strictObject({
	kind: diagnosticKind,
	location: v.optional(
		v.strictObject({
			index: v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(maxFiles - 1)),
			line: coordinate,
			column: coordinate,
		}),
	),
});

/** @internal */
export interface RuntimeState {
	changing: boolean;
	generation: string;
	active: string | null;
	previous: string | null;
	profile: string;
}

/** @internal */
export interface Session extends RuntimeState {
	base: string;
	uiUrl: string;
	target: string;
	expiresAt: string;
}

/** @internal */
export interface Upload extends RuntimeState {
	id: string;
	revision: string;
	expectedGeneration: string;
	phase: "uploading" | "checking" | "checked" | "activating" | "active" | "rejected" | "superseded";
	missing: string[];
	error?: string;
}

/** @internal */
export function endpoint(value: string): URL {
	const url = new URL(value);
	const loopback =
		url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
	if (
		(url.protocol !== "https:" && !loopback) ||
		url.username ||
		url.password ||
		url.search ||
		url.hash
	)
		throw new Error(
			"Use an HTTPS URL without credentials, query or fragment (HTTP is limited to loopback)",
		);
	if (!url.pathname.endsWith("/")) url.pathname += "/";
	return url;
}
