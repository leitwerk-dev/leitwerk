import { describe, expect, it } from "vitest";
import { endpoint, parseManifest, revisionId, sha256 } from "./protocol.js";

const metadata = {
	path: "node_modules/example/package.json",
	size: 2,
	sha256: sha256("{}"),
	mode: 0o644,
};
const file = {
	path: "node_modules/example/dist/index.js",
	size: 1,
	sha256: sha256("1"),
	mode: 0o755,
};
const input = {
	version: 1,
	base: "platform",
	mode: "release",
	sources: ["example"],
	files: [metadata, file],
};

describe("remote development manifests", () => {
	it("binds a digest to the complete layout, executable bit, base and ordered sources", () => {
		const id = (data: object) => revisionId(parseManifest({ ...input, ...data }, "platform"));
		expect(id({ files: [file, metadata] })).toBe(id({}));
		expect(id({ files: [{ ...file, mode: 0o644 }, metadata] })).not.toBe(id({}));
		expect(id({ sources: ["@leitwerk-dev/demo", "example"] })).not.toBe(
			id({ sources: ["example", "@leitwerk-dev/demo"] }),
		);
		expect(() => parseManifest(input, "different")).toThrow("base mismatch");
		expect(() => id({ mode: "local" })).toThrow("Incomplete local core");
	});
	it.each([
		"/etc/passwd",
		"node_modules/example/../keys",
		"node_modules/example/.env",
		"node_modules/example/src/index.js",
		"node_modules/example/src/index.ts",
		"node_modules/example/dist/bad\\name",
		"node_modules/example/node_modules/a/index.js",
		"node_modules/example/dist/a.js.map",
		"node_modules/@leitwerk-dev/server/package.json",
		"node_modules/example//x",
		metadata.path,
		`${metadata.path}/more`,
	])("rejects unsafe or conflicting path %s", (path) => {
		expect(() =>
			parseManifest({ ...input, files: [metadata, { ...file, path }] }, "platform"),
		).toThrow();
	});
	it.each([
		{ link: "/etc/passwd" },
		{ mode: 0o4777 },
		{ size: -1 },
		{ size: 2 ** 30 },
		{ sha256: "abc" },
		{ sha256: metadata.sha256 },
	])("rejects invalid file declarations %j", (changes) => {
		expect(() =>
			parseManifest({ ...input, files: [metadata, { ...file, ...changes }] }, "platform"),
		).toThrow();
	});
	it("requires HTTPS away from loopback and keeps secrets out of the endpoint URL", () => {
		expect(endpoint("https://uploads.example.test/private").href).toBe(
			"https://uploads.example.test/private/",
		);
		expect(endpoint("http://127.0.0.1:8080").hostname).toBe("127.0.0.1");
		for (const url of [
			"https://a:b@example.test",
			"https://example.test?token=x",
			"http://example.test",
			"file:///tmp/dev",
		])
			expect(() => endpoint(url)).toThrow();
	});
});
