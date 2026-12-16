import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { addedNames, requireProbe, verifyPublisher } from "./npm-publisher-check.mjs";

const reviewer = "@leitwerk-dev/github-pr-reviewer";
const environment = {
	ACTIONS_ID_TOKEN_REQUEST_URL: "https://issuer.example.test/token?job=1",
	ACTIONS_ID_TOKEN_REQUEST_TOKEN: "runner-secret",
};

describe("new npm workspace detection", () => {
	it("reads only committed manifests and covers additions, renames and private-to-public changes", () => {
		const cwd = mkdtempSync(join(tmpdir(), "npm-names-"));
		const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
		function write(dir: string, value: unknown) {
			mkdirSync(join(cwd, dir), { recursive: true });
			writeFileSync(join(cwd, dir, "package.json"), JSON.stringify(value));
		}
		function tree() {
			git("add", ".");
			return git("write-tree");
		}
		try {
			git("init", "--quiet");
			write(".", { workspaces: ["packages/*", "extensions/*"] });
			write("packages/existing", { name: "@leitwerk-dev/existing" });
			write("packages/old", { name: "@leitwerk-dev/old" });
			write("packages/tool", { name: "@leitwerk-dev/tool", private: true });
			const base = tree();
			write("packages/existing", { name: "@leitwerk-dev/existing", version: "2.0.0" });
			write("packages/old", { name: "@leitwerk-dev/new" });
			write("packages/tool", { name: "@leitwerk-dev/tool" });
			write("extensions/github-pr-reviewer", { name: reviewer, scripts: { prepare: "exit 1" } });
			write("packages/hidden", { private: true });
			write("unrelated/subdirectory", { name: "unrelated" });
			const head = tree();
			write("extensions/github-pr-reviewer", { name: "uncommitted" });
			expect(addedNames(base, head, cwd)).toEqual([
				reviewer,
				"@leitwerk-dev/new",
				"@leitwerk-dev/tool",
			]);
			expect(addedNames(base, base, cwd)).toEqual([]);
			expect(() => addedNames(base, "--help", cwd)).toThrow("Invalid commit");
		} finally {
			rmSync(cwd, { force: true, recursive: true });
		}
	});
});

describe("trusted publisher exchange", () => {
	it("exchanges a GitHub identity for only the new package and returns no credential", async () => {
		const request = vi
			.fn()
			.mockResolvedValueOnce(Response.json({ value: "test-identity" }))
			.mockResolvedValueOnce(Response.json({ token: "test-publisher" }, { status: 201 }));
		await expect(verifyPublisher(reviewer, environment, request)).resolves.toBeUndefined();
		expect(request).toHaveBeenCalledTimes(2);
		const [[url, first], [registry, second]] = request.mock.calls;
		expect(url.searchParams.get("job")).toBe("1");
		expect(url.searchParams.get("audience")).toBe("npm:registry.npmjs.org");
		expect(first.method).toBe("GET");
		expect(first.headers.Authorization).toBe("Bearer runner-secret");
		expect(registry).toBe(
			"https://registry.npmjs.org/-/npm/v1/oidc/token/exchange/package/@leitwerk-dev%2fgithub-pr-reviewer",
		);
		expect(second.method).toBe("POST");
		expect(second.headers.Authorization).toBe("Bearer test-identity");
		expect(first.redirect).toBe("error");
		expect(second.redirect).toBe("error");
	});

	it("rejects a registered reviewer when npm refuses the identity, without logging response data", async () => {
		const request = vi
			.fn()
			.mockResolvedValueOnce(Response.json({ value: "test-identity" }))
			.mockResolvedValueOnce(new Response("secret error response", { status: 404 }));
		await expect(verifyPublisher(reviewer, environment, request)).rejects.toThrow(
			/^@leitwerk-dev\/github-pr-reviewer: npm OIDC exchange returned HTTP 404\. Check the publish\.yml trusted publisher and npm-publish environment\.$/,
		);
	});

	it("rejects missing credentials, malformed responses and names outside the organization", async () => {
		const request = vi.fn();
		for (const name of ["foreign", "@elsewhere/x", "@leitwerk-dev/../../x", [reviewer]])
			await expect(verifyPublisher(name, environment, request)).rejects.toThrow();
		await expect(verifyPublisher(reviewer, {}, request)).rejects.toThrow("OIDC is unavailable");
		expect(request).not.toHaveBeenCalled();
		request
			.mockResolvedValueOnce(Response.json({ value: "test-identity" }))
			.mockResolvedValueOnce(Response.json({}));
		await expect(verifyPublisher(reviewer, environment, request)).rejects.toThrow(
			"npm OIDC exchange did not return",
		);
		request.mockRejectedValueOnce(new Error("secret transport details"));
		await expect(verifyPublisher(reviewer, environment, request)).rejects.toThrow(
			/^@leitwerk-dev\/github-pr-reviewer: GitHub OIDC did not return a credential$/,
		);
	});
});

describe("required PR publisher check", () => {
	const pr = { number: 256, head: { sha: "new" }, base: { sha: "main" } };
	const run = {
		id: 17,
		display_title: "npm publishers #256 new on main",
		conclusion: "success",
		html_url: "run-url",
	};
	it("requires the actual probe job to pass for this revision", async () => {
		const request = vi
			.fn()
			.mockResolvedValueOnce(Response.json({ workflow_runs: [run] }))
			.mockResolvedValueOnce(
				Response.json({ jobs: [{ name: "Verify npm publisher access", conclusion: "success" }] }),
			);
		await requireProbe(pr, "read-only", request);
		expect(request.mock.calls[0][0]).toContain(
			"/actions/workflows/publish.yml/runs?event=pull_request_target&",
		);
		expect(request.mock.calls[1][0]).toContain("/actions/runs/17/jobs");
	});
	it.each(["failure", "skipped", null])("rejects a publisher result of %s", async (conclusion) => {
		const request = vi
			.fn()
			.mockResolvedValueOnce(Response.json({ workflow_runs: [run] }))
			.mockResolvedValueOnce(
				Response.json({ jobs: [{ name: "Verify npm publisher access", conclusion }] }),
			);
		await expect(requireProbe(pr, "read-only", request)).rejects.toThrow("run-url");
	});
	it("rejects proof for a different PR, head or base", async () => {
		const request = vi.fn().mockResolvedValueOnce(
			Response.json({
				workflow_runs: [
					{ ...run, display_title: "npm publishers #255 new on main" },
					{ ...run, display_title: "npm publishers #256 old on main" },
					{ ...run, display_title: "npm publishers #256 new on previous" },
				],
			}),
		);
		await expect(requireProbe(pr, "read-only", request)).rejects.toThrow(
			"Missing npm publisher check",
		);
	});
});
