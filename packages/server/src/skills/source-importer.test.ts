import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { verifyCanonicalPiResourceBundle } from "@leitwerk-dev/worker-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { importSkillRepository } from "./source-importer.js";

const execFileAsync = promisify(execFile);

const temporaryDirectories: string[] = [];

afterEach(async () => {
	vi.unstubAllEnvs();
	await Promise.all(
		temporaryDirectories.splice(0).map((root) => rm(root, { recursive: true, force: true })),
	);
});

async function temporaryDirectory(): Promise<string> {
	const root = await mkdtemp(path.join(os.tmpdir(), "leitwerk-skill-import-"));
	temporaryDirectories.push(root);
	return root;
}

describe("skill repository import", () => {
	it("discovers arbitrarily nested skill directories from a Git repository", async () => {
		const root = await temporaryDirectory();
		await mkdir(path.join(root, "skills", "engineering", "review", "references"), {
			recursive: true,
		});
		await mkdir(path.join(root, "skills", "productivity", "planning"), { recursive: true });
		await mkdir(path.join(root, "skills", "not-a-skill"), { recursive: true });
		await writeFile(
			path.join(root, "skills", "engineering", "review", "SKILL.md"),
			"---\nname: Review changes\ndescription: >-\n  Review a\n  branch\n---\n# Review\n",
		);
		await writeFile(
			path.join(root, "skills", "engineering", "review", "references", "rules.md"),
			"Rules\n",
		);
		await writeFile(
			path.join(root, "skills", "productivity", "planning", "SKILL.md"),
			"# Planning\n",
		);
		await execFileAsync("git", ["init", "--quiet", root]);
		await execFileAsync("git", ["-C", root, "add", "."]);
		await execFileAsync("git", [
			"-C",
			root,
			"-c",
			"user.name=Test",
			"-c",
			"user.email=test@example.test",
			"commit",
			"--quiet",
			"-m",
			"fixture",
		]);

		const { stdout: head } = await execFileAsync("git", ["-C", root, "rev-parse", "HEAD"]);
		const imported = await importSkillRepository({
			id: "shared",
			url: root,
			ref: "HEAD",
		});

		expect(imported.commit).toBe(head.trim());
		expect(imported.skills).toEqual([
			expect.objectContaining({
				skillId: "review",
				label: "Review changes",
				description: "Review a branch",
				sourcePath: "skills/engineering/review",
				sourceRevision: head.trim(),
			}),
			expect.objectContaining({
				skillId: "planning",
				label: "Planning",
				description: null,
				sourcePath: "skills/productivity/planning",
				sourceRevision: head.trim(),
			}),
		]);
		const review = imported.skills.find((skill) => skill.skillId === "review");
		if (!review) throw new Error("Expected imported review skill");
		expect(
			verifyCanonicalPiResourceBundle(review.bundle.bytes).map((file) => ({
				path: file.path,
				content: Buffer.from(file.content).toString(),
			})),
		).toEqual([
			{
				path: "skills/review/SKILL.md",
				content:
					"---\nname: Review changes\ndescription: >-\n  Review a\n  branch\n---\n# Review\n",
			},
			{ path: "skills/review/references/rules.md", content: "Rules\n" },
		]);
	});

	it("imports a single skill without exposing the server encryption key to Git", async () => {
		const root = await temporaryDirectory();
		await mkdir(path.join(root, ".pi", "skills", "impeccable"), { recursive: true });
		await writeFile(
			path.join(root, ".pi", "skills", "impeccable", "SKILL.md"),
			"---\nname: Impeccable\ndescription: Refine interfaces\n---\n# Impeccable\n",
		);
		await execFileAsync("git", ["init", "--quiet", root]);
		await execFileAsync("git", ["-C", root, "add", "."]);
		await execFileAsync("git", [
			"-C",
			root,
			"-c",
			"user.name=Test",
			"-c",
			"user.email=test@example.test",
			"commit",
			"--quiet",
			"-m",
			"fixture",
		]);

		const { stdout: head } = await execFileAsync("git", ["-C", root, "rev-parse", "HEAD"]);
		const bin = await temporaryDirectory();
		await writeFile(
			path.join(bin, "git"),
			`#!/bin/sh
[ -z "$LEITWERK_CREDENTIAL_ENCRYPTION_KEY" ] || exit 1
if [ "$1" = "-C" ]; then echo "$3"; else echo "$1"; fi >> "$0.calls"
PATH="\${PATH#*:}" exec git "$@"
`,
			{ mode: 0o755 },
		);
		vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH}`);
		vi.stubEnv("LEITWERK_CREDENTIAL_ENCRYPTION_KEY", "server-only");
		const imported = await importSkillRepository({
			id: "impeccable",
			url: root,
			ref: "HEAD",
			path: ".pi/skills/impeccable",
		});

		const calls = await readFile(path.join(bin, "git.calls"), "utf8");
		for (const command of ["clone", "checkout", "rev-parse"]) expect(calls).toContain(command);
		expect(process.env.LEITWERK_CREDENTIAL_ENCRYPTION_KEY).toBe("server-only");
		expect(imported.commit).toBe(head.trim());
		expect(imported.skills).toEqual([
			expect.objectContaining({
				skillId: "impeccable",
				label: "Impeccable",
				description: "Refine interfaces",
				sourcePath: ".pi/skills/impeccable",
			}),
		]);
	});
});
