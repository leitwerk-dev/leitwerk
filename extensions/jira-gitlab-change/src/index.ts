import { createRepositoryChangeProcess } from "@leitwerk-dev/coding";
import {
	createRepositoryChangePublication,
	readPublicationState,
} from "@leitwerk-dev/coding/repository-change-publication";
import type { RepositoryChangeState } from "@leitwerk-dev/coding/repository-change-state";
import { asUnknownRecord } from "@leitwerk-dev/domain";
import { gitSshIntegration } from "@leitwerk-dev/git-ssh";
import {
	createGitLabPublicationAdapter,
	type GitLabMergeRequest,
	gitlabIntegration,
	gitlabPublicationRequest,
	gitlabRepositoryCredentials,
} from "@leitwerk-dev/gitlab";
import {
	type JiraIssue,
	jiraEligible,
	jiraIntegration,
	jiraIssuePolicy,
	jiraIssueWatcherSource,
	jiraWikiSource,
} from "@leitwerk-dev/jira";
import {
	coreHostCapabilities,
	type LeitwerkExtensionModule,
	scopedSettingsCapability,
} from "@leitwerk-dev/process-sdk";
import { wikiInstructions, wikiToolNames } from "@leitwerk-dev/wiki";
import { topicWikiCapability } from "@leitwerk-dev/wiki/integration";
import {
	createJiraGitLabLauncher,
	type JiraGitLabParams,
	jiraChangePrompt,
	jiraGitLabParamsCodec,
} from "./launch.js";
import { parseJiraModelLabels } from "./models.js";

export * from "./launch.js";

const namespace = "jiraGitLabChange";
const remote = (state: RepositoryChangeState, key: string) =>
	readPublicationState(state, `${namespace}:${key}`);

/** @public */
export function createJiraGitLabChange(options: {
	/** @internal */
	docker: boolean;
	/** Opt into the supported Jira verification transition after all changed MRs merge. @internal */
	verificationOnMerge?: boolean;
	/** Destination for enabled completion transitions. @internal */
	verificationStatus?: "In Verification" | "Ready for Verification";
}) {
	let verificationOnMerge = options.verificationOnMerge ?? false;
	let verificationStatus = options.verificationStatus ?? "In Verification";
	const launcher = createJiraGitLabLauncher();
	const adapter = createGitLabPublicationAdapter<JiraGitLabParams>([], namespace);
	adapter.ensureRequest = async (ctx, initialSubject) => {
		if (!initialSubject) throw new Error("Initial commit subject is required for the MR title");
		const { url } = (await ctx.callIntegrationTool("jira_ensure_remote_link", {
			projectKey: "repo",
			kind: "process",
		})) as { url: string };
		const key = ctx.repo.get("repo").key ?? "repo";
		const description = ctx.state.finalization.pullRequests?.[key]?.description?.trim();
		const footer = `Implements [${ctx.params.issueKey}](${ctx.params.issueUrl})\n\n[Leitwerk process](${url})`;
		const mr = (await ctx.callIntegrationTool("gitlab_ensure_merge_request", {
			projectKey: "repo",
			title: initialSubject,
			body: description ? `${description}\n\n${footer}` : footer,
		})) as GitLabMergeRequest;
		return gitlabPublicationRequest(mr);
	};
	adapter.repositories = (params) =>
		params.repositories.map((repo) => ({
			key: repo.key,
			params: { ...params, ...repo, issueUrl: params.issueUrl },
		}));
	adapter.tools.delivery = [
		...adapter.tools.delivery,
		"jira_get_source_issue",
		"jira_ensure_remote_link",
		"jira_transition_source_issue",
		"jira_finalize_source_issue",
	];
	adapter.sourceCancelled = async (ctx) =>
		!jiraEligible(
			(await ctx.callIntegrationTool("jira_get_source_issue", {
				projectKey: ctx.params.repositories[0].key,
			})) as JiraIssue,
			ctx.params.jiraTriggerLabel,
		);
	adapter.linkIssue = async (ctx) => {
		await ctx.callIntegrationTool("jira_ensure_remote_link", {
			projectKey: "repo",
			kind: "merge_request",
		});
	};
	adapter.reconcileTerminal = async () => {};
	adapter.reconcileAll = async (ctx, results, cancelled) => {
		const created = results.filter(({ current }) => !current.noChanges);
		const merged = created.filter(({ current }) => current.delivery.terminalPullRequest?.merged);
		const done = !cancelled && created.length > 0 && merged.length === created.length;
		const projectKey = ctx.params.repositories[0].key;
		if (done && verificationOnMerge)
			await ctx.callIntegrationTool("jira_transition_source_issue", {
				projectKey,
				targetStatus: verificationStatus,
			});
		if (!cancelled)
			await ctx.callIntegrationTool("jira_finalize_source_issue", {
				projectKey,
				done,
				writeKey: "delivery-labels",
			});
	};
	const publication = createRepositoryChangePublication(adapter);
	publication.fragment.watcher({
		id: "use_leitwerk",
		label: "Jira use-leitwerk issues",
		description: "Coordinate changes across component-mapped GitLab repositories",
		source: jiraIssueWatcherSource,
		resolveLaunchConfig: launcher.resolve,
		preparationChecks: launcher.checks,
	});
	const { process } = createRepositoryChangeProcess<JiraGitLabParams>({
		processId: "jira_gitlab_change_process",
		displayName: "Jira GitLab Change",
		paramsCodec: jiraGitLabParamsCodec,
		publication,
		workflow: {
			multiRepository: true,
			refreshTargetBeforeImplementation: true,
			async planDecision(params) {
				const issue = await launcher.readIssue(params);
				return {
					skip:
						jiraEligible(issue, params.jiraTriggerLabel) &&
						issue.fields.labels.includes("leitwerk-skip-plan-decision"),
					reason: "Jira label",
				};
			},
			async simplification(params) {
				const issue = await launcher.readIssue(params);
				return {
					skip: issue.fields.labels.includes("leitwerk-skip-simplification"),
					reason: "Jira source labels",
				};
			},
			planBypassSource: jiraIssuePolicy(({ params, state }) => ({
				profile: params.jiraProfile,
				baseUrl: params.jiraBaseUrl,
				issueId: params.issueId,
				triggerLabel: params.jiraTriggerLabel,
				planRevision: state.routing?.plan?.planRevision,
				mode: "plan_bypass",
			})),
		},
		repositoryCredentials: ({ params }) => {
			if (params.startup) throw new Error("Jira repository bindings are not resolved");
			return params.repositories.flatMap((repo) =>
				repo.sshProfile
					? [{ projectKey: repo.key, kind: "git_ssh" as const, credentialRef: repo.sshProfile }]
					: gitlabRepositoryCredentials(repo.gitlabProfile, [repo]),
			);
		},
	});
	process.runtime = { ...process.runtime, developmentTools: true, docker: options.docker };
	const plan = process.turns.get("generate_plan")?.definition;
	const delivery = process.turns.get("deliver_change")?.definition;
	if (plan?.kind !== "llm" || delivery?.kind !== "automatic")
		throw new Error("Jira change requires planning and delivery turns");
	plan.waitFor = launcher.ready;
	plan.resolveAskQuestions = ({ prepared }) => asUnknownRecord(prepared)?.skipPlanDecision !== true;
	plan.integrationTools = [
		...(plan.integrationTools ?? []),
		"jira_get_source_issue",
		"jira_ensure_remote_link",
		"jira_transition_source_issue",
	];
	const originalPrepare = plan.prepare;
	plan.prepare = async (ctx) => {
		const projectKey = ctx.params.repositories[0].key;
		const issue = (await ctx
			.callIntegrationTool("jira_get_source_issue", { projectKey })
			.catch(() => null)) as JiraIssue | null;
		await ctx.callIntegrationTool("jira_ensure_remote_link", { projectKey, kind: "process" });
		await ctx.callIntegrationTool("jira_transition_source_issue", {
			projectKey,
			targetStatus: "In Progress",
		});
		return {
			...(asUnknownRecord(await originalPrepare?.(ctx)) ?? {}),
			skipPlanDecision: issue?.fields.labels.includes("leitwerk-skip-plan-decision") ?? false,
		};
	};
	const originalDelivery = delivery.run;
	delivery.run = async (ctx) => {
		const result = await originalDelivery(ctx);
		if (result.outcome === "aborted") return result;
		const state = process.stateCodec.parse(result.params?.nextState);
		const published = ctx.params.repositories.map((repo) => remote(state, repo.key));
		if (published.some((current) => current.prNumber)) {
			if (!ctx.callIntegrationTool) throw new Error("Jira integration tools are unavailable");
			// Resumed runs may have marked issueLinked while delivery still used Jira comments.
			await ctx.callIntegrationTool("jira_ensure_remote_link", {
				projectKey: ctx.params.repositories[0].key,
				kind: "process",
			});
			for (const [index, current] of published.entries())
				if (current.prNumber && current.prUrl)
					await ctx.callIntegrationTool("jira_ensure_remote_link", {
						projectKey: ctx.params.repositories[index].key,
						kind: "merge_request",
					});
			if (published.every((current) => current.noChanges || (current.prNumber && current.prUrl)))
				await ctx.callIntegrationTool("jira_transition_source_issue", {
					projectKey: ctx.params.repositories[0].key,
					targetStatus: "In Review",
				});
		}
		return result;
	};
	for (const binding of process.turns.values()) {
		const turn = binding.definition;
		if (turn.kind !== "llm") continue;
		const originalPrompt = turn.prompt;
		const originalTools = turn.resolveIntegrationTools;
		turn.resolveIntegrationTools = (params, state) => [
			...(originalTools?.(params, state) ?? turn.integrationTools ?? []),
			"jira_get_source_issue",
			"jira_get_issue",
			...(params.wikiTopicId ? wikiToolNames : []),
		];
		turn.prompt = async (ctx) =>
			`${await originalPrompt({ ...ctx, params: { ...ctx.params, prompt: jiraChangePrompt(ctx.params.issue) } })}${ctx.params.wikiTopicId ? `\n\n${wikiInstructions}\nWiki: /wiki/${ctx.params.wikiTopicId}` : ""}`;
	}
	const extension: LeitwerkExtensionModule = {
		manifest: {
			id: "jira-gitlab-change",
			version: "0.3.0",
			requires: ["jira", "gitlab", "coding"],
		},
		scopedSettings: { settings: [launcher.mapping] },
		setupCatalog(api) {
			api.registerProcess(process);
		},
		setupServer(api, config) {
			const verification = asUnknownRecord(config)?.verification_on_merge;
			if (verification !== undefined && typeof verification !== "boolean")
				throw new Error("Jira verification_on_merge must be a boolean");
			verificationOnMerge = verification ?? options.verificationOnMerge ?? false;
			const status = asUnknownRecord(config)?.verification_status;
			if (
				status !== undefined &&
				status !== "In Verification" &&
				status !== "Ready for Verification"
			)
				throw new Error(
					"Jira verification_status must be In Verification or Ready for Verification",
				);
			verificationStatus = status ?? options.verificationStatus ?? "In Verification";
			adapter.maintenance?.register(api, process);
			const jira = api.require(jiraIntegration),
				gitlab = api.require(gitlabIntegration),
				settings = api.require(scopedSettingsCapability);
			if (Array.isArray(jira) || Array.isArray(gitlab) || Array.isArray(settings))
				throw new Error("Integration capabilities must be singular");
			const wiki = api.require(topicWikiCapability);
			const host = api.require(coreHostCapabilities.serverSetup);
			if (Array.isArray(wiki) || Array.isArray(host))
				throw new Error("Integration capabilities must be singular");
			wiki.registerProcessSource(process.id, jiraWikiSource(wiki, jira));
			launcher.configure({
				modelLabels: parseJiraModelLabels(config),
				jira,
				gitlab,
				get ssh() {
					const ssh = api.get(gitSshIntegration);
					if (Array.isArray(ssh)) throw new Error("Integration capabilities must be singular");
					return ssh;
				},
				settings,
				wiki,
				publications: host.publications,
			});
			api.onStop(() => launcher.configure(null));
		},
	};
	return {
		/** @internal */
		extension,
		/** @internal */
		process,
		/** @internal */
		launcher,
	};
}

/** @public */
export const { extension: defaultExtension, process: jiraGitLabChangeProcess } =
	createJiraGitLabChange({ docker: true });
export default defaultExtension;
