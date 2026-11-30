import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import type {
	PublicationContext,
	PublicationState,
} from "@leitwerk-dev/coding/repository-change-publication";
import { CI_FAILURE_TOOL, type CiFailureSupersededResult } from "./ci-failure-transfer.js";
import type { GitLabJob } from "./client.js";

type Failure = {
	status: "ready";
	pipelineId: number;
	pipelineUrl: string;
	pipelineSha: string;
	headSha: string;
	jobs: GitLabJob[];
};

type ListResult = Failure | CiFailureSupersededResult;
type OpenResult = { status: "ready"; handle: string } | CiFailureSupersededResult;

/** @internal */
export type PrepareGitLabCiFailureResult =
	| { /** @internal */ status: "ready" /** @internal */; manifest: string }
	| CiFailureSupersededResult;

async function directory(path: string) {
	await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "EEXIST") throw error;
	});
	if (!(await lstat(path)).isDirectory()) throw new Error("CI failure path is not a directory");
	return path;
}

async function writeAtomically(
	path: string,
	write: (file: Awaited<ReturnType<typeof open>>) => Promise<void>,
) {
	const temporary = `${path}.${randomUUID()}.partial`;
	const file = await open(temporary, "wx", 0o600);
	try {
		try {
			await write(file);
		} finally {
			await file.close();
		}
		await rename(temporary, path);
	} finally {
		await rm(temporary, { force: true });
	}
}

/** @internal */
export async function prepareGitLabCiFailure(
	ctx: Pick<PublicationContext<unknown>, "workspaceRoot" | "callIntegrationTool">,
	current: Pick<PublicationState, "headSha" | "pipeline">,
	projectKey: string,
): Promise<PrepareGitLabCiFailureResult> {
	const pipelineId = current.pipeline?.number;
	if (
		!ctx.workspaceRoot ||
		!current.headSha ||
		!Number.isSafeInteger(pipelineId) ||
		!pipelineId ||
		pipelineId < 1
	)
		throw new Error("GitLab CI repair is missing its workspace or pipeline binding");
	const call = (operation: string, args: Record<string, unknown> = {}) =>
		ctx.callIntegrationTool(CI_FAILURE_TOOL, {
			projectKey,
			operation,
			pipelineId,
			headSha: current.headSha,
			...args,
		});
	const failure = (await call("list")) as ListResult;
	if (failure.status === "superseded") return failure;
	if (
		failure.pipelineId !== pipelineId ||
		failure.headSha !== current.headSha ||
		!failure.jobs.length ||
		failure.jobs.some(
			(job) => !Number.isSafeInteger(job.id) || job.id < 1 || job.status !== "failed",
		)
	)
		throw new Error("GitLab did not return failed jobs for the expected pipeline and MR head");

	const root = await directory(join(ctx.workspaceRoot, "ci-failure"));
	// Pipeline IDs are installation-local; coordinated projects may use different installations.
	const project = await directory(join(root, `project-${encodeURIComponent(projectKey)}`));
	const path = await directory(join(project, String(pipelineId)));
	const jobs: {
		id: number;
		name: string;
		url: string;
		failureReason?: string;
		trace: string;
		sizeBytes: number;
	}[] = [];
	for (const job of failure.jobs) {
		const name = `job-${job.id}.log`;
		let sizeBytes = 0;
		const opened = (await call("open", { jobId: job.id })) as OpenResult;
		if (opened.status === "superseded") return opened;
		try {
			await writeAtomically(join(path, name), async (file) => {
				while (true) {
					const chunk = (await call("read", { handle: opened.handle, offset: sizeBytes })) as
						| { done: true }
						| { done: false; base64: string };
					if (chunk.done) break;
					const bytes = Buffer.from(chunk.base64, "base64");
					await file.writeFile(bytes);
					sizeBytes += bytes.length;
				}
			});
		} catch (error) {
			throw new Error(`Could not retain the complete GitLab trace for job ${job.id}`, {
				cause: error,
			});
		} finally {
			await call("close", { handle: opened.handle }).catch(() => undefined);
		}
		jobs.push({
			id: job.id,
			name: job.name,
			url: job.web_url,
			failureReason: job.failure_reason,
			trace: name,
			sizeBytes,
		});
	}

	const latest = (await call("list")) as ListResult;
	if (latest.status === "superseded") return latest;
	const jobIds = (evidence: Failure) =>
		evidence.jobs
			.map((job) => job.id)
			.sort((a, b) => a - b)
			.join(",");
	if (latest.pipelineSha !== failure.pipelineSha || jobIds(latest) !== jobIds(failure))
		throw new Error("GitLab failed jobs changed during trace download; retry preparation");

	const { status: _status, jobs: _failedJobs, ...pipeline } = failure;
	const manifest = join(path, "manifest.json");
	await writeAtomically(manifest, (file) =>
		file.writeFile(`${JSON.stringify({ ...pipeline, jobs }, null, 2)}\n`),
	);
	return { status: "ready", manifest };
}
