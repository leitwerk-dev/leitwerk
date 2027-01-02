import { asUnknownRecord } from "@leitwerk-dev/domain";
import {
	assertJiraTicketText,
	type JiraIssue,
	jiraTicketWritingInstructions,
} from "@leitwerk-dev/jira";
import {
	automaticTurn,
	type Codec,
	defineProcess,
	humanTurn,
	llmTurn,
	mappedLlmTurn,
	type ProcessLauncherDefinition,
	type ProcessToolOutcomeSpec,
	type ProcessWatcherSource,
	requiredOutcomeMarkdown,
	requiredString,
	wikiInstructions,
} from "@leitwerk-dev/process-sdk";
import {
	batchMarkdown,
	initialSplitState,
	parseDraft,
	type SplitDraft,
	type SplitParams,
	type SplitRepository,
	type SplitState,
	splitParamsCodec,
	splitStateCodec,
} from "./model.js";
import { parseLabels } from "./services.js";

interface PreparedBatch {
	drafts: SplitDraft[];
	epic: JiraIssue;
	epicRevision: string;
}
const inspectionTools = [
	"gitlab_inspect_project",
	"gitlab_repository_tree",
	"gitlab_repository_file",
	"wiki_index",
	"wiki_read",
	"wiki_share",
];
const draftShape =
	"{repositoryKey, verdict: applicable|not_applicable|already_compliant|unresolved, reason, evidence, revision: inspected commit SHA, summary, description: detailed change and acceptance criteria, issueType: Story|Task|Sub-task}";
const repositoryCodec: Codec<SplitRepository> = {
	parse: (value) => value as SplitRepository,
	serialize: (value) => value,
};
const draftCodec: Codec<SplitDraft> = { parse: parseDraft, serialize: (value) => value };

function requireCleanDraft(draft: SplitDraft): SplitDraft {
	if (draft.verdict === "applicable" && !draft.receipt && !draft.excluded)
		assertJiraTicketText(draft.summary, draft.description);
	return draft;
}

function publicationState(state: SplitState, input: unknown): SplitState {
	const results = input as {
		repositoryKey: string;
		receipt?: SplitDraft["receipt"];
		reviewRequired?: string;
	}[];
	return {
		...state,
		approved: [],
		drafts: state.drafts.map((draft) => {
			const result = results.find((candidate) => candidate.repositoryKey === draft.repositoryKey);
			return result?.receipt
				? { ...draft, receipt: result.receipt }
				: result?.reviewRequired
					? { ...draft, blocked: result.reviewRequired }
					: draft;
		}),
	};
}

function recordPublication(description: string, to: string) {
	return {
		description,
		to,
		parameters: {
			results: { type: "array", description: "Publication receipts", items: { type: "object" } },
		},
		effect: ({ ctx, event }) => ({ state: publicationState(ctx.state, event.params.results) }),
	} satisfies ProcessToolOutcomeSpec<SplitParams, SplitState>;
}

/** @internal */
export function createSplitProcess(
	launcher: ProcessLauncherDefinition<SplitParams>,
	watcher: {
		source: ProcessWatcherSource<Record<string, unknown>, Record<string, unknown>>;
		resolve: (
			event: Record<string, unknown>,
		) => Promise<import("@leitwerk-dev/process-sdk").ProcessLaunchConfig<SplitParams>>;
	},
) {
	const inspection = {
		availableTools: ["read", "bash", "codemode"],
		integrationTools: inspectionTools,
		turnResultMarkdown: requiredOutcomeMarkdown,
		askQuestions: true,
	} as const;
	return defineProcess<SplitParams, SplitState>({
		// Process and turn IDs are durable storage keys and survive package renames.
		id: "jira_epic_split_process",
		displayName: "Jira Issue Split",
		entry: "read_epic",
		runtime: { repositoryCheckout: "on_demand" },
		paramsCodec: splitParamsCodec,
		stateCodec: splitStateCodec,
		initialState: initialSplitState,
		launchers: [launcher],
		watchers: [
			{
				id: "epic_split",
				label: "Jira issue splitting",
				description:
					"Split issues labeled leitwerk-issue-split or leitwerk-epic-split into repository tickets",
				source: watcher.source,
				resolveLaunchConfig: watcher.resolve,
			},
		],
		repositoryCredentials: ({ params, projects }) =>
			projects.map((project) => ({
				projectKey: project.key,
				kind: "git_ssh" as const,
				credentialRef: params.sshProfile,
			})),
		happyPath: [
			"read_epic",
			"discover_candidates",
			"assess_repository",
			"prepare_review",
			"batch_review",
			"publish_tickets",
			"complete_split",
		],
		turns: {
			read_epic: automaticTurn({
				description: "Read source issue",
				integrationTools: ["jira_split_prepare"],
				run: async (ctx) => ({
					outcome: "read",
					params: { prepared: await ctx.callIntegrationTool("jira_split_prepare", {}) },
				}),
				outcomes: {
					read: {
						description: "Source issue captured",
						to: "discover_candidates",
						parameters: { prepared: { type: "object", description: "Captured source issue" } },
						effect: ({ ctx, event }) => {
							const prepared = event.params.prepared as PreparedBatch;
							return {
								state: { ...ctx.state, epic: prepared.epic, epicRevision: prepared.epicRevision },
							};
						},
					},
				},
			}),
			discover_candidates: llmTurn({
				...inspection,
				description: "Discover repository candidates",
				prompt: (ctx) =>
					`Read the source issue and identify repository candidates for its requirements. Inspect GitLab metadata/files; checkout_repository is available when needed. Every scoped repository needs a reasoned decision. Inaccessible or ambiguous repositories remain candidates for investigation; never silently exclude them. Inspection only: no code changes or pushes.\n${wikiInstructions}\nSource issue: ${JSON.stringify(ctx.state.epic)}\nRepositories: ${JSON.stringify(ctx.params.repositories)}`,
				outcomes: {
					candidates_identified: {
						description: "Record all discovery decisions",
						to: "assess_repository",
						parameters: {
							decisions: requiredString(
								"JSON array: one {repositoryKey,candidate:boolean,reason} per scoped repository",
							),
						},
						effect: ({ ctx, event }) => {
							const decisions = JSON.parse(String(event.params.decisions)) as {
								repositoryKey: string;
								candidate: boolean;
								reason: string;
							}[];
							if (
								!Array.isArray(decisions) ||
								decisions.length !== ctx.params.repositories.length ||
								new Set(decisions.map((decision) => decision.repositoryKey)).size !==
									decisions.length ||
								decisions.some(
									(decision) =>
										!ctx.params.repositories.some(
											(repository) => repository.key === decision.repositoryKey,
										) ||
										typeof decision.candidate !== "boolean" ||
										typeof decision.reason !== "string" ||
										!decision.reason.trim(),
								)
							)
								throw new Error("Provide one evidence-based decision for every scoped repository");
							return {
								state: {
									...ctx.state,
									candidates: decisions
										.filter((decision) => decision.candidate)
										.map((decision) => decision.repositoryKey),
									drafts: decisions
										.filter((decision) => !decision.candidate)
										.map((decision) =>
											parseDraft({
												...decision,
												verdict: "not_applicable",
												evidence: decision.reason,
												issueType: ctx.params.issueType,
											}),
										),
								},
							};
						},
					},
				},
			}),
			assess_repository: mappedLlmTurn<SplitParams, SplitState, SplitRepository, SplitDraft>({
				...inspection,
				description: "Assess repository applicability",
				prompt: (ctx) =>
					`Determine whether this repository needs changes for the source issue's requirements. Use GitLab file reads and checkout_repository as needed. Do not change code or publish anything. Distinguish already compliant, not applicable, and unresolved; lack of access is unresolved. For an applicable repository prepare one ticket with concrete acceptance criteria, evidence and inspected commit. ${ctx.params.subtaskType ? `Use issueType Sub-task (${ctx.params.subtaskType.name}); Story and Task are not allowed.` : `Default issue type: ${ctx.params.issueType}; only Story or Task are allowed.`}\n${jiraTicketWritingInstructions}\n${wikiInstructions}\nSource issue: ${JSON.stringify(ctx.state.epic)}\nRepository: ${JSON.stringify(ctx.item)}\nReturn assessment JSON: ${draftShape}`,
				outcomes: {
					repository_assessed: {
						description: "Save repository assessment and draft",
						parameters: { assessment: requiredString(`JSON ${draftShape}`) },
					},
				},
				forEach: {
					items: ({ params, state }) =>
						params.repositories.filter((repository) => state.candidates.includes(repository.key)),
					itemCodec: repositoryCodec,
					resultCodec: draftCodec,
					key: ({ item }) => item.key,
					label: ({ item }) => item.name,
					yields: {
						repository_assessed: ({ ctx, event }) => {
							const draft = parseDraft(JSON.parse(String(event.params.assessment)), ctx.params);
							if (draft.repositoryKey !== ctx.item.key)
								throw new Error("Assessment repository mismatch");
							return requireCleanDraft(draft);
						},
					},
					collect: ({ state }, results) => ({
						...state,
						drafts: [...state.drafts, ...results],
						candidates: [],
					}),
					routing: { kind: "static", to: "prepare_review" },
				},
			}),
			prepare_review: automaticTurn({
				description: "Prepare ticket batch",
				integrationTools: ["jira_split_prepare"],
				run: async (ctx) => {
					const prepared = (await ctx.callIntegrationTool(
						"jira_split_prepare",
						{},
					)) as PreparedBatch;
					return {
						outcome: "ready",
						params: {
							prepared,
							batch: batchMarkdown(ctx.params, { ...ctx.state, drafts: prepared.drafts }),
						},
					};
				},
				outcomes: {
					ready: {
						description: "Batch ready for review",
						to: "batch_review",
						parameters: {
							prepared: { type: "object", description: "Current mappings and source issue" },
							batch: requiredString(),
						},
						publishedProduct: "batch",
						turnResultMarkdownParameter: "batch",
						effect: ({ ctx, event }) => {
							const prepared = event.params.prepared as PreparedBatch;
							return {
								state: {
									...ctx.state,
									drafts: prepared.drafts,
									epic: prepared.epic,
									approved: [],
								},
							};
						},
					},
				},
			}),
			batch_review: humanTurn({
				description: "Review repository tickets",
				reviewProduct: "batch",
				actions: {
					approve_batch: {
						label: "Create approved tickets",
						acceptanceState: "accepted",
						to: "publish_tickets",
						form: {
							id: "split_approval",
							title: "Publish repository tickets",
							submitLabel: "Create tickets",
							fields: [
								{
									id: "exclude",
									label: "Repositories to exclude",
									kind: "textarea",
									description:
										"One repository path per line. Unresolved rows stay pending unless explicitly excluded.",
								},
								{
									id: "tasks",
									label: "Create as Tasks",
									kind: "textarea",
									description:
										"Epic splits only: optional repository paths, one per line. Leave blank for subtask splits.",
								},
								{
									id: "labels",
									label: "Ticket labels",
									kind: "text",
									primaryPrompt: true,
									description:
										"Comma-separated labels. Include use-leitwerk only to start code changes. Blank keeps the displayed labels.",
								},
								{
									id: "clearLabels",
									label: "Remove all selected ticket labels",
									kind: "boolean",
								},
							],
						},
						effect: ({ ctx, input }) => {
							const keys = (value: unknown) => {
								const names =
									typeof value === "string" ? value.split(/[\s,]+/).filter(Boolean) : [];
								return names.map((name) => {
									const repository = ctx.params.repositories.find(
										(candidate) => candidate.name === name,
									);
									if (!repository) throw new Error(`Unknown repository: ${name}`);
									return repository.key;
								});
							};
							const excluded = keys(input.exclude),
								tasks = keys(input.tasks);
							if (ctx.params.subtaskType && tasks.length)
								throw new Error(
									"Subtask splits cannot create Tasks; leave the Task overrides blank",
								);
							const drafts = ctx.state.drafts.map((draft) =>
								draft.receipt
									? draft
									: {
											...draft,
											excluded: draft.excluded || excluded.includes(draft.repositoryKey),
											issueType: tasks.includes(draft.repositoryKey)
												? ("Task" as const)
												: draft.issueType,
										},
							);
							const labels =
								input.clearLabels === true
									? []
									: typeof input.labels === "string" && input.labels.trim()
										? parseLabels(input.labels)
										: ctx.state.labels;
							for (const draft of drafts) {
								if (!draft.blocked) requireCleanDraft(draft);
							}
							return {
								state: {
									...ctx.state,
									drafts,
									labels,
									approved: drafts
										.filter(
											(draft) =>
												draft.verdict === "applicable" &&
												!draft.blocked &&
												!draft.excluded &&
												!draft.receipt,
										)
										.map((draft) => draft.repositoryKey),
								},
							};
						},
					},
					revise_batch: {
						label: "Revise tickets or assessments",
						acceptanceState: "neutral",
						to: "revise_drafts",
						form: {
							id: "split_revision",
							title: "Revise batch",
							fields: [
								{
									id: "message",
									label: "Instructions",
									kind: "textarea",
									required: true,
									primaryPrompt: true,
								},
							],
						},
						effect: ({ ctx, input }) => ({
							state: { ...ctx.state, feedback: String(input.message ?? ""), approved: [] },
						}),
					},
					refresh_mappings: {
						label: "Refresh component mappings",
						acceptanceState: "neutral",
						to: "prepare_review",
					},
					exclude_remaining: {
						label: "Finish without remaining tickets",
						acceptanceState: "neutral",
						to: "complete_split",
						effect: ({ ctx }) => ({
							state: {
								...ctx.state,
								approved: [],
								drafts: ctx.state.drafts.map((draft) =>
									draft.receipt ? draft : { ...draft, excluded: true },
								),
							},
						}),
					},
				},
			}),
			revise_drafts: llmTurn<SplitParams, SplitState, string, PreparedBatch>({
				description: "Revise the ticket batch",
				availableTools: ["read", "bash", "codemode"],
				integrationTools: [...inspectionTools, "jira_split_prepare"],
				prepare: async (ctx) =>
					(await ctx.callIntegrationTool("jira_split_prepare", {})) as PreparedBatch,
				prompt: (ctx) =>
					`Revise the unpublished repository assessments and ticket drafts using the operator feedback. Reinspect when the source issue or evidence changed. Preserve published rows and repository identities. Return every unpublished row in drafts JSON. ${ctx.params.subtaskType ? "Use issueType Sub-task for every row." : "Use issueType Story or Task for every row."} Do not create issues. ${jiraTicketWritingInstructions}\n${wikiInstructions}\nSource issue: ${JSON.stringify(ctx.prepared.epic)}\nFeedback: ${ctx.state.feedback}\nRepositories: ${JSON.stringify(ctx.params.repositories)}\nCurrent drafts: ${JSON.stringify(ctx.state.drafts)}\nEach draft has shape ${draftShape}`,
				turnResultMarkdown: requiredOutcomeMarkdown,
				outcomes: {
					drafts_revised: {
						description: "Replace unpublished drafts",
						to: "prepare_review",
						parameters: {
							drafts: requiredString("JSON array of all unpublished repository drafts"),
						},
						effect: ({ ctx, event }) => {
							const value: unknown = JSON.parse(String(event.params.drafts));
							if (!Array.isArray(value)) throw new Error("Expected draft array");
							const drafts = value.map((draft) => requireCleanDraft(parseDraft(draft, ctx.params)));
							const pending = ctx.state.drafts.filter((draft) => !draft.receipt);
							if (
								drafts.length !== pending.length ||
								new Set(drafts.map((draft) => draft.repositoryKey)).size !== drafts.length ||
								drafts.some(
									(draft) => !pending.some((old) => old.repositoryKey === draft.repositoryKey),
								)
							)
								throw new Error("Preserve all unpublished repository identities");
							const prepared = event.prepared as PreparedBatch;
							return {
								state: {
									...ctx.state,
									drafts: [...ctx.state.drafts.filter((draft) => draft.receipt), ...drafts],
									approved: [],
									epic: prepared.epic,
									epicRevision: prepared.epicRevision,
								},
							};
						},
					},
				},
			}),
			publish_tickets: automaticTurn({
				description: "Create approved Jira tickets",
				integrationTools: ["jira_split_publish"],
				run: async (ctx) => {
					const results = [];
					for (const repositoryKey of ctx.state.approved)
						results.push({
							repositoryKey,
							...asUnknownRecord(
								await ctx.callIntegrationTool("jira_split_publish", { repositoryKey }),
							),
						});
					const pending = publicationState(ctx.state, results).drafts.some(
						(draft) =>
							!draft.receipt &&
							!draft.excluded &&
							(draft.verdict === "applicable" || draft.verdict === "unresolved"),
					);
					return { outcome: pending ? "published" : "finished", params: { results } };
				},
				outcomes: {
					published: recordPublication("Partial ticket publication recorded", "prepare_review"),
					finished: recordPublication("All ticket dispositions recorded", "complete_split"),
				},
			}),
			complete_split: automaticTurn({
				description: "Issue split result",
				run: (ctx) => ({
					outcome: "done",
					params: { result: batchMarkdown(ctx.params, ctx.state) },
				}),
				outcomes: {
					done: {
						description: "Ticket batch finished",
						complete: true,
						publishedProduct: "result",
						turnResultMarkdownParameter: "result",
						parameters: { result: requiredString() },
					},
				},
			}),
		},
	});
}
