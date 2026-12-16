import { execFileSync } from "node:child_process";

type Run = {
	id: number;
	head_sha: string;
	head_branch: string;
	head_repository: { full_name: string };
	event: string;
	conclusion: string | null;
};

type Job = {
	name: string;
	head_sha: string;
	conclusion: string | null;
};

type Page = { workflow_runs: Run[] } | { jobs: Job[] };

function listPages(path: string): Page[] {
	return JSON.parse(
		execFileSync("gh", ["api", "--paginate", "--slurp", path], {
			encoding: "utf8",
			maxBuffer: 32 * 1024 * 1024,
		}),
	);
}

/** @internal Check only main pushes in this repository. A successful child
 * commit, a PR result, or a job in another workflow cannot validate a source. */
export function sourceValidation(
	repository: string,
	// First-parent history, starting with the trusted tooling revision.
	history: string[],
	read = listPages,
) {
	const actions = `repos/${repository}/actions`;
	const positions = new Map(history.map((sha, index) => [sha, index]));
	function runs(workflow: string, query: string) {
		const url = `${actions}/workflows/${workflow}.yml/runs?event=push&branch=main&per_page=100${query}`;
		return read(url).flatMap((page) => {
			if (!("workflow_runs" in page)) throw new Error("Missing GitHub workflow runs");
			return page.workflow_runs.filter(
				(run) =>
					run.event === "push" &&
					run.head_branch === "main" &&
					run.head_repository?.full_name === repository,
			);
		});
	}

	// Fetch each run's jobs at most once while planning a backlog. A successful
	// matrix job stands on its own even if a different commit in that run failed.
	let checks: Run[] | undefined;
	const jobs = new Map<number, Job[]>();
	function checkedSource(source: string) {
		const position = positions.get(source);
		if (!position) return false; // Tooling itself always needs ordinary main CI.
		checks ??= runs("release-sources", "");
		for (const run of checks) {
			const tip = positions.get(run.head_sha);
			if (tip === undefined || tip >= position) continue;
			if (!jobs.has(run.id)) {
				const pages = read(`${actions}/runs/${run.id}/jobs?filter=latest&per_page=100`);
				jobs.set(
					run.id,
					pages.flatMap((page) => {
						if (!("jobs" in page)) throw new Error("Missing GitHub validation jobs");
						return page.jobs;
					}),
				);
			}
			if (
				jobs
					.get(run.id)
					?.some(
						(job) =>
							job.head_sha === run.head_sha &&
							job.name === `Validate release source ${source}` &&
							job.conclusion === "success",
					)
			)
				return true;
		}
		return false;
	}

	return (source: string): "success" | "blocked" | "missing" => {
		const direct = runs("ci", `&head_sha=${source}`).filter((run) => run.head_sha === source);
		if (direct.length) {
			return direct.some((run) => run.conclusion === "success") ? "success" : "blocked";
		}
		return checkedSource(source) ? "success" : "missing";
	};
}
