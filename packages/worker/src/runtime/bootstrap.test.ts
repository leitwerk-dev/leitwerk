import { describe, expect, it } from "vitest";
import { validateRepositoryCredentials } from "./bootstrap.js";

describe("validateRepositoryCredentials", () => {
	const credential = {
		projectKey: "repo",
		kind: "git_ssh" as const,
		credentialRef: "default",
		privateKey: "key",
		knownHosts: "host key",
	};

	it("requires delivered credentials to exactly match declared requirements", () => {
		expect(() =>
			validateRepositoryCredentials({
				credentials: [credential],
				requirements: [{ projectKey: "repo", kind: "git_ssh", credentialRef: "other" }],
				projectKeys: new Set(["repo"]),
			}),
		).toThrow("exactly satisfy");
		expect(() =>
			validateRepositoryCredentials({
				credentials: [credential],
				requirements: [{ projectKey: "repo", kind: "git_ssh", credentialRef: "default" }],
				projectKeys: new Set(["repo"]),
			}),
		).not.toThrow();
	});
});

it("requires HTTPS credentials to match the authenticated worker project's exact clone URL", () => {
	const credential = {
		projectKey: "repo",
		kind: "git_https" as const,
		credentialRef: "https:fixture",
		repositoryUrl: "https://forge.test/a/b.git",
		username: "oauth2",
		password: "fixture",
	};
	const input = {
		credentials: [credential],
		requirements: [credential],
		projectKeys: new Set(["repo"]),
		projects: [{ key: "repo", repoLocator: credential.repositoryUrl }],
	};
	expect(() => validateRepositoryCredentials(input)).not.toThrow();
	expect(() =>
		validateRepositoryCredentials({
			...input,
			projects: [{ key: "repo", repoLocator: "https://forge.test/a/c.git" }],
		}),
	).toThrow("scope");
	expect(() =>
		validateRepositoryCredentials({ ...input, credentials: [credential, credential] }),
	).toThrow("Duplicate");
	expect(() =>
		validateRepositoryCredentials({
			...input,
			credentials: [{ ...credential, password: "a\npassword=b" }],
		}),
	).toThrow("material");
});
