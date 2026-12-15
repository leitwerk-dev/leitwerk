import { createRepositoryChangeProcess } from "@leitwerk-dev/coding";
import { commitAndPushWorkBranch } from "@leitwerk-dev/coding/finalization-git";
import {
	createRepositoryChangeParamsCodec,
	normalizeRepositoryChangeParamsInput,
	type RepositoryChangeLaunchParams,
} from "@leitwerk-dev/coding/repository-change-launch";
import type { RepositoryChangeState } from "@leitwerk-dev/coding/repository-change-state";
import { automaticTurn, requiredString } from "@leitwerk-dev/process-sdk";

export const sandboxRepositoryChangeProcessId = "sandbox_repository_change_process";
export type SandboxRepositoryChangeParams = RepositoryChangeLaunchParams;

const paramsCodec = createRepositoryChangeParamsCodec<SandboxRepositoryChangeParams>({
	normalize: (value) => normalizeRepositoryChangeParamsInput(value, "Sandbox Repository Change"),
});

const publishTurnId = "publish_work_branch";
const publish = automaticTurn<SandboxRepositoryChangeParams, RepositoryChangeState>({
	description: "Publish feature branch",
	run: (ctx) => {
		const repo = ctx.repo.get("repo");
		const published = commitAndPushWorkBranch({
			repoPath: repo.fsPath,
			workBranch: repo.workBranch,
			commitMessage:
				ctx.state.finalization.commitMessages?.repo ??
				ctx.state.finalization.generatedCommitMessage ??
				"",
			gitIdentity: { name: "Sandbox Developer", email: "developer@sandbox.invalid" },
		});
		return { outcome: "published", params: published };
	},
	outcomes: {
		published: {
			description: "Feature branch published",
			complete: true,
			parameters: {
				headSha: requiredString("Published feature-branch HEAD"),
				pushTarget: requiredString("Published remote branch"),
			},
		},
	},
});

export const sandboxRepositoryChangeProcess = createRepositoryChangeProcess({
	processId: sandboxRepositoryChangeProcessId,
	displayName: "Sandbox Repository Change",
	paramsCodec,
	publication: { entryTurnId: publishTurnId, turns: { [publishTurnId]: publish } },
}).process;
