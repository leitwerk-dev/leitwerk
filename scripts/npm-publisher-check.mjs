import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { matchesGlob } from "node:path";
import { pathToFileURL } from "node:url";
import { bootstrapManifest } from "./npm-bootstrap.mjs";

const repository = "leitwerk-dev/leitwerk";
const actions = `https://api.github.com/repos/${repository}/actions`;
const probeJob = "Verify npm publisher access";

// The candidate is untrusted. Only read JSON blobs, never check out the PR,
// install its dependencies, run filters or follow links in its tree.
function publicNames(sha, cwd) {
	if (!/^[0-9a-f]{40}$/u.test(sha)) throw new Error("Invalid commit");
	const git = (...args) =>
		execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
	const read = (file) => JSON.parse(git("cat-file", "blob", `${sha}:${file}`));
	const patterns = read("package.json").workspaces.map((dir) => `${dir}/package.json`);
	const names = new Set();
	for (const file of git("ls-tree", "-r", "-z", "--name-only", sha).split("\0")) {
		if (!file.endsWith("/package.json") || !patterns.some((p) => matchesGlob(file, p))) continue;
		const pkg = read(file);
		if (pkg.private !== true) names.add(bootstrapManifest(pkg.name).name);
	}
	return names;
}

/** @internal */
export function addedNames(base, head, cwd = process.cwd()) {
	const existing = publicNames(base, cwd);
	return [...publicNames(head, cwd)].filter((name) => !existing.has(name)).sort();
}

// Never log request URLs, tokens, response bodies or transport errors. The
// registry issues a short-lived package credential, which we discard unused.
async function exchange(url, bearer, method, step, field, request) {
	try {
		const response = await request(url, {
			method,
			headers: { Authorization: `Bearer ${bearer}`, Accept: "application/json" },
			redirect: "error",
			signal: AbortSignal.timeout(30_000),
		});
		if (!response.ok) return { error: `${step} returned HTTP ${response.status}` };
		const value = (await response.json())[field];
		if (typeof value === "string" && value.length) return { value };
	} catch {
		// The error may contain a signed URL.
	}
	return { error: `${step} did not return a credential` };
}

/** @internal */
export async function verifyPublisher(name, env, request = fetch) {
	bootstrapManifest(name);
	const { ACTIONS_ID_TOKEN_REQUEST_URL: url, ACTIONS_ID_TOKEN_REQUEST_TOKEN: token } = env;
	if (!url || !token) throw new Error("GitHub OIDC is unavailable");
	if (!URL.canParse(url) || new URL(url).protocol !== "https:")
		throw new Error("Invalid OIDC endpoint");
	const identity = new URL(url);
	identity.searchParams.set("audience", "npm:registry.npmjs.org");
	const id = await exchange(identity, token, "GET", "GitHub OIDC", "value", request);
	if (id.error) throw new Error(`${name}: ${id.error}`);
	const endpoint = `https://registry.npmjs.org/-/npm/v1/oidc/token/exchange/package/${name.replace("/", "%2f")}`;
	const result = await exchange(endpoint, id.value, "POST", "npm OIDC exchange", "token", request);
	if (result.error) {
		throw new Error(
			`${name}: ${result.error}. Check the publish.yml trusted publisher and npm-publish environment.`,
		);
	}
}

/** @internal */
export async function requireProbe(pr, token, request = fetch) {
	const title = `npm publishers #${pr.number} ${pr.head.sha} on ${pr.base.sha}`;
	async function get(path) {
		const response = await request(`${actions}/${path}`, {
			headers: { Authorization: `Bearer ${token}` },
			redirect: "error",
			signal: AbortSignal.timeout(15_000),
		});
		if (!response.ok)
			throw new Error(`Checking publisher workflow failed (HTTP ${response.status})`);
		return response.json();
	}
	let run;
	for (let page = 1; page <= 10; page++) {
		const { workflow_runs: runs } = await get(
			`workflows/publish.yml/runs?event=pull_request_target&per_page=100&page=${page}`,
		);
		run = runs.find((r) => r.display_title === title);
		if (run || runs.length < 100) break;
	}
	if (!run)
		throw new Error("Missing npm publisher check for this PR revision. Reopen the PR to retry.");
	const { jobs } = await get(`runs/${run.id}/jobs`);
	if (
		run.conclusion !== "success" ||
		!jobs.some((job) => job.name === probeJob && job.conclusion === "success")
	) {
		throw new Error(
			`npm publisher check has not passed. See ${run.html_url} and rerun after fixing registration.`,
		);
	}
}

async function main(mode, env) {
	if (env.GITHUB_REPOSITORY !== repository) throw new Error("Unexpected repository");
	const pr = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8")).pull_request;
	if (mode === "require" && env.GITHUB_EVENT_NAME === "pull_request") {
		const names = addedNames(pr.base.sha, pr.head.sha);
		if (names.length) {
			console.info("Checking publisher access for", names.join(", "));
			await requireProbe(pr, env.GITHUB_TOKEN);
		}
		return;
	}
	if (
		env.GITHUB_EVENT_NAME !== "pull_request_target" ||
		pr.base.ref !== "main" ||
		env.GITHUB_SHA !== pr.base.sha
	)
		throw new Error("Publisher checks must run on the trusted main revision");
	if (mode === "discover") {
		const names = addedNames(pr.base.sha, pr.head.sha);
		appendFileSync(env.GITHUB_OUTPUT, `names=${JSON.stringify(names)}\n`);
	} else if (mode === "probe") {
		const names = JSON.parse(env.NPM_PACKAGE_NAMES);
		if (!Array.isArray(names) || !names.length) throw new Error("Expected new package names");
		for (const name of names) {
			await verifyPublisher(name, env);
			console.info(`Verified npm publisher for ${name}`);
		}
	} else throw new Error("Unknown publisher check");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	await main(process.argv[2], process.env);
}
