import { asUnknownRecord, trimString as normalizeMessage } from "@leitwerk-dev/domain";
import {
	defineProcess,
	type ExtensionProcessDefinition,
	type ExternalActionSource,
	type FormDefinition,
	humanTurn,
	llmTurn,
	mergeTurns,
	type ProcessLauncherDefinition,
	requiredAssistantMarkdown,
	requiredOutcomeMarkdown,
	requiredString,
	revisionAction,
	type TurnDefinitionRecord,
} from "@leitwerk-dev/process-sdk";
import { codingActionIds, requestRevisionForm } from "./actions.js";
import {
	type RepositoryChangeState,
	repositoryChangeStateCodec,
} from "./repository-change-state-internal.js";
import { reconcileRepository, reconciliationPrompt } from "./repository-reconciliation.js";
import { codingPurposes } from "./settings.js";
import { prepareSubmodules } from "./submodule-staging.js";
import {
	prepareRepositoryCommitMessageEvidence,
	type RepositoryCommitMessagePreparation,
} from "./turns/commit-message-evidence.js";
import {
	buildRepositoryCommitMessagesPrompt,
	parseRepositoryFinalizationCopy,
} from "./turns/generate-commit-message.js";
import { buildGeneratePlanPrompt } from "./turns/generate-plan.js";
import { buildImplementPrompt } from "./turns/implement.js";
import { buildStreamlinedSimplificationPrompt } from "./turns/simplify-implementation.js";

/** @public */
export type RepositoryChangeParams = object;

/** Server-side policies evaluated at the route boundary. @public */
export interface RepositoryChangeWorkflow<TParams> {
	/** @deprecated All repository changes use the streamlined graph. @public */
	variant?: "streamlined";
	multiRepository?: boolean;
	/** Refresh a clean, unpublished checkout against its target before implementation. @public */
	refreshTargetBeforeImplementation?: boolean;
	planDecision?(params: TParams): Promise<{
		/** @internal */
		skip: boolean;
		/** @internal */
		reason: string;
	}>;
	simplification?(params: TParams): Promise<{
		/** @internal */
		skip: boolean;
		/** @internal */
		reason: string;
	}>;
	/** Must recheck the current revision and source before firing. @public */
	planBypassSource?: ExternalActionSource<TParams, RepositoryChangeState, unknown>;
}

/** @public */
export interface RepositoryChangeProcessConfig<TParams extends RepositoryChangeParams>
	extends Pick<
		ExtensionProcessDefinition<TParams, RepositoryChangeState>,
		"displayName" | "paramsCodec" | "repositoryCredentials" | "runtime" | "watchers"
	> {
	processId: string;
	workflow?: RepositoryChangeWorkflow<TParams>;
	launcher?: ProcessLauncherDefinition<TParams>;
	/** @deprecated Publication follows implementation automatically. @public */
	finalizeLabel?: string;
	/** @deprecated Publication follows implementation automatically. @public */
	finalizeForm?: FormDefinition;
	/** Optional forge-based review of a generated plan. @internal */
	planReview?: {
		entryTurnId: string;
		enabled(params: TParams): boolean;
		storeDraft(state: RepositoryChangeState, markdown: string): RepositoryChangeState;
		turns: TurnDefinitionRecord<TParams, RepositoryChangeState>;
	};
	publication: {
		/** @public */
		entryTurnId: string;
		/** @public */
		turns: TurnDefinitionRecord<TParams, RepositoryChangeState>;
		/** @public */
		happyPath?: readonly string[];
		/** @internal */
		prepareSubmodules?: boolean;
		/** @internal */
		useInitialCommitSubject?: boolean;
	};
}

/** @public */
export function createRepositoryChangeProcess<TParams extends RepositoryChangeParams>(
	config: RepositoryChangeProcessConfig<TParams>,
) {
	const tools = ["read", "bash", "edit", "write"] as const;
	const planDecision = humanTurn<TParams, RepositoryChangeState>({
		description: "Review Plan",
		reviewSemanticRef: "plan",
		notesFields: [
			{
				id: "message",
				label: "Revision notes",
				placeholder: "Describe what the next plan revision should improve",
				required: true,
			},
		],
		commentary:
			"Approval starts implementation and can publish the change without another review. Request a revision to change the plan.",
		actions: {
			[codingActionIds.approvePlan]: {
				label: "Approve plan",
				description: "Start implementation. The change can be published without another review.",
				acceptanceState: "accepted",
				to: "implement",
				effect: ({ ctx }) => {
					if (!ctx.state.semanticEntryRefs.plan?.turnRecordId?.trim())
						throw new Error("No plan is available for approval");
					return {
						emit: [
							{
								type: "plan_approved",
								data: {
									externalId: ctx.process.externalId,
									planRevision: ctx.process.planRevision,
								},
							},
						],
					};
				},
			},
			[codingActionIds.requestRevision]: revisionAction({
				label: "Request revision",
				description: "Send your notes back to planning. Implementation stays on hold.",
				acceptanceState: "requires_changes",
				form: requestRevisionForm,
				schedulable: true,
				to: "generate_plan",
				queueTarget: { semanticRef: "currentPrimaryPathLeaf" },
				effect: ({ input }) => ({
					emit: [
						{ type: "plan_revision_requested", data: { message: normalizeMessage(input.message) } },
					],
				}),
			}),
		},
	});
	if (config.workflow?.planBypassSource)
		planDecision.externalActions = {
			bypass_plan: {
				id: "bypass_plan",
				label: "Skip plan approval",
				source: config.workflow.planBypassSource,
				to: "implement",
				effect: ({ state, process, event }) => {
					if ((event as { planRevision?: number }).planRevision !== process.planRevision)
						throw new Error("Stale plan bypass event");
					return {
						state: {
							...state,
							routing: {
								...state.routing,
								plan: { planRevision: process.planRevision, skip: true, reason: "Jira label" },
							},
						},
						emit: [
							{
								type: "plan_approved" as const,
								data: {
									planRevision: process.planRevision,
									actor: "system",
									bypassed: true,
									reason: "Jira label",
								},
							},
						],
					};
				},
			},
		};

	const generatePlan = llmTurn<TParams, RepositoryChangeState>({
		description: "Plan",
		executionPurpose: codingPurposes.planning,
		availableTools: ["read", "bash"],
		askQuestions: true,
		prompt: buildGeneratePlanPrompt,
		publishedProduct: "plan",
		resultSemanticRef: "plan",
		turnResultMarkdown: requiredOutcomeMarkdown,
		outcomes: {
			plan_saved: {
				description:
					"Save a finished, implementable plan after resolving design-critical questions. Required investigation and access must be complete. If blocked, use abort_turn. Use ask_questions for operator decisions when available; otherwise decide within the requested scope and document assumptions.",
				parameters: {
					summary: requiredString("One concise sentence summarizing the proposed plan"),
					acceptanceCriteria: {
						type: "array",
						required: true,
						minItems: 1,
						items: { type: "string" },
						description: "Requested outcomes for the repository change, without expanding scope",
					},
				},
				branches: {
					...(config.planReview && {
						externalReview: {
							to: config.planReview.entryTurnId,
							label: "Review plan on the forge",
						},
					}),
					approval: {
						to: "plan_decision",
						label: "Approval required",
						description: "When the process policy requires an operator to approve the saved plan.",
					},
					bypass: {
						to: "implement",
						label: "Skip plan approval",
						description:
							"When the process policy skips plan approval, for example when plan review is turned off at launch.",
					},
				},
				choose: ({ ctx }) =>
					config.planReview?.enabled(ctx.params)
						? "externalReview"
						: ctx.state.routing?.plan?.skip
							? "bypass"
							: "approval",
				effect: async ({ ctx, event }) => {
					const planRevision = ctx.process.planRevision + 1;
					const policy = (await config.workflow
						?.planDecision?.(ctx.params)
						.catch(() => ({ skip: false, reason: "Source unavailable; approval required" }))) ?? {
						skip: false,
						reason: "Human approval required",
					};
					const summary = normalizeMessage(event.params.summary);
					const acceptanceCriteria = Array.isArray(event.params.acceptanceCriteria)
						? event.params.acceptanceCriteria.filter(
								(entry): entry is string => typeof entry === "string" && entry.trim() !== "",
							)
						: [];
					return {
						state: {
							...(config.planReview?.enabled(ctx.params)
								? config.planReview.storeDraft(ctx.state, event.turnResultMarkdown ?? "")
								: ctx.state),
							routing: { ...ctx.state.routing, plan: { ...policy, planRevision } },
						},
						processPatch: { planRevision },
						broadcasts: [
							{
								type: "plan.updated",
								payload: {
									planRevision,
									reviewState: policy.skip ? "accepted" : "awaiting_approval",
									approved: policy.skip,
									summary,
								},
							},
						],
						emit: [
							...(policy.skip
								? [
										{
											type: "plan_approved" as const,
											data: {
												planRevision,
												actor: "system",
												bypassed: true,
												reason: policy.reason,
											},
										},
									]
								: []),
							{
								type: "plan_saved",
								data: {
									planRevision,
									summary,
									planMarkdown: event.turnResultMarkdown ?? "",
									acceptanceCriteria,
								},
							},
						],
					};
				},
			},
		},
	});
	const refreshTarget = config.workflow?.refreshTargetBeforeImplementation;
	const {
		prepareSubmodules: prepareDependencies,
		useInitialCommitSubject,
		entryTurnId,
	} = config.publication;
	const implement = llmTurn<
		TParams,
		RepositoryChangeState,
		string,
		{ submoduleWarnings: string[] }
	>({
		description: "Implement",
		waitFor: ({ state }) => !!state.productRefs.plan,
		executionPurpose: codingPurposes.implementation,
		availableTools: tools,
		context: "fresh_seeded",
		startFrom: { kind: "session_root" },
		consumedProducts: ["plan"],
		prepare: async (ctx) => {
			const submoduleWarnings: string[] = [];
			for (const repo of ctx.repo.all()) {
				const identity = asUnknownRecord(
					ctx.projects.find((p) => p.key === repo.key)?.metadata?.["leitwerk.gitIdentity"],
				);
				const result = reconcileRepository(
					{
						projectKey: repo.key,
						repoPath: repo.fsPath,
						workBranch: repo.workBranch,
						baseBranch: refreshTarget ? repo.baseBranch : undefined,
						protectSubmodules: prepareDependencies,
						gitIdentity:
							typeof identity?.name === "string" && typeof identity.email === "string"
								? { name: identity.name, email: identity.email }
								: undefined,
					},
					"prepare",
				);
				if (prepareDependencies && result.status !== "conflicts") {
					const warning = await prepareSubmodules(repo, ctx);
					if (warning) submoduleWarnings.push(warning);
				}
			}
			return { submoduleWarnings };
		},
		prompt: (ctx) =>
			[
				buildImplementPrompt(ctx, refreshTarget),
				reconciliationPrompt,
				...(ctx.prepared?.submoduleWarnings ?? []),
			].join("\n\n"),
		publishedProduct: "implementation-summary",
		turnResultMarkdown: requiredOutcomeMarkdown,
		outcomes: {
			implementation_ready: {
				description: "Implementation and checks are complete; continue to delivery",
				parameters: {},
				branches: {
					simplify: {
						to: "simplify_implementation",
						label: "Simplification enabled",
						description:
							"When the process policy enables simplification. This is the default unless a launcher option or source policy skips it.",
					},
					skip: {
						to: "generate_commit_message",
						label: "Skip simplification",
						description:
							"When simplification is turned off at launch or skipped through the leitwerk-skip-simplification source label.",
					},
				},
				choose: ({ ctx }) => (ctx.state.routing?.simplification?.skip ? "skip" : "simplify"),
				effect: async ({ ctx }) => ({
					state: {
						...ctx.state,
						routing: {
							...ctx.state.routing,
							simplification: ctx.state.routing?.simplification ??
								(await config.workflow?.simplification?.(ctx.params)) ?? {
									skip: false,
									reason: "Simplification enabled by default",
								},
						},
					},
				}),
			},
		},
	});
	const reviewBranch = {
		branchType: "root_branch",
		context: "full",
		restorePrimaryLeafAfterTurn: true,
		turnResultMarkdown: requiredAssistantMarkdown,
	} as const;
	const simplify = llmTurn<TParams, RepositoryChangeState>({
		...reviewBranch,
		description: "Simplify",
		executionPurpose: codingPurposes.review,
		availableTools: ["read", "bash"],
		startFrom: {
			kind: "product_ref",
			productName: "simplification-plan",
			fallback: { kind: "session_root" },
		},
		prompt: buildStreamlinedSimplificationPrompt,
		publishedProduct: "simplification-plan",
		turnEnd: { outcome: "simplification-plan", to: "apply_simplification" },
	});
	const applySimplification = llmTurn<TParams, RepositoryChangeState>({
		description: "Apply simplification",
		executionPurpose: codingPurposes.implementation,
		availableTools: tools,
		context: "fresh_seeded",
		consumedProducts: ["plan", "simplification-plan"],
		prompt: (
			ctx,
		) => `Apply justified simplifications to each repository, preserving the accepted plan and behavior. Rerun the required checks. Empty findings require no edits. Leave changes uncommitted for delivery.

Accepted plan:
${ctx.input.plan}

Findings by repository:
${ctx.input["simplification-plan"]}`,
		publishedProduct: "implementation-summary",
		turnResultMarkdown: requiredAssistantMarkdown,
		turnEnd: { outcome: "implementation-summary", to: "generate_commit_message" },
	});
	const generateCommitMessage = llmTurn<
		TParams,
		RepositoryChangeState,
		string,
		RepositoryCommitMessagePreparation
	>({
		...reviewBranch,
		description: "Write Commit Message",
		executionPurpose: codingPurposes.implementation,
		availableTools: ["read", "grep", "find", "ls"],
		startFrom: { kind: "session_root" },
		consumedProducts: ["plan", "implementation-summary"],
		prepare: prepareRepositoryCommitMessageEvidence,
		prompt: (ctx) => buildRepositoryCommitMessagesPrompt(ctx, useInitialCommitSubject),
		publishedProduct: "commit-message",
		turnEnd: {
			outcome: "commit-message",
			to: entryTurnId,
			effect: ({ ctx, event }) => {
				const copy = parseRepositoryFinalizationCopy(
					event.turnResultMarkdown,
					ctx.projects.map((p) => p.key),
					useInitialCommitSubject,
				);
				return { state: { ...ctx.state, finalization: { ...ctx.state.finalization, ...copy } } };
			},
		},
	});
	const process = defineProcess<TParams, RepositoryChangeState>({
		id: config.processId,
		displayName: config.displayName,
		entry: "generate_plan",
		happyPath: [
			"generate_plan",
			"implement",
			"simplify_implementation",
			"apply_simplification",
			"generate_commit_message",
			...(config.publication.happyPath ?? [entryTurnId]),
		],
		piConfig: config.workflow?.multiRepository ? {} : { sessionCwdTemplate: "{{{projectKey}}}" },
		paramsCodec: config.paramsCodec,
		stateCodec: repositoryChangeStateCodec,
		initialState: () => repositoryChangeStateCodec.parse({}),
		turns: mergeTurns(
			{
				generate_plan: generatePlan,
				plan_decision: planDecision,
				implement,
				simplify_implementation: simplify,
				apply_simplification: applySimplification,
				generate_commit_message: generateCommitMessage,
			},
			config.publication.turns,
			config.planReview?.turns ?? {},
		),
		runtime: prepareDependencies
			? { ...config.runtime, repositorySubmodules: "best_effort" }
			: config.runtime,
		repositoryCredentials: config.repositoryCredentials,
		launchers: config.launcher ? [config.launcher] : undefined,
		watchers: config.watchers,
	});
	return {
		/** @public */
		process,
	};
}
