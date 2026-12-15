import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
} from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import { run } from "./command.js";
import type { DevelopmentOptions } from "./selection.js";

let localGitVars: string[] | undefined;

/** Scope every core command, including Git invoked by npm scripts, to its checkout. @internal */
export function coreEnvironment() {
	// Hooks export repository paths. Keep the caller's Git configuration and credentials.
	localGitVars ??= execFileSync("git", ["rev-parse", "--local-env-vars"], { encoding: "utf8" })
		.trim()
		.split("\n")
		.filter((key) => !key.startsWith("GIT_CONFIG"));
	const env = { ...process.env };
	for (const key of localGitVars) delete env[key];
	delete env.LEITWERK_COMPOSITION_PATH;
	return env;
}

function git(cwd: string, ...args: string[]) {
	return execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		stdio: "pipe",
		env: { ...coreEnvironment(), GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0" },
	}).trim();
}

function releasePin(root: string): string | undefined {
	const file = path.join(root, "leitwerk-base.lock.yaml");
	if (!existsSync(file)) return;
	const sha: unknown = parse(readFileSync(file, "utf8"))?.public_git_sha;
	if (typeof sha === "string" && /^[0-9a-f]{40}$/.test(sha)) return sha;
}

// Release commits carry version changes that should stay out of an upstream PR.
// Only follow the marker when Git independently confirms the parent and its lineage.
function releaseSource(checkout: string, pin: string): string {
	const [parent, ...message] = git(checkout, "show", "-s", "--format=%P%n%B", pin).split("\n");
	const markers = message.filter((line) => line.startsWith("Release-Source:"));
	if (
		/^[0-9a-f]{40}$/.test(parent) &&
		markers.length === 1 &&
		markers[0] === `Release-Source: ${parent}` &&
		git(checkout, "branch", "--remotes", "--contains", parent, "--list", "origin/main")
	)
		return parent;
	return pin;
}

async function cloneCore(root: string, checkout: string, options: DevelopmentOptions) {
	const revision = options.revision ?? releasePin(root);
	if (!revision?.trim() || revision.startsWith("-"))
		throw new Error(
			"A new checkout requires --revision or a release lock containing public_git_sha",
		);
	const repository = options.repository ?? "https://github.com/leitwerk-dev/leitwerk.git";
	// Git records the original URL in the retained checkout's config.
	if (repository.includes("://")) {
		const url = URL.parse(repository);
		const ssh = url && ["ssh:", "git+ssh:", "ssh+git:"].includes(url.protocol);
		if (!url || url.password || (url.username && !ssh) || url.search || url.hash)
			throw new Error("Use a credential-free repository URL and a Git credential helper");
	}
	// A failed fetch must not leave the remote's default branch as a retained checkout.
	mkdirSync(path.dirname(checkout), { recursive: true });
	const temp = mkdtempSync(`${checkout}.clone-`);
	try {
		const env = coreEnvironment();
		await run("git", ["clone", "--no-checkout", "--filter=blob:none", "--", repository, temp], {
			cwd: root,
			env,
		});
		await run("git", ["fetch", "origin", revision], { cwd: temp, env });
		const commit = git(temp, "rev-parse", "--verify", "FETCH_HEAD^{commit}");
		const start = options.revision ? commit : releaseSource(temp, commit);
		await run("git", ["switch", "-c", "development", start], { cwd: temp, env });
		renameSync(temp, checkout);
	} finally {
		rmSync(temp, { recursive: true, force: true });
	}
}

/** @internal */
export async function prepareCheckout(
	root: string,
	directory: string,
	options: DevelopmentOptions,
) {
	// npm ci also clears node_modules inside each consumer workspace.
	if (directory.split(path.sep).includes("node_modules"))
		throw new Error("Core checkout must be separate from installed packages");
	if (!existsSync(directory)) await cloneCore(root, directory, options);
	const checkout = realpathSync(directory);
	if (
		checkout === root ||
		checkout.split(path.sep).includes("node_modules") ||
		realpathSync(git(checkout, "rev-parse", "--show-toplevel")) !== checkout
	)
		throw new Error("Core path must be a separate Git checkout");
	return checkout;
}

/** @internal */
export function coreStatus(root: string, checkout?: string): string {
	const pin = releasePin(root);
	const lines = [checkout ? `Local core: ${checkout}` : "Released npm packages"];
	if (pin) lines.push(`Pinned release: ${pin}`);
	if (checkout) {
		const branch = git(checkout, "branch", "--show-current") || "detached HEAD";
		const head = git(checkout, "rev-parse", "HEAD");
		const dirty = git(checkout, "status", "--porcelain") ? " (dirty)" : "";
		lines.push(`Checkout: ${branch} ${head}${dirty}`);
		if (pin) {
			try {
				const source = releaseSource(checkout, pin);
				const [behind, ahead] = git(
					checkout,
					"rev-list",
					"--left-right",
					"--count",
					`${source}...HEAD`,
				).split(/\s+/);
				lines.push(`Base: ${source} (${ahead} ahead, ${behind} behind)`);
			} catch {
				lines.push("Pinned release is unavailable in this checkout.");
			}
		}
	}
	return lines.join("\n");
}
