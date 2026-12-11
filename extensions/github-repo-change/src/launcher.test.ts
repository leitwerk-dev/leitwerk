import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { LocalGitHubAdapter } from "@leitwerk-dev/github/testing";
import { expect, it } from "vitest";
import { createGitHubRepoChange } from "./index.js";
import { parseProfileBindings } from "./profile-bindings.js";

it("pins server SSH wiring, rejects unknown profiles, and generates a fresh replay branch", async ({
	onTestFinished,
}) => {
	const root = mkdtempSync(path.join(tmpdir(), "github-launcher-"));
	onTestFinished(() => rmSync(root, { recursive: true, force: true }));
	const provider = new LocalGitHubAdapter({
		root: path.join(root, "writer"),
		baseUrl: "https://github.test",
		seeds: [{ owner: "team", name: "repo" }],
	});
	const reviewer = new LocalGitHubAdapter({
		root: path.join(root, "reviewer"),
		baseUrl: "https://github.test",
		botLogin: "reviewer-bot",
		reviewerOnly: true,
		seeds: [{ owner: "team", name: "repo" }],
	});
	const { launcher, process } = createGitHubRepoChange({ docker: false });
	launcher.configure({
		github: {
			profiles: () => ["reviewer", "team"],
			client: (name) => (name === "reviewer" ? reviewer.client() : provider.client()),
		},
		gitSsh: { profiles: () => ["writer"], preflight: async () => ({ ok: true }) },
		profileBindings: parseProfileBindings({
			profile_bindings: { team: { ssh_credential_ref: "writer" } },
		}),
	});
	const ui = launcher.launcher.ui;
	if (!ui?.resolveRelaunchInput) throw new Error("Missing UI replay hook");
	const input = {
		githubProfile: "team",
		repository: "team/repo",
		prompt: "Change readme",
		sshCredentialRef: "attacker",
		skipPlanDecision: true,
		skipSimplification: true,
	};
	expect(ui.resolveDefaults?.({})).toMatchObject({ githubProfile: "team" });
	expect(await ui.resolveOptions?.({ githubProfile: "team" }, {})).toMatchObject({
		githubProfile: [{ value: "team", label: "team" }],
	});
	expect(await ui.resolveLaunchConfig({ ...input, githubProfile: "reviewer" }, {})).toMatchObject({
		ok: false,
		errors: [{ fieldId: "githubProfile", code: "custom_rule" }],
	});
	const first = await ui.resolveLaunchConfig(input, {});
	const second = await ui.resolveLaunchConfig(await ui.resolveRelaunchInput(input, {}), {});
	if (!first.ok || !second.ok) throw new Error("Launch failed");
	expect(first.launchConfig.params).toMatchObject({ sshCredentialRef: "writer", origin: "ui" });
	expect(first.launchConfig.params.workBranch).not.toBe(second.launchConfig.params.workBranch);
	for (const launch of [first, second]) {
		const params = process.paramsCodec.parse(launch.launchConfig.params);
		expect(await launcher.workflow.planDecision?.(params)).toMatchObject({ skip: true });
		expect(await launcher.workflow.simplification?.(params)).toMatchObject({ skip: true });
	}
	const repo = provider.repo("team", "repo");
	const issue = provider.createIssue(repo, { title: "Change readme" });
	provider.setIssueLabel(repo, issue.number, "leitwerk-skip-simplification", "developer");
	const params = {
		...first.launchConfig.params,
		origin: "issue" as const,
		issueNumber: issue.number,
		issueUrl: issue.html_url,
		triggerLabel: "use-leitwerk",
		doneLabel: "done",
	};
	expect(await launcher.workflow.planDecision?.(params)).toMatchObject({ skip: false });
	expect(await launcher.workflow.simplification?.(params)).toMatchObject({ skip: true });
	await expect(
		launcher.workflow.simplification?.({ ...params, issueUrl: "https://other.test/issue/1" }),
	).rejects.toThrow("installation changed");
	expect(first.launchConfig.startTurnId).toBe("generate_plan");
	const repository = (await provider.client().listRepositories())[0];
	expect(first.launchConfig.projects?.[0].settingsRepository).toMatchObject({
		origin: "https://github.test",
		repositoryId: repository.id,
		aliases: expect.arrayContaining([repository.ssh_url]),
	});
	expect(first.launchConfig.projects?.[0].metadata).toMatchObject({
		github: { owner: "team", repo: "repo", profile: "team" },
	});
	expect(await ui.resolveLaunchConfig({ ...input, githubProfile: "unknown" }, {})).toMatchObject({
		ok: false,
		errors: [{ fieldId: "githubProfile", code: "custom_rule" }],
	});
	expect(process.runtime).toMatchObject({ docker: false });
	launcher.configure(null);
	expect(() => ui.resolveDefaults?.({})).toThrow();
});
