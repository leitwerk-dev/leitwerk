import { type ExtensionProcessDefinition, emptyParamsCodec } from "@leitwerk-dev/process-sdk";
import { describe, expect, it } from "vitest";
import { createTestProcessInstance } from "../test-helpers/process-model-fixtures.js";
import { RepositoryCredentialService } from "./service.js";

describe("RepositoryCredentialService", () => {
	it("rejects duplicate providers when they are registered", () => {
		const service = new RepositoryCredentialService(new Map());
		const provider = { kind: "git_ssh" as const, resolve: () => null };
		service.register(provider);
		expect(() => service.register(provider)).toThrow("registered more than once");
	});
});

it("authorizes HTTPS material against the project's origin and derives the exact repository scope", () => {
	const processId = "https-test";
	const definition: Pick<ExtensionProcessDefinition, "paramsCodec" | "repositoryCredentials"> = {
		paramsCodec: emptyParamsCodec,
		repositoryCredentials: ({ projects }) =>
			projects.map(({ key }) => ({
				projectKey: key,
				kind: "git_https",
				credentialRef: "https:fixture",
			})),
	};
	const service = new RepositoryCredentialService(new Map([[processId, definition]]));
	service.register({
		kind: "git_https",
		resolve: () => ({ origin: "https://forge.test", username: "oauth2", password: "test-token" }),
	});
	const project = {
		key: "repo",
		repoLocator: "https://forge.test/group/subgroup/repo.git",
		baseBranch: "main",
	};
	const input = { processId, paramsJson: "{}", projects: [project] };
	service.validateLaunch(input);
	expect(
		service.resolveWorkerCredentials({
			process: createTestProcessInstance({ processId, paramsJson: "{}" }),
			projects: [{ ...project, workBranch: null }],
		}),
	).toEqual([
		{
			projectKey: "repo",
			kind: "git_https",
			credentialRef: "https:fixture",
			repositoryUrl: "https://forge.test/group/subgroup/repo.git",
			username: "oauth2",
			password: "test-token",
		},
	]);
	expect(() =>
		service.validateLaunch({
			...input,
			projects: [{ ...project, repoLocator: "https://other.test/group/repo.git" }],
		}),
	).toThrow("scope");
	expect(() =>
		service.validateLaunch({
			...input,
			projects: [{ ...project, repoLocator: "https://user:password@forge.test/group/repo.git" }],
		}),
	).toThrow("credential-free");
});
