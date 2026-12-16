import { describe, expect, it, vi } from "vitest";
import { sourceValidation } from "./release-validation.ts";

const repo = "leitwerk-dev/leitwerk";
const source = "a".repeat(40);
const tip = "b".repeat(40);
const earlier = "c".repeat(40);
const direct = {
	id: 41,
	head_sha: source,
	head_branch: "main",
	head_repository: { full_name: repo },
	event: "push",
	conclusion: "success",
};
const run = { ...direct, id: 42, head_sha: tip };
const job = { name: `Validate release source ${source}`, head_sha: tip, conclusion: "success" };

describe("Release source eligibility", () => {
	it("requires an exact successful main push when one exists", () => {
		const read = vi.fn().mockReturnValue([{ workflow_runs: [direct] }]);
		expect(sourceValidation(repo, [tip, source], read)(source)).toBe("success");
		expect(read).toHaveBeenCalledTimes(1);
		expect(read.mock.calls[0][0]).toContain("workflows/ci.yml/runs?event=push&branch=main");
		expect(read.mock.calls[0][0]).toContain(`head_sha=${source}`);
	});

	it.each([
		"failure",
		"cancelled",
		"skipped",
		null,
	])("cannot replace an existing %s push with a backfill", (conclusion) => {
		const read = vi.fn().mockReturnValue([{ workflow_runs: [{ ...direct, conclusion }] }]);
		expect(sourceValidation(repo, [tip, source], read)(source)).toBe("blocked");
		expect(read).toHaveBeenCalledTimes(1);
	});

	it("accepts only the exact successful matrix job, independently of sibling failures", () => {
		const read = vi
			.fn()
			.mockReturnValueOnce([{ workflow_runs: [] }])
			.mockReturnValueOnce([{ workflow_runs: [{ ...run, conclusion: "failure" }] }])
			.mockReturnValueOnce([
				{ jobs: [{ ...job, conclusion: "failure", name: "another commit" }] },
				{ jobs: [job] },
			]);
		expect(sourceValidation(repo, [tip, source], read)(source)).toBe("success");
		expect(read.mock.calls[1][0]).toContain(
			"workflows/release-sources.yml/runs?event=push&branch=main",
		);
		expect(read.mock.calls[2][0]).toContain("actions/runs/42/jobs?filter=latest");
	});

	it.each([
		{ ...run, head_branch: "topic" },
		{ ...run, head_repository: { full_name: "fork/leitwerk" } },
		{ ...run, event: "pull_request" },
		{ ...run, event: "workflow_dispatch" },
		{ ...run, head_sha: "d".repeat(40) },
		{ ...run, head_sha: earlier },
		{ ...run, head_sha: source },
	])("rejects validation from an unrelated run %#", (other) => {
		const read = vi
			.fn()
			.mockReturnValueOnce([{ workflow_runs: [] }])
			.mockReturnValueOnce([{ workflow_runs: [other] }]);
		expect(sourceValidation(repo, [tip, source, earlier], read)(source)).toBe("missing");
		expect(read).toHaveBeenCalledTimes(2);
	});

	it.each([
		{ ...job, head_sha: earlier },
		{ ...job, name: `Validate release source ${earlier}` },
		{ ...job, name: "Full validation" },
		{ ...job, conclusion: "failure" },
		{ ...job, conclusion: "skipped" },
		{ ...job, conclusion: null },
	])("ignores stale, skipped or failed jobs %#", (other) => {
		const read = vi
			.fn()
			.mockReturnValueOnce([{ workflow_runs: [] }])
			.mockReturnValueOnce([{ workflow_runs: [run] }])
			.mockReturnValueOnce([{ jobs: [other] }]);
		expect(sourceValidation(repo, [tip, source], read)(source)).toBe("missing");
	});

	it("never accepts a source check as proof for the tooling revision", () => {
		const read = vi
			.fn()
			.mockReturnValue([{ workflow_runs: [{ ...direct, event: "pull_request" }, direct] }]);
		expect(sourceValidation(repo, [tip, source], read)(tip)).toBe("missing");
		expect(read).toHaveBeenCalledTimes(1);
	});

	it("propagates GitHub errors rather than treating an outage as missing CI", () => {
		const read = vi.fn().mockImplementation(() => {
			throw new Error("unavailable");
		});
		expect(() => sourceValidation(repo, [tip, source], read)(source)).toThrow("unavailable");
	});
});
