import { rmSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import coding from "@leitwerk-dev/coding";
import {
	patchPublicationState,
	readPublicationState,
} from "@leitwerk-dev/coding/repository-change-publication";
import { asUnknownRecord, SYSTEM_ACTOR } from "@leitwerk-dev/domain";
import { buildExtensionCatalogFromModules } from "@leitwerk-dev/extension-runtime/testing";
import { gitSshIntegration } from "@leitwerk-dev/git-ssh";
import type { GitLabMaintenance } from "@leitwerk-dev/gitlab";
import { LocalGitLabAdapter, setupGitLabIntegration } from "@leitwerk-dev/gitlab/testing";
import jira, {
	type JiraComment,
	type JiraIssue,
	type JiraSourceConfig,
	setupJiraIntegration,
} from "@leitwerk-dev/jira";
import { LocalJiraSplitAdapter as LocalJiraAdapter } from "@leitwerk-dev/jira/testing";
import { createJiraGitLabChange, type JiraGitLabParams } from "@leitwerk-dev/jira-gitlab-change";
import type { CoreServerSetupDeps } from "@leitwerk-dev/process-sdk";
import { createAcceptedWorkerTurn } from "@leitwerk-dev/server/testing";
import { createPollingTestExtension, fixtureModelProviders } from "@leitwerk-dev/test-support";
import {
	createIntegrationHarness,
	createProcessDriver,
	type IntegrationHarness,
	waitForValue,
} from "@leitwerk-dev/test-support/integration";
import { LocalGit, LocalGitSeedCache } from "@leitwerk-dev/test-support/local-git";
import {
	createInProcessWorkerSpawn,
	formatBranchText,
	StubPiTreeHandleFactory,
} from "@leitwerk-dev/test-support/worker-testing";
import { afterAll, expect } from "vitest";

const gitSeeds = new LocalGitSeedCache();
afterAll(() => gitSeeds.close());

export async function jiraFixture(
	onFinished: (fn: () => Promise<void>) => void,
	options: {
		listen?: boolean;
		skipPlan?: boolean;
		skipSimplification?: boolean;
		noChanges?: boolean;
		emptyFindings?: boolean;
		labelDuringSimplification?: boolean;
		cancelAfterFirstPublication?: boolean;
		unmapped?: boolean;
		toolchainUnavailable?: boolean;
		seedCommitHistory?: boolean;
	} = {},
) {
	const commandPath = process.env.PATH;
	const restoreCommandPath = () => {
		if (commandPath === undefined) delete process.env.PATH;
		else process.env.PATH = commandPath;
	};
	const root = await mkdtemp(path.join(tmpdir(), "leitwerk-jira-change-"));
	const miseCommand = path.join(root, "mise");
	const toolchainFailure = path.join(root, "toolchain-unavailable");
	writeFileSync(
		miseCommand,
		`#!/bin/sh
case "$1" in
  --version) echo 'mise 2026.8.14';;
  install)
    if [ -f "${toolchainFailure}" ]; then
      echo 'Toolchain installation unavailable' >&2
      exit 1
    fi;;
  ls) echo '{}';;
  *) exit 2;;
esac
`,
		{ mode: 0o755 },
	);
	if (options.toolchainUnavailable) writeFileSync(toolchainFailure, "");
	const git = new LocalGit(root);
	const remotes = ["service", "client"].map((name) =>
		gitSeeds.copy(git, { owner: "team", name, files: { "README.md": `${name}\n` } }),
	);
	const histories = [
		[
			"Change: APP-48 Document configuration",
			"Repair: APP-50 Correct guide links",
			"release: 1.2.3",
		],
		["docs(guide): Document options [APP-22]", "fix(guide): Restore sample [APP-27]"],
	];
	if (options.seedCommitHistory)
		remotes.forEach((bare, i) => {
			const tree = git.run(bare, ["rev-parse", "main^{tree}"]);
			let parent = git.head(bare, "main");
			for (const subject of histories[i])
				parent = git.run(bare, ["commit-tree", tree, "-p", parent, "-m", subject]);
			git.run(bare, ["update-ref", "refs/heads/main", parent]);
		});
	const gitlab = new LocalGitLabAdapter(root);
	remotes.forEach((bare, i) => {
		gitlab.addProject(`team/${i === 0 ? "service" : "client"}`, bare);
	});
	let clock = Date.now(),
		issueUnavailable = false,
		loseRemoteLink = false,
		edits = 0;
	let failPublication = false;
	let failTitleUpdate = false;
	let repairMode: "change" | "none" | "operator" | "history" = "change";
	let historyRewrite: { message: string; noteId?: number } | undefined;
	let titleChange: { expectedTitle: string; title: string; feedbackNoteId: number } | undefined;
	let repairHold:
		| {
				entered: ReturnType<typeof Promise.withResolvers<void>>;
				release: ReturnType<typeof Promise.withResolvers<void>>;
		  }
		| undefined;
	const issue: JiraIssue = {
		id: "501",
		key: "APP-1",
		fields: {
			summary: "Coordinate service and client",
			description: "Update both readmes",
			project: { id: "100", key: "APP", name: "App" },
			components: [
				{ id: "200", name: "Service" },
				{ id: "201", name: "Client" },
				{ id: "202", name: "Shared" },
			],
			labels: [
				"use-leitwerk-beta",
				...(options.skipPlan ? ["leitwerk-skip-plan-decision"] : []),
				...(options.skipSimplification ? ["leitwerk-skip-simplification"] : []),
			],
			status: { statusCategory: { key: "new" } },
		},
	};
	const comments: JiraComment[] = [];
	const jiraClient = new LocalJiraAdapter();
	jiraClient.issues.set(issue.id, issue);
	jiraClient.comments.set(issue.id, comments);
	jiraClient.components = issue.fields.components;
	const getIssue = jiraClient.getIssue.bind(jiraClient);
	jiraClient.getIssue = async (id) => {
		if (issueUnavailable) throw new Error("Jira unavailable");
		return getIssue(id);
	};
	const upsertRemoteLink = jiraClient.upsertRemoteLink.bind(jiraClient);
	jiraClient.upsertRemoteLink = async (id, input) => {
		const link = await upsertRemoteLink(id, input);
		if (loseRemoteLink) {
			loseRemoteLink = false;
			throw new Error("Response lost after Jira write");
		}
		return link;
	};
	const prompts: { tools: string[]; prompt: string }[] = [];
	const pi = new StubPiTreeHandleFactory({
		async toolCallScriptResolver({ tools, promptText, workspaceRoot, instanceId }) {
			if (!workspaceRoot) throw new Error("Missing workspace root");
			const treeText = formatBranchText(pi.sessions.at(-1)?.getBranch());
			promptText = `${treeText}\n${promptText}`;
			const names = tools.map((tool) => tool.name);
			prompts.push({ tools: names, prompt: promptText });
			if (names.includes("plan_saved"))
				return {
					calls: [
						{
							toolName: "plan_saved",
							args: {
								markdown: "# Coordinated plan\nUpdate both repositories",
								summary: "Update both",
								acceptanceCriteria: ["Both readmes changed"],
							},
						},
					],
				};
			if (names.includes("implementation_ready")) {
				if (!options.noChanges)
					for (const key of ["repo_1", "repo_2"])
						writeFileSync(
							path.join(workspaceRoot, key, "README.md"),
							`${key} revision ${++edits}\n`,
						);
				return {
					calls: [
						{
							toolName: "implementation_ready",
							args: { markdown: "Implemented and checked both repositories" },
						},
					],
				};
			}
			if (names.includes("changes_ready")) {
				const hold = repairHold;
				if (hold) {
					repairHold = undefined;
					hold.entered.resolve();
					await hold.release.promise;
				}
				const key = promptText.match(/Repository: (repo_\d+)/)?.[1];
				if (key && historyRewrite)
					git.run(path.join(workspaceRoot, key), [
						"commit",
						"--amend",
						"-m",
						historyRewrite.message,
					]);
				if (key && repairMode === "change")
					writeFileSync(path.join(workspaceRoot, key, "README.md"), `Repaired ${key} ${++edits}\n`);
				const feedbackIds =
					key && instanceId && names.includes("gitlab_list_merge_request_feedback")
						? readPublicationState(state(instanceId), `jiraGitLabChange:${key}`).feedbackIds
						: [];
				return {
					calls: [
						{
							toolName:
								repairMode === "operator"
									? "cannot_repair"
									: repairMode === "none"
										? "no_changes"
										: "changes_ready",
							args: {
								markdown: "Repair checked",
								...(repairMode !== "operator" && feedbackIds.length > 0
									? {
											discussionReplies: Object.fromEntries(
												feedbackIds.map(({ discussionId }) => [
													discussionId,
													repairMode === "none"
														? "The README already describes the current behavior."
														: "I updated the README to address the review.",
												]),
											),
										}
									: {}),
								...(repairMode === "change" &&
								promptText.includes("supply a descriptive commitMessage")
									? {
											commitMessage: !options.seedCommitHistory
												? "Clarify the documentation after verification"
												: key === "repo_2"
													? "fix(guide): Correct the CI check [APP-1]"
													: "Repair: APP-1 Apply the reviewer’s suggestion",
										}
									: {}),
								...(titleChange
									? {
											titleChange,
											reviewSummary: "Corrected the requested merge request title.",
										}
									: {}),
								...(historyRewrite?.noteId === undefined
									? {}
									: { historyRewriteNoteId: historyRewrite.noteId }),
							},
						},
					],
				};
			}
			if (
				options.labelDuringSimplification &&
				promptText.includes("Review all uncommitted changes")
			)
				issue.fields.labels.push("leitwerk-skip-simplification");
			const markdown = promptText.includes("Return only a JSON object")
				? JSON.stringify(
						options.seedCommitHistory
							? {
									repo_1: {
										commitMessage: "Change: APP-1 Update the service guide",
										commitConvention: {
											summary: "Capitalized type, colon, issue key, then subject.",
											examples: histories[0].slice(0, 2),
										},
										pullRequestTitle: "Ignore this independently generated title",
									},
									repo_2: {
										commitMessage: "docs(guide): Update the client guide [APP-1]",
										commitConvention: {
											summary: "Lowercase type with scope and trailing bracketed issue key.",
											examples: histories[1],
										},
									},
								}
							: { repo_1: "feat: update service", repo_2: "feat: update client" },
					)
				: promptText.includes("Review all uncommitted changes")
					? options.emptyFindings
						? "No worthwhile simplifications."
						: "repo_1: remove duplication. repo_2: retain the current structure."
					: "Applied justified findings and reran checks";
			return { calls: [{ toolName: "markdown_result", args: { markdown } }] };
		},
	});
	let harness: IntegrationHarness;
	let polls: (() => Promise<{ errors: string[] }>)[] = [];
	let maintenance: GitLabMaintenance;
	let flow: ReturnType<typeof createJiraGitLabChange>;
	async function start(listen = true) {
		polls = [];
		flow = createJiraGitLabChange({ docker: false });
		// Owned local fixture uses file transport; production sends only git-ssh references.
		flow.process.repositoryCredentials = () => [];
		const providers = [
			{
				...createPollingTestExtension(
					jira.manifest,
					(api) =>
						setupJiraIntegration(
							api,
							{ profiles: () => ["team"], client: () => jiraClient },
							{ now: () => clock },
						),
					true,
				),
				scopedSettings: jira.scopedSettings,
			},
			createPollingTestExtension(
				{ id: "gitlab", version: "1.0.0" },
				(api) => {
					const provider = setupGitLabIntegration(
						api,
						{
							profiles: () => ["team"],
							client: () => {
								const client = gitlab.client();
								return {
									...client,
									async updateMergeRequestTitle(
										...args: Parameters<NonNullable<typeof client.updateMergeRequestTitle>>
									) {
										if (failTitleUpdate || !client.updateMergeRequestTitle)
											throw new Error("Merge request title updates unavailable");
										return client.updateMergeRequestTitle(...args);
									},
									async createMergeRequest(...args: Parameters<typeof client.createMergeRequest>) {
										if (failPublication && args[0] === 2)
											throw new Error("Second repository publication unavailable");
										const mr = await client.createMergeRequest(...args);
										if (options.cancelAfterFirstPublication) issue.fields.labels = [];
										return mr;
									},
								};
							},
						},
						{ now: () => clock },
					);
					if (provider) maintenance = provider.maintenance;
					return (
						provider && {
							async poll() {
								const results = [await provider.poll(), await provider.maintenance.poll()];
								return { errors: results.flatMap((result) => result.errors) };
							},
						}
					);
				},
				true,
			),
		];
		polls = providers.map((provider) => () => provider.poll());
		const catalog = await buildExtensionCatalogFromModules([
			coding,
			...providers,
			{
				manifest: { id: "git-ssh", version: "1.0.0" },
				setupServer(api) {
					api.provide(gitSshIntegration, {
						profiles: () => ["team"],
						async preflight(input) {
							if (!remotes.includes(input.repoLocator)) throw new Error("Unexpected repository");
							return { ok: true };
						},
					});
				},
			},
			flow.extension,
			{
				manifest: { id: "jira-test-model", version: "1.0.0" },
				modelProviders: fixtureModelProviders({
					id: "jira-test-model",
					modelId: "fake",
					server: true,
				}),
			},
		]);
		harness = await createIntegrationHarness({
			listen,
			extensionCatalog: catalog,
			appOverrides: {
				turnWait: { pollIntervalMs: 50 },
				localWorkerSpawnImpl: createInProcessWorkerSpawn({
					extensionCatalog: catalog,
					piFactory: pi,
					// In-process workers share PATH; each real worker starts with a fresh environment.
					async beforeTurnBootstrap() {
						restoreCommandPath();
					},
				}),
			},
			configOverride(config) {
				// Held fake repairs cannot exit until released; keep cancellation's force-stop bounded.
				config.workers.shutdown_grace_period = "100ms";
				config.development_tools.local.mise_command = miseCommand;
				config.storage.sqlite_path = path.join(root, "state.sqlite");
				config.storage.tree_files_dir = path.join(root, "trees");
				config.storage.process_workspaces_dir = path.join(root, "workspaces");
				config.pi.agent_dir = path.join(root, "pi");
				config.pi.default_model_profile = "fake";
				config.pi.model_profiles = [
					{ id: "fake", provider: "jira-test-model", model_id: "fake", thinking_level: "off" },
				];
				config.pi.process_title_generation.model_profile = "fake";
				config.process_configs = {
					jira_gitlab_change_process: {
						default_model_profile: "fake",
						turn_configs: {},
						watchers: {
							use_leitwerk: {
								enabled: true,
								profile: "team",
								projects: ["100"],
								label: "use-leitwerk-beta",
							},
						},
					},
				};
			},
		});
	}
	onFinished(async () => {
		try {
			await harness?.ctx.app.close();
		} finally {
			restoreCommandPath();
			await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
		}
	});
	await start(false);
	const settings = harness.ctx.deps.scopedSettingsService;
	if (!settings) throw new Error("Missing scoped settings");
	await settings.refresh();
	const subjects = settings.listScopes().subjects;
	for (const [component, projectIds] of [
		["200", [1]],
		["201", [1, 2]],
		["202", options.unmapped ? [] : [1]],
	] as const) {
		const subject = subjects.find(
			(subject) =>
				subject.scopeType === "jira.component" && JSON.parse(subject.identity)[1] === component,
		);
		if (!subject) throw new Error("Missing component subject");
		settings.write({
			subjectId: subject.id,
			key: flow?.launcher.mapping.key,
			value: projectIds.map((projectId) =>
				JSON.stringify({
					origin: gitlab.baseUrl,
					projectId,
					gitlabProfile: "team",
					sshProfile: "team",
				}),
			),
			mode: "replace",
			reset: false,
			expectedRevision: 0,
			actor: SYSTEM_ACTOR,
		});
	}
	if (options.listen !== false)
		await harness.ctx.listen({ host: "127.0.0.1", port: 0, useBoundAddressAsBaseUrl: true });
	const driver = createProcessDriver(() => harness.ctx);
	// Repository Git and tool preparation share the full suite's subprocess load.
	const wait: typeof driver.wait = (id, turn, lifecycle = "waiting", timeout = 30000) =>
		driver.waitForProcess(
			id,
			(process) => {
				if (process.selectedTurnId !== turn || process.lifecycleStatus !== lifecycle) return false;
				if (turn !== "deliver_change" || lifecycle !== "waiting") return true;
				const params = JSON.parse(process.paramsJson ?? "{}") as JiraGitLabParams;
				const state = JSON.parse(process.stateJson ?? "{}");
				return params.repositories.every(({ key }) => {
					const current = readPublicationState(state, `jiraGitLabChange:${key}`);
					return (
						current.noChanges ||
						current.delivery.terminalPullRequest ||
						(current.delivery.stage === "awaiting" &&
							!current.delivery.adjustment &&
							!current.pendingEvidence &&
							current.feedbackIds.length === 0)
					);
				});
			},
			`${turn}/${lifecycle} with delivery settled`,
			timeout,
			lifecycle === "error",
		);
	const poll = async ({ allowError = false } = {}) => {
		clock += 180000;
		for (const run of polls) {
			const result = await run();
			expect(result.errors).toEqual([]);
		}
		for (const { id } of harness.ctx.deps.processes.listAll())
			await driver.waitForProcess(
				id,
				(process) =>
					process.lifecycleStatus !== "active" && process.lifecycleStatus !== "discovered",
				"settled provider observation",
				// Match the fixture's delivery budget: discovery may immediately start publication.
				30000,
				allowError,
			);
	};
	const state = (id: string) =>
		JSON.parse(harness.ctx.deps.processes.getById(id)?.stateJson ?? "{}");
	return {
		...driver,
		wait,
		issue,
		comments,
		get links() {
			return jiraClient.remoteLinks.get(issue.id) ?? [];
		},
		gitlab,
		prompts,
		remotes,
		git,
		state,
		poll,
		async mapComponent(componentId: string, projectIds: number[]) {
			const settings = harness.ctx.deps.scopedSettingsService;
			if (!settings) throw new Error("Missing scoped settings");
			const subject = settings
				.listScopes()
				.subjects.find(
					(subject) =>
						subject.scopeType === "jira.component" &&
						JSON.parse(subject.identity)[1] === componentId,
				);
			if (!subject) throw new Error("Missing component subject");
			const preview = await settings.preview(subject.id);
			settings.write({
				subjectId: subject.id,
				key: flow.launcher.mapping.key,
				value: projectIds.map((projectId) =>
					JSON.stringify({
						origin: gitlab.baseUrl,
						projectId,
						gitlabProfile: "team",
						sshProfile: "team",
					}),
				),
				mode: "replace",
				reset: false,
				expectedRevision:
					preview.fields.find((field) => field.key === flow.launcher.mapping.key)?.override
						?.revision ?? 0,
				actor: SYSTEM_ACTOR,
			});
		},
		waitForPlanBypass: (id: string, planRevision: number) =>
			waitForValue(
				() =>
					(harness.ctx.deps.externalSourceService as CoreServerSetupDeps["externalSources"])
						.listArmed("@leitwerk-dev/jira.issue-policy")
						.some(
							(s) =>
								s.instanceId === id &&
								(s.resolved as JiraSourceConfig).planRevision === planRevision,
						),
				Boolean,
				12000,
			),
		get harness() {
			return harness;
		},
		get flow() {
			return flow;
		},
		remote(id: string, key: string) {
			return readPublicationState(state(id), `jiraGitLabChange:${key}`);
		},
		setPublicationFailure(value: boolean) {
			failPublication = value;
		},
		setTitleUpdateFailure(value: boolean) {
			failTitleUpdate = value;
		},
		setUnavailable(value: boolean) {
			issueUnavailable = value;
		},
		setToolchainUnavailable(value: boolean) {
			if (value) writeFileSync(toolchainFailure, "");
			else rmSync(toolchainFailure, { force: true });
		},
		async pollDiscovery() {
			clock += 30000;
			return polls[0]();
		},
		loseRemoteLink() {
			loseRemoteLink = true;
		},
		setRepair(value: typeof repairMode) {
			repairMode = value;
		},
		setHistoryRewrite(value: typeof historyRewrite) {
			historyRewrite = value;
		},
		setTitleChange(value: typeof titleChange) {
			titleChange = value;
		},
		assertMaintenance(id: string, key: string) {
			return maintenance.assertOwnership(id, key);
		},
		holdRepair() {
			const hold = {
				entered: Promise.withResolvers<void>(),
				release: Promise.withResolvers<void>(),
			};
			repairHold = hold;
			return { entered: hold.entered.promise, release: () => hold.release.resolve() };
		},
		async discover() {
			await poll();
			const process = await waitForValue(
				() =>
					harness.ctx.deps.processes
						.listAll()
						.find((process) => process.processId === "jira_gitlab_change_process"),
				Boolean,
				12000,
			);
			if (!process) throw new Error("No Jira process");
			return process.id;
		},
		async launch() {
			const id = await this.discover();
			if (!options.skipPlan) {
				await driver.wait(id, "plan_decision");
				await driver.action(id, "approve_plan");
			}
			await wait(
				id,
				options.noChanges ? null : "deliver_change",
				options.noChanges ? "completed" : "waiting",
				// Initial delivery includes several worker turns and publication to both repositories.
				30000,
			);
			return id;
		},
		async seedDelivery(ciRecoveryCycles: number) {
			if (options.listen !== false) throw new Error("Seed delivery before listener startup");
			// Publication is covered by full-workflow cases. Seed only its durable
			// preconditions; observations, repairs, acceptance and restart remain real.
			const launch = await flow.launcher.resolve({
				profile: "team",
				projects: ["100"],
				issue,
				triggerLabel: "use-leitwerk-beta",
			});
			if (!launch.projects?.length) throw new Error("Missing seeded projects");
			let state = flow.process.stateCodec.parse({});
			const requests = launch.params.repositories.map((repository) => {
				git.run(repository.repoLocator, ["branch", repository.workBranch, repository.baseBranch]);
				const project = gitlab.state.projects.find(
					(project) => project.id === repository.projectId,
				);
				if (!project) throw new Error("Missing seeded project");
				const request = gitlab.openMr(project, repository.workBranch);
				state = patchPublicationState(state, `jiraGitLabChange:${repository.key}`, {
					headSha: request.sha,
					prNumber: request.iid,
					prUrl: request.web_url,
					ciRecoveryCycles: repository.key === "repo_1" ? ciRecoveryCycles : 0,
					delivery: { stage: "awaiting", issueLinked: true },
				});
				return request;
			});
			issue.fields.status = { name: "In Review", statusCategory: { key: "indeterminate" } };
			const process = harness.ctx.deps.processes.create({
				processId: launch.processId,
				title: launch.title,
				externalId: launch.externalId,
				externalUrl: launch.externalUrl,
				selectedTurnId: "deliver_change",
				lifecycleStatus: "waiting",
				paramsJson: JSON.stringify(launch.params),
				stateJson: JSON.stringify(state),
			});
			for (const [index, project] of launch.projects.entries()) {
				const request = requests[index];
				harness.ctx.deps.projects.create({
					...project,
					instanceId: process.id,
					externalId: String(request.iid),
					externalUrl: request.web_url,
					metadata: {
						...project.metadata,
						gitlab: { ...asUnknownRecord(project.metadata?.gitlab), iid: request.iid },
					},
				});
			}
			createAcceptedWorkerTurn(harness.ctx, {
				id: `delivery_${process.id}`,
				instanceId: process.id,
				turnId: "deliver_change",
				turnType: "automatic",
				status: "succeeded",
				startedAt: new Date(clock).toISOString(),
				endedAt: new Date(clock).toISOString(),
			});
			await harness.ctx.listen({ host: "127.0.0.1", port: 0, useBoundAddressAsBaseUrl: true });
			await poll();
			await wait(process.id, "deliver_change");
			return process.id;
		},
		async restart() {
			await harness.ctx.app.close();
			await start();
		},
		params(id: string) {
			return JSON.parse(
				harness.ctx.deps.processes.getById(id)?.paramsJson ?? "{}",
			) as JiraGitLabParams;
		},
	};
}
