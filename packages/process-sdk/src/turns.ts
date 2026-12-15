import path from "node:path";
import type { InputKind, InputSource, ProcessInputTarget } from "@leitwerk-dev/domain";
import type {
	AutomaticTurnDefinition,
	ExternalTurnDefinition,
	HumanTurnDefinition,
	LlmOutcomeSubmission,
	LlmTurnDefinition,
	LlmTurnPreparationContext,
	OutcomeParameterContext,
	ProcessHumanTurnActionSpec,
	ProcessToolOutcomeSpec,
	TurnDefinitionRecord,
} from "./define-process.js";
import type {
	TurnDiagnosticReport,
	WorkerCompleteInput,
	WorkerProcessContext,
} from "./extension-api.js";
import type { MappedLlmTurnSpec, MappedTurnItemContext } from "./mapped-turn.js";
import type { OutcomeToolParameterSpec } from "./types.js";

/** @public */
type MaybePromise<T> = T | Promise<T>;

/** Capture the assistant's final message as the required result. @public */
export const requiredAssistantMarkdown = { mode: "assistant_output", required: true } as const;
/** Require each outcome tool to supply the result in its markdown argument. @public */
export const requiredOutcomeMarkdown = {
	mode: "outcome_tool_argument",
	parameterName: "markdown",
	required: true,
} as const;

/** @public */
export interface FlowRepoContext {
	/** @internal */
	key: string;
	fsPath: string;
	/** @internal */
	workspaceClonePath: string;
	baseBranch: string;
	workBranch: string;
	/** @internal */
	locator: string;
}

/** @public */
export interface FlowRepoLookup {
	get(key: string): FlowRepoContext;
	optional(key: string): FlowRepoContext | undefined;
	all(): FlowRepoContext[];
}

/** @public */
export interface FlowPromptContext<
	TParams = unknown,
	TState = unknown,
	TConsumedProducts extends string = string,
	TPrepared = unknown,
> extends WorkerProcessContext<TParams, TState> {
	readonly prompts: { readonly initial: string };
	readonly input: Readonly<Partial<Record<TConsumedProducts, string>>>;
	readonly repo: FlowRepoLookup;
	readonly prepared: TPrepared;
}

/** @public */
export interface FlowAutomaticRunContext<TParams = unknown, TState = unknown>
	extends LlmTurnPreparationContext<TParams, TState> {
	readonly repo: FlowRepoLookup;
	reportDiagnostic(report: TurnDiagnosticReport): void;
}

function readInitialPrompt(params: unknown): string {
	return params &&
		typeof params === "object" &&
		"prompt" in params &&
		typeof params.prompt === "string"
		? params.prompt
		: "";
}

function createFlowRepoLookup({
	projects,
	workspaceRoot,
}: Pick<WorkerProcessContext, "projects" | "workspaceRoot">): FlowRepoLookup {
	function optional(name: string): FlowRepoContext | undefined {
		const key = name.trim();
		if (!key) throw new Error("Flow repo lookup requires a non-empty project key");
		const matches = projects.filter((project) => project.key.trim() === key);
		if (!matches.length) return undefined;
		if (matches.length > 1) throw new Error(`Flow context found duplicate project key '${key}'`);
		const [project] = matches;
		const baseBranch = project.baseBranch.trim();
		const workBranch = (project.workBranch ?? baseBranch).trim();
		if (!baseBranch) throw new Error(`Flow context project '${key}' has no base branch`);
		if (!workBranch) throw new Error(`Flow context project '${key}' has no work branch`);

		// A checkout is a strict workspace descendant even when the worker omits the root.
		if (path.isAbsolute(key))
			throw new Error(`Project key '${key}' must be a relative workspace path`);
		const relative = path.normalize(key).replace(/\/$/, "");
		if (relative === "." || relative === ".." || relative.startsWith("../"))
			throw new Error(`Project key '${key}' resolves outside the workspace`);
		const workspaceClonePath = `./${relative}`;
		return {
			key,
			workspaceClonePath,
			fsPath: workspaceRoot?.trim() ? path.resolve(workspaceRoot, relative) : workspaceClonePath,
			baseBranch,
			workBranch,
			locator: project.repoLocator,
		};
	}

	function get(key: string) {
		const repo = optional(key);
		if (repo) return repo;
		const keys = projects
			.map((project) => project.key.trim())
			.filter(Boolean)
			.join(", ");
		throw new Error(
			`Flow context requires project '${key.trim()}', but this process has no project with that key${keys ? ` (available: ${keys})` : ""}`,
		);
	}

	return { get, optional, all: () => projects.map((project) => get(project.key)) };
}

function runContext<P, S>(ctx: WorkerProcessContext<P, S>): FlowAutomaticRunContext<P, S> {
	return {
		...ctx,
		repo: createFlowRepoLookup(ctx),
		callIntegrationTool(name, args) {
			if (!ctx.callIntegrationTool)
				throw new Error(`Automatic integration tool '${name}' is unavailable`);
			return ctx.callIntegrationTool(name, args);
		},
		reportProgress: (report) => ctx.reportProgress?.(report),
		reportDiagnostic: (report) => ctx.reportDiagnostic?.(report),
	};
}

function productInput(
	ctx: Pick<WorkerProcessContext, "turnResultMarkdownByProduct">,
	required: readonly string[] = [],
	optional: readonly string[] = [],
): Record<string, string> {
	const input: Record<string, string> = Object.create(null);
	const requiredNames = new Set(required);
	for (const name of new Set([...requiredNames, ...optional])) {
		const markdown = ctx.turnResultMarkdownByProduct?.[name];
		if (typeof markdown === "string" && markdown.trim()) input[name] = markdown;
		else if (requiredNames.has(name))
			throw new Error(
				`Flow prompt context requires product '${name}' markdown, but the worker payload did not provide it`,
			);
	}
	return input;
}

/** @public */
type LlmOptions<P, S, Outcome extends string, Prepared, Product extends string, ItemContext> = Omit<
	LlmTurnDefinition<Outcome, P, S>,
	| "kind"
	| "prompt"
	| "prepare"
	| "validateOutcome"
	| "resolveAskQuestions"
	| "availableTools"
	| "branchType"
	| "context"
	| "consumedProducts"
	| "optionalConsumedProducts"
> &
	Partial<Pick<LlmTurnDefinition<Outcome, P, S>, "availableTools" | "branchType" | "context">> & {
		consumedProducts?: readonly Product[];
		optionalConsumedProducts?: readonly Product[];
		prepare?(ctx: FlowAutomaticRunContext<P, S> & ItemContext): MaybePromise<Prepared>;
		prompt:
			| string
			| ((ctx: FlowPromptContext<P, S, Product, Prepared> & ItemContext) => MaybePromise<string>);
		resolveAskQuestions?(ctx: FlowPromptContext<P, S, Product, Prepared> & ItemContext): boolean;
		validateOutcome?(
			ctx: FlowAutomaticRunContext<P, S> & ItemContext & { prepared: Prepared },
			outcome: LlmOutcomeSubmission,
		): MaybePromise<readonly string[]>;
	};

function buildLlmTurn<P, S, Outcome extends string, Prepared, Product extends string, ItemContext>(
	input: LlmOptions<P, S, Outcome, Prepared, Product, ItemContext>,
	item: (ctx: WorkerProcessContext<P, S>, turn: LlmTurnDefinition<Outcome, P, S>) => ItemContext,
): LlmTurnDefinition<Outcome, P, S> {
	const { prompt, prepare, validateOutcome, resolveAskQuestions, ...options } = input;
	const buildPrompt = typeof prompt === "string" ? () => prompt : prompt;
	const promptContext = (
		ctx: WorkerProcessContext<P, S>,
		turn: LlmTurnDefinition<Outcome, P, S>,
	) => ({
		...ctx,
		...item(ctx, turn),
		repo: createFlowRepoLookup(ctx),
		prompts: { initial: readInitialPrompt(ctx.params) },
		input: productInput(ctx, turn.consumedProducts, turn.optionalConsumedProducts) as Partial<
			Record<Product, string>
		>,
		prepared: ctx.prepared as Prepared,
	});
	const turn: LlmTurnDefinition<Outcome, P, S> = {
		availableTools: [],
		branchType: "primary",
		context: "fresh",
		completionMode: "turn_end",
		...options,
		kind: "llm",
		prompt:
			typeof buildPrompt === "function"
				? function (this: LlmTurnDefinition<Outcome, P, S>, ctx) {
						return buildPrompt(promptContext(ctx, this ?? turn));
					}
				: buildPrompt,
	};
	if (prepare)
		turn.prepare = function (ctx) {
			return prepare({ ...runContext(ctx), ...item(ctx, this ?? turn) });
		};
	if (validateOutcome)
		turn.validateOutcome = function (ctx, outcome) {
			return validateOutcome(
				{ ...runContext(ctx), ...item(ctx, this ?? turn), prepared: ctx.prepared as Prepared },
				outcome,
			);
		};
	if (resolveAskQuestions)
		turn.resolveAskQuestions = function (ctx) {
			return resolveAskQuestions(promptContext(ctx, this ?? turn));
		};
	return turn;
}

/** @public */
export function llmTurn<
	P = unknown,
	S = unknown,
	Outcome extends string = string,
	Prepared = unknown,
	Product extends string = string,
>(
	input: LlmOptions<P, S, Outcome, Prepared, Product, Record<never, never>>,
): LlmTurnDefinition<Outcome, P, S> {
	return buildLlmTurn(input, () => ({}));
}

/** Item outcomes yield results. Only the collected batch can route or change process state. @public */
type MappedOutcome<P, S, Item> = Pick<
	ProcessToolOutcomeSpec<P, S>,
	"description" | "parameters" | "strictSchema" | "resultSummaryParameter"
> & {
	resolveParameters?(
		ctx: OutcomeParameterContext<P, S> & MappedTurnItemContext<Item>,
	): Record<string, OutcomeToolParameterSpec>;
};

/** @public */
export function mappedLlmTurn<
	P = unknown,
	S = unknown,
	Item = unknown,
	Result = unknown,
	Prepared = unknown,
	Product extends string = string,
>(
	input: Omit<
		LlmOptions<P, S, string, Prepared, Product, MappedTurnItemContext<Item>>,
		"outcomes" | "turnEnd" | "publishedProduct" | "forEach"
	> & {
		outcomes: Record<string, MappedOutcome<P, S, Item>>;
		forEach: MappedLlmTurnSpec<P, S, Item, Result>;
	},
): LlmTurnDefinition<string, P, S> {
	const { forEach, outcomes, ...rest } = input;
	// The codecs recover the item and result types at the worker and server boundaries.
	return buildLlmTurn<P, S, string, Prepared, Product, MappedTurnItemContext<Item>>(
		{
			...rest,
			forEach: forEach as MappedLlmTurnSpec<P, S>,
			outcomes: outcomes as Record<string, ProcessToolOutcomeSpec<P, S>>,
		},
		({ iteration }, turn) => {
			if (!iteration || !turn.forEach) throw new Error("Mapped turn requires an active item");
			const { item, itemKey, itemLabel, itemIndex, itemCount } = iteration;
			return {
				item: turn.forEach.itemCodec.parse(item) as Item,
				itemKey,
				itemLabel,
				itemIndex,
				itemCount,
			};
		},
	);
}

/** @public */
export function automaticTurn<P = unknown, S = unknown, Outcome extends string = string>(
	input: Omit<AutomaticTurnDefinition<Outcome, P, S>, "kind" | "run"> & {
		run(ctx: FlowAutomaticRunContext<P, S>): MaybePromise<WorkerCompleteInput<Outcome>>;
	},
): AutomaticTurnDefinition<Outcome, P, S> {
	const { run, ...turn } = input;
	return {
		...turn,
		kind: "automatic",
		run: typeof run === "function" ? (ctx) => run(runContext(ctx)) : run,
	};
}

/** Combine separately authored turns without silently replacing a duplicate id. @public */
export function mergeTurns<P = unknown, S = unknown>(
	...groups: readonly TurnDefinitionRecord<P, S>[]
): TurnDefinitionRecord<P, S> {
	const turns: TurnDefinitionRecord<P, S> = Object.create(null);
	for (const group of groups) {
		for (const [id, turn] of Object.entries(group)) {
			if (Object.hasOwn(turns, id)) throw new Error(`Duplicate turn '${id}'`);
			turns[id] = turn;
		}
	}
	return turns;
}

/** @public */
export function humanTurn<TParams = unknown, TState = unknown>(
	input: Omit<HumanTurnDefinition<TParams, TState>, "kind">,
): HumanTurnDefinition<TParams, TState> {
	return {
		...input,
		kind: "human",
	};
}

/** @public */
export function externalTurn<TParams = unknown, TState = unknown>(
	input: Omit<ExternalTurnDefinition<TParams, TState>, "kind">,
): ExternalTurnDefinition<TParams, TState> {
	return {
		...input,
		kind: "external",
	};
}

/** Queue a revision instruction after validating its form field. @internal */
export function revisionAction<TParams = unknown, TState = unknown>(
	spec: ProcessHumanTurnActionSpec<TParams, TState> & {
		queueTarget?: ProcessInputTarget;
		queueSource?: InputSource;
		queueKind?: InputKind;
		messageFieldId?: string;
		missingMessageError?: string;
	},
): ProcessHumanTurnActionSpec<TParams, TState> {
	const {
		messageFieldId = "message",
		missingMessageError,
		queueTarget,
		queueSource = "action_prompt",
		queueKind = "instruction",
		effect,
		...action
	} = spec;
	return {
		...action,
		async effect(execution) {
			const value = execution.input[messageFieldId];
			const bodyMarkdown = typeof value === "string" ? value.trim() : "";
			if (!bodyMarkdown) throw new Error(missingMessageError ?? `${messageFieldId} is required`);
			const plan = await effect?.(execution);
			return {
				...plan,
				queueInput: [
					...(plan?.queueInput ?? []),
					{
						source: queueSource,
						kind: queueKind,
						...(queueTarget && { target: queueTarget }),
						bodyMarkdown,
					},
				],
			};
		},
	};
}
