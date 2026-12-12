import { asUnknownRecord } from "@leitwerk-dev/domain";
import { gitSshIntegration } from "@leitwerk-dev/git-ssh";
import { gitlabIntegration } from "@leitwerk-dev/gitlab";
import {
	createJiraWatcherProjectLookup,
	type JiraIssue,
	type JiraProject,
	jiraIntegration,
	jiraIssueExternalId,
	jiraSplitEligible,
	jiraSplitLabels,
	jiraWatcherTickMs,
	jiraWikiSource,
	presentJiraWatcherScope,
} from "@leitwerk-dev/jira";
import {
	coreHostCapabilities,
	defineProcessWatcherSource,
	type LeitwerkExtensionModule,
	type ProcessLauncherDefinition,
	runDueProcessWatcherChecks,
	scopedSettingsCapability,
	stringArg,
} from "@leitwerk-dev/process-sdk";
import { createPollSchedule, emptyPollResult, parseDurationMs } from "@leitwerk-dev/watcher-utils";
import { topicWikiCapability } from "@leitwerk-dev/wiki/integration";
import type { SplitParams } from "./model.js";
import { createSplitProcess } from "./process.js";
import {
	launchSplit,
	parseSplitOptions,
	registerSplitTools,
	type SplitServices,
} from "./services.js";

let services: SplitServices | null = null;
function configured(): SplitServices {
	if (!services) throw new Error("Jira issue splitting is not configured");
	return services;
}

/** @internal */
type SplitWatcherConfig = Record<string, unknown> & {
	/** @internal */
	pollInterval: string;
};

function presentSplitWatcher(config: SplitWatcherConfig, projects?: readonly JiraProject[]) {
	const scope = presentJiraWatcherScope(config.jiraProjects as string[], projects);
	const labels = jiraSplitLabels.map((label) => `“${label}”`).join(" or ");
	return {
		targetSummary: `Non-subtask issues outside Done in ${scope.summary}, labeled ${labels}`,
		pollInterval: config.pollInterval,
		schedulerTickMs: jiraWatcherTickMs,
		details: [
			{ label: "Jira profile", value: String(config.jiraProfile) },
			{ label: "Projects", value: scope.value },
			{ label: "Trigger labels", value: labels },
			{ label: "Issue type", value: "Subtasks excluded" },
			{ label: "Status", value: "Outside the Done category" },
		],
	};
}

/** @internal */
export const issueSplitSource = defineProcessWatcherSource<
	SplitWatcherConfig,
	Record<string, unknown>
>({
	// Retain the source identity used by existing watcher configurations.
	id: "@leitwerk-dev/jira-epic-split.epic",
	label: "Jira issue split label",
	parseConfig(raw) {
		const config = asUnknownRecord(raw);
		if (
			!config ||
			typeof config.enabled !== "boolean" ||
			!Array.isArray(config.jiraProjects) ||
			!config.jiraProjects.length ||
			config.jiraProjects.some((project) => typeof project !== "string" || !/^\d+$/.test(project))
		)
			throw new Error("Issue split watcher requires enabled and explicit jiraProjects IDs");
		for (const key of ["jiraProfile", "gitlabProfile", "sshProfile"]) stringArg(config, key);
		const pollInterval = config.pollInterval ?? "30s";
		if (typeof pollInterval !== "string" || parseDurationMs(pollInterval, -1) <= 0)
			throw new Error("Invalid issue split pollInterval");
		parseSplitOptions(config);
		return { enabled: config.enabled, config: { ...config, pollInterval } };
	},
	presentConfig: presentSplitWatcher,
});

const launcher: ProcessLauncherDefinition<SplitParams> = {
	id: "jira_epic_split_process.ui_launcher",
	label: "Jira Issue Split",
	description: "Prepare one repository ticket for each applicable GitLab repository",
	visibility: "ui",
	ui: {
		card: {
			title: "Jira Issue Split",
			description:
				"Standardize changes across repositories with reviewed Jira tickets and a shared solution wiki.",
		},
		launchConfigSchema: {
			id: "jira_epic_split",
			title: "Split a Jira issue",
			submitLabel: "Analyze issue",
			fields: [
				{ id: "jiraProfile", label: "Jira profile", kind: "select", required: true },
				{ id: "issue", label: "Issue key", kind: "text", required: true },
				{ id: "gitlabProfile", label: "GitLab profile", kind: "select", required: true },
				{ id: "sshProfile", label: "Git SSH profile", kind: "select", required: true },
				{
					id: "groups",
					label: "GitLab groups",
					kind: "textarea",
					description: "Exact group paths, one per line; includes subgroups.",
				},
				{
					id: "projects",
					label: "Additional GitLab projects",
					kind: "textarea",
					description: "Exact project paths, one per line.",
				},
				{ id: "excludeGroups", label: "Excluded groups", kind: "textarea" },
				{ id: "excludeProjects", label: "Excluded projects", kind: "textarea" },
				{
					id: "issueType",
					label: "Epic child type",
					description: "Applies to epics. Other issues create subtasks.",
					kind: "select",
					options: [
						{ value: "Story", label: "Story" },
						{ value: "Task", label: "Task" },
					],
				},
				{
					id: "subtaskIssueType",
					label: "Subtask issue type ID",
					kind: "text",
					description: "Optional when the project has one subtask type. Used for non-epic issues.",
				},
				{
					id: "labels",
					label: "Labels for created tickets",
					kind: "text",
					description:
						"Optional comma-separated labels. Add use-leitwerk explicitly to make tickets eligible for code changes after review.",
				},
			],
		},
		resolveDefaults: () => ({
			issueType: "Story",
			labels: "",
			jiraProfile: configured().jira.profiles()[0] ?? "",
			gitlabProfile: configured().gitlab.profiles()[0] ?? "",
			sshProfile: configured().ssh.profiles()[0] ?? "",
		}),
		resolveOptions: () => ({
			jiraProfile: configured()
				.jira.profiles()
				.map((value) => ({ value, label: value })),
			gitlabProfile: configured()
				.gitlab.profiles()
				.map((value) => ({ value, label: value })),
			sshProfile: configured()
				.ssh.profiles()
				.map((value) => ({ value, label: value })),
		}),
		resolveRelaunchInput: (previousInput) => ({
			...previousInput,
			issue: previousInput.issue ?? previousInput.epic,
		}),
		async resolveLaunchConfig(input) {
			try {
				return { ok: true, launchConfig: await launchSplit(configured(), input) };
			} catch (error) {
				return {
					ok: false,
					errors: [
						{
							fieldId: "issue",
							code: "issue_split_invalid",
							message: error instanceof Error ? error.message : "Issue split launch unavailable",
						},
					],
				};
			}
		},
	},
};

/** @internal */
export const jiraIssueSplitProcess = createSplitProcess(launcher, {
	source: issueSplitSource,
	async resolve(event) {
		const issue = event.issue as JiraIssue;
		const launch = await launchSplit(configured(), { ...event, issue: issue.id });
		if (
			!jiraSplitEligible(launch.params.epic) ||
			!(event.jiraProjects as string[]).includes(launch.params.epic.fields.project.id)
		)
			throw new Error("Issue is no longer eligible for splitting");
		return {
			...launch,
			externalId: `epic-split:${jiraIssueExternalId(launch.params.jiraBaseUrl, issue.id)}`,
		};
	},
});

/** @internal */
const extension: LeitwerkExtensionModule = {
	manifest: {
		id: "jira-issue-split",
		version: "0.3.1",
		requires: ["jira", "gitlab", "git-ssh", "jira-gitlab-change"],
	},
	setupCatalog(api) {
		api.registerProcess(jiraIssueSplitProcess);
	},
	setupServer(api) {
		const jira = api.require(jiraIntegration),
			gitlab = api.require(gitlabIntegration),
			ssh = api.require(gitSshIntegration),
			settings = api.require(scopedSettingsCapability),
			wiki = api.require(topicWikiCapability),
			host = api.require(coreHostCapabilities.serverSetup);
		if (
			Array.isArray(jira) ||
			Array.isArray(gitlab) ||
			Array.isArray(ssh) ||
			Array.isArray(settings) ||
			Array.isArray(wiki) ||
			Array.isArray(host)
		)
			throw new Error("Issue split integration capabilities must be singular");
		services = { jira, gitlab, ssh, settings, wiki, publications: host.publications };
		wiki.registerProcessSource(jiraIssueSplitProcess.id, jiraWikiSource(wiki, jira));
		registerSplitTools(api, services);
		const shouldPoll = createPollSchedule();
		const watcherChecks = host.watcherChecks;
		const refreshProjects = watcherChecks && createJiraWatcherProjectLookup(api);
		host.polling.create({
			id: "jira-issue-split",
			pollInterval: () => `${jiraWatcherTickMs}ms`,
			defaultIntervalMs: jiraWatcherTickMs,
			isEnabled: () => true,
			async pollOnce() {
				const result = emptyPollResult();
				await runDueProcessWatcherChecks(
					host,
					host.processWatchers?.listBySource(issueSplitSource) ?? [],
					shouldPoll,
					result,
					async (watcher, check) => {
						const client = jira.client(String(watcher.config.jiraProfile));
						if (!client.searchSplitIssues)
							throw new Error("Jira issue split discovery unavailable");
						const ids = watcher.config.jiraProjects as string[];
						const issues = await client.searchSplitIssues(ids);
						for (const issue of issues) {
							if (!jiraSplitEligible(issue) || !ids.includes(issue.fields.project.id)) continue;
							const id = `epic-split:${jiraIssueExternalId(client.baseUrl, issue.id)}`;
							check.matched(id);
							await check.launchAndRecord(
								watcher,
								{ ...watcher.config, issue },
								id,
								() => `${issue.key}: issue split admission failed`,
							);
						}
						if (watcherChecks && refreshProjects) {
							refreshProjects(client, issues, (projects) => {
								watcherChecks.present(watcher, presentSplitWatcher(watcher.config, projects));
							});
						}
					},
				);
				return result;
			},
		});
		api.onStop(() => {
			services = null;
		});
	},
};
export default extension;
