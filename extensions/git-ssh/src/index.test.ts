import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	coreHostCapabilities,
	SafeLaunchPreparationError,
	type ServerExtensionAPI,
} from "@leitwerk-dev/process-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseProfiles, preflightGitSshAccess } from "./git-ssh-internal.js";
import extension, {
	createGitSshPreparationCheck,
	type GitSshIntegration,
	gitSshIntegration,
} from "./index.js";

const key = "-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----";
const tempDirs: string[] = [];

afterEach(async () => {
	vi.unstubAllEnvs();
	await Promise.all(tempDirs.splice(0).map((directory) => rm(directory, { recursive: true })));
});

async function fakeGit(): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), "leitwerk-fake-git-"));
	tempDirs.push(directory);
	const binary = join(directory, "git");
	await writeFile(
		binary,
		`#!/bin/sh
case " $* " in
  *" push "*) case " $* " in *" --dry-run "*) ;; *) exit 97 ;; esac ;;
esac
case "$*" in
  *deny-read*) echo "repository key is not authorized to read" >&2; exit 128 ;;
  *push*deny-write*) echo "repository key is read-only" >&2; exit 128 ;;
esac
exit 0
`,
		{ mode: 0o700 },
	);
	return binary;
}

describe("git ssh profiles", () => {
	it("parses pinned credential material", () => {
		const profiles = parseProfiles({
			credentials: { default: { private_key: key, known_hosts: "git.example ssh-ed25519 AAAA" } },
		});
		expect(profiles.get("default")).toEqual({
			privateKey: key,
			knownHosts: "git.example ssh-ed25519 AAAA",
		});
	});

	it("checks SSH read and write authorization without pushing", async () => {
		const gitBinary = await fakeGit();
		const material = { privateKey: key, knownHosts: "git.example ssh-ed25519 AAAA" };
		for (const [repository, expected] of [
			["allowed", { ok: true }],
			["deny-read", { ok: false, access: "read" }],
			["deny-write", { ok: false, access: "write" }],
		] as const) {
			await expect(
				preflightGitSshAccess(
					{
						repoLocator: `ssh://git@git.example/${repository}.git`,
						baseBranch: "main",
						requireWrite: true,
					},
					material,
					gitBinary,
				),
			).resolves.toMatchObject(expected);
		}
	});

	it("requires a key and pinned hosts", () => {
		expect(() =>
			parseProfiles({ credentials: { bad: { private_key: key, known_hosts: "" } } }),
		).toThrow("pinned known_hosts");
		expect(() =>
			parseProfiles({
				credentials: { bad: { private_key: "nope", known_hosts: "git.example ssh-ed25519 AAAA" } },
			}),
		).toThrow("OpenSSH private key");
		expect(() =>
			parseProfiles({
				credentials: {
					bad: { private_key: key, known_hosts: "git.example ssh-ed25519 AAAA", read_only: "yes" },
				},
			}),
		).toThrow("read_only must be boolean");
	});

	it("tracks read_only profiles, rejects write preflights, and formats read access errors", async () => {
		let provided: GitSshIntegration | undefined;
		const api = {
			get: (token: unknown) =>
				token === coreHostCapabilities.serverSetup
					? { repositoryCredentials: { register: vi.fn() } }
					: undefined,
			provide(token: unknown, value: GitSshIntegration) {
				if (token === gitSshIntegration) provided = value;
			},
		} as unknown as ServerExtensionAPI;
		extension.setupServer?.(api, {
			credentials: {
				reader: {
					private_key: key,
					known_hosts: "git.example ssh-ed25519 AAAA",
					read_only: true,
				},
				writer: {
					private_key: key,
					known_hosts: "git.example ssh-ed25519 AAAA",
				},
			},
		});
		if (!provided) throw new Error("Expected gitSshIntegration capability");
		expect(provided.isReadOnly?.("reader")).toBe(true);
		expect(provided.isReadOnly?.("writer")).toBe(false);
		await expect(
			provided.preflight({
				credentialRef: "reader",
				repoLocator: "ssh://git@git.example/repo.git",
				baseBranch: "main",
				requireWrite: true,
			}),
		).resolves.toEqual({
			ok: false,
			access: "write",
			detail: "The Git SSH profile is read-only",
		});

		const readCheck = createGitSshPreparationCheck(
			"read",
			{
				sshCredentialRef: "reader",
				repoLocator: "ssh://git@git.example/repo.git",
				baseBranch: "main",
				owner: "team",
				repo: "service",
			},
			() => ({
				profiles: () => ["reader"],
				preflight: async () => ({ ok: false, access: "read", detail: "denied" }),
			}),
		);
		const error = await readCheck
			.run({
				launchConfig: { params: {} },
				signal: new AbortController().signal,
				logger: { info: vi.fn(), warn: vi.fn() },
			})
			.catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(SafeLaunchPreparationError);
		expect((error as SafeLaunchPreparationError).safeSummary).toContain("with read access");
		expect((error as SafeLaunchPreparationError).safeSummary).not.toContain("read/write");
	});

	it.each([
		"GIT_SSH_COMMAND",
		"core.sshCommand",
	])("uses the selected SSH profile when %s is configured in the server environment", async (override) => {
		const directory = await mkdtemp(join(tmpdir(), "leitwerk-profile-ssh-"));
		tempDirs.push(directory);
		await writeFile(
			join(directory, "ssh"),
			`#!/bin/sh
for option in "$@"; do
  case "$option" in UserKnownHostsFile=*) hosts_path="\${option#UserKnownHostsFile=}" ;; esac
done
if [ "$1" = "-F" ] && [ "$2" = "/dev/null" ] && [ "$3" = "-i" ] &&
   [ "$(cat "$4")" = '${key}' ] &&
   [ "$(cat "$hosts_path")" = "git.example.invalid ssh-ed25519 AAAA" ]; then
  echo "managed-profile-selected" >&2
fi
exit 1
`,
			{ mode: 0o700 },
		);
		vi.stubEnv("PATH", `${directory}:${process.env.PATH ?? ""}`);
		vi.stubEnv("GIT_SSH_COMMAND", override === "GIT_SSH_COMMAND" ? "false" : undefined);
		vi.stubEnv("GIT_CONFIG_COUNT", "1");
		vi.stubEnv("GIT_CONFIG_KEY_0", "core.sshCommand");
		vi.stubEnv("GIT_CONFIG_VALUE_0", "false");
		const result = await preflightGitSshAccess(
			{
				repoLocator: "ssh://git@git.example.invalid/profile.git",
				baseBranch: "main",
				requireWrite: false,
			},
			{ privateKey: key, knownHosts: "git.example.invalid ssh-ed25519 AAAA" },
		);
		expect(result).toMatchObject({
			ok: false,
			access: "read",
			detail: expect.stringContaining("managed-profile-selected"),
		});
	});
});
