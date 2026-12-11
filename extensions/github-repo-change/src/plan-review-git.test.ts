import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalGitHubAdapter } from "@leitwerk-dev/github/testing";
import { expect, it, onTestFinished, vi } from "vitest";
import {
	PlanBranchChangedError,
	planBranch,
	planPath,
	publishPlanFile,
	withPlanGit,
} from "./plan-review-git.js";

function planRepository(cleanup: (fn: () => void) => void) {
	const root = mkdtempSync(join(tmpdir(), "leitwerk-plan-push-"));
	cleanup(() => rmSync(root, { recursive: true, force: true }));
	const provider = new LocalGitHubAdapter({
		root,
		baseUrl: "https://github.test",
		seeds: [{ owner: "team", name: "repo" }],
	});
	const repoLocator = provider.repo("team", "repo").repository.ssh_url;
	const branch = planBranch(1);
	provider.git.run(repoLocator, ["branch", branch, "main"]);
	const parent = provider.git.head(repoLocator, branch);
	const project = { repoLocator, key: "repo" };
	const publication = {
		branch,
		parent,
		expected: parent,
		path: planPath(1, "pending"),
		markdown: "Revised plan\n",
		identity: { name: "Leitwerk", email: "leitwerk@example.invalid" },
		message: "Update plan",
	};
	return { git: provider.git, project, publication };
}

it("authors, commits and signs off plan changes with the pinned identity", ({ onTestFinished }) => {
	const { git, project, publication } = planRepository(onTestFinished);
	onTestFinished(() => vi.unstubAllEnvs());
	for (const role of ["AUTHOR", "COMMITTER"]) {
		vi.stubEnv(`GIT_${role}_NAME`, "Ambient Identity");
		vi.stubEnv(`GIT_${role}_EMAIL`, "ambient@example.invalid");
	}
	const commit = withPlanGit(project, (git) => publishPlanFile({ ...publication, git }));
	const identity = "Leitwerk <leitwerk@example.invalid>";
	expect(
		git
			.run(project.repoLocator, [
				"show",
				"-s",
				"--format=%an <%ae>%n%cn <%ce>%n%(trailers:key=Signed-off-by,valueonly)",
				commit,
			])
			.trim()
			.split("\n"),
	).toEqual([identity, identity, identity]);
});

it("requests a refresh when the reviewer advances the branch after clone", ({ onTestFinished }) => {
	const { git, project, publication } = planRepository(onTestFinished);
	const { branch, parent } = publication;
	const remote = project.repoLocator;
	const tree = git.run(remote, ["rev-parse", `${parent}^{tree}`]);
	let reviewer: string | undefined;
	expect(() =>
		withPlanGit(project, (publishGit) => {
			reviewer = git.run(remote, ["commit-tree", tree, "-p", parent, "-m", "Reviewer update"]);
			git.run(remote, ["update-ref", `refs/heads/${branch}`, reviewer, parent]);
			return publishPlanFile({ ...publication, git: publishGit });
		}),
	).toThrow(PlanBranchChangedError);
	expect(git.head(remote, branch)).toBe(reviewer);
});

it("recognizes an identical revision published after clone", ({ onTestFinished }) => {
	const { git, project, publication } = planRepository(onTestFinished);
	let previousPublication: string | undefined;
	const retried = withPlanGit(project, (retryGit) => {
		previousPublication = withPlanGit(project, (publishGit) =>
			publishPlanFile({ ...publication, git: publishGit }),
		);
		return publishPlanFile({ ...publication, git: retryGit });
	});
	expect(retried).toBe(previousPublication);
	expect(git.head(project.repoLocator, publication.branch)).toBe(retried);
});

it("requests a refresh when the reviewer advances the branch before the leased push", ({
	onTestFinished,
}) => {
	const { git, project, publication } = planRepository(onTestFinished);
	const { branch, parent } = publication;
	const remote = project.repoLocator;
	const tree = git.run(remote, ["rev-parse", `${parent}^{tree}`]);
	const reviewer = git.run(remote, ["commit-tree", tree, "-p", parent, "-m", "Reviewer update"]);
	expect(() =>
		withPlanGit(project, (publishGit) =>
			publishPlanFile({
				...publication,
				git(args, input) {
					if (args[0] === "push")
						git.run(remote, ["update-ref", `refs/heads/${branch}`, reviewer, parent]);
					return publishGit(args, input);
				},
			}),
		),
	).toThrow(PlanBranchChangedError);
	expect(git.head(remote, branch)).toBe(reviewer);
});

it("requires an exact confirmation for the new implementation branch", ({ onTestFinished }) => {
	const { git, project, publication } = planRepository(onTestFinished);
	const branch = "leitwerk/issue-1";
	const remote = project.repoLocator;
	let advanced: string | undefined;
	expect(() =>
		withPlanGit(project, (publishGit) =>
			publishPlanFile({
				...publication,
				branch,
				expected: undefined,
				git(args, input) {
					const result = publishGit(args, input);
					if (args[0] === "push") {
						const pushed = git.head(remote, branch);
						const tree = git.run(remote, ["rev-parse", `${pushed}^{tree}`]);
						advanced = git.run(remote, ["commit-tree", tree, "-p", pushed, "-m", "Advance"]);
						git.run(remote, ["update-ref", `refs/heads/${branch}`, advanced, pushed]);
					}
					return result;
				},
			}),
		),
	).toThrow("Could not confirm plan push to leitwerk/issue-1");
	expect(git.head(remote, branch)).toBe(advanced);
});

it("accepts a confirmed publication after losing the push response", ({ onTestFinished }) => {
	const { git, project, publication } = planRepository(onTestFinished);
	const published = withPlanGit(project, (publishGit) =>
		publishPlanFile({
			...publication,
			git(args, input) {
				const result = publishGit(args, input);
				if (args[0] === "push") throw new Error("Lost push response");
				return result;
			},
		}),
	);
	expect(git.head(project.repoLocator, publication.branch)).toBe(published);
	expect(git.run(project.repoLocator, ["show", `${published}:${publication.path}`])).toBe(
		"Revised plan",
	);
});

it.each([
	{ name: "reviewer fast-forward", descendant: true, lostResponse: false },
	{ name: "reviewer fast-forward after response loss", descendant: true, lostResponse: true },
	{ name: "divergent reviewer push", descendant: false, lostResponse: false },
])("confirms the publication against a $name", ({ descendant, lostResponse }) => {
	const { git, project, publication } = planRepository(onTestFinished);
	const { branch, parent } = publication;
	const remote = project.repoLocator;
	let pushed: string | undefined;
	let reviewer: string | undefined;
	const publish = () =>
		withPlanGit(project, (publishGit) =>
			publishPlanFile({
				...publication,
				git(args, input) {
					const result = publishGit(args, input);
					if (args[0] === "push") {
						pushed = git.head(remote, branch);
						const tip = descendant ? pushed : parent;
						const tree = git.run(remote, ["rev-parse", `${tip}^{tree}`]);
						reviewer = git.run(remote, ["commit-tree", tree, "-p", tip, "-m", "Reviewer update"]);
						git.run(remote, ["update-ref", `refs/heads/${branch}`, reviewer, pushed]);
						if (lostResponse) throw new Error("Lost push response");
					}
					return result;
				},
			}),
		);
	if (descendant) {
		const confirmed = publish();
		expect(confirmed).toBe(pushed);
	} else {
		expect(publish).toThrow(PlanBranchChangedError);
	}
	expect(git.head(remote, branch)).toBe(reviewer);
});

it.each([
	false,
	true,
])("preserves the original push error with a failed ref check: %s", (failCheck) => {
	const { project, publication } = planRepository(onTestFinished);
	const failure = new Error("Push denied");
	let pushFailed = false;
	expect(() =>
		withPlanGit(project, (publishGit) =>
			publishPlanFile({
				...publication,
				git(args, input) {
					if (args[0] === "push") {
						pushFailed = true;
						throw failure;
					}
					if (pushFailed && failCheck && args[0] === "ls-remote")
						throw new Error("Unable to read ref");
					return publishGit(args, input);
				},
			}),
		),
	).toThrow(failure);
});
