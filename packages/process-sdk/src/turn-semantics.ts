import {
	assertValidProcessProductName,
	type ProcessTurnStartSelection,
	resolveProcessTurnStartSelection,
} from "@leitwerk-dev/domain";
import type {
	AutomaticTurnDefinition,
	ExternalTurnDefinition,
	HumanTurnDefinition,
	LlmTurnDefinition,
	ProcessToolOutcomeSpec,
	StaticRouteTarget,
	TurnDefinition,
} from "./define-process.js";
import { validateMappedTurn } from "./mapped-turn.js";
import { compileOutcomeParameters, outcomeMarkdownError } from "./outcome-schema.js";
import { validatePiBuiltInToolArray } from "./pi-config.js";
import {
	type ProcessActionPreviewDefinition,
	type ProcessActionSchedulingDefinition,
	RESERVED_INTEGRATION_TOOL_NAMES,
} from "./types.js";

/** @internal */
export function isLlmTurnDefinition<TParams = unknown, TState = unknown>(
	turnDef: TurnDefinition<TParams, TState>,
): turnDef is LlmTurnDefinition<string, TParams, TState> {
	return turnDef.kind === "llm";
}

/** @internal */
export function isAutomaticTurnDefinition<TParams = unknown, TState = unknown>(
	turnDef: TurnDefinition<TParams, TState>,
): turnDef is AutomaticTurnDefinition<string, TParams, TState> {
	return turnDef.kind === "automatic";
}

/** @internal */
export function isHumanTurnDefinition<TParams = unknown, TState = unknown>(
	turnDef: TurnDefinition<TParams, TState>,
): turnDef is HumanTurnDefinition<TParams, TState> {
	return turnDef.kind === "human";
}

/** @internal */
export function isExternalTurnDefinition<TParams = unknown, TState = unknown>(
	turnDef: TurnDefinition<TParams, TState>,
): turnDef is ExternalTurnDefinition<TParams, TState> {
	return turnDef.kind === "external";
}

/** @internal */
export function resolveLlmTurnStartSelection<TOutcome extends string = string>(
	turnDef: Pick<LlmTurnDefinition<TOutcome>, "branchType" | "startFrom">,
): ProcessTurnStartSelection {
	return resolveProcessTurnStartSelection(turnDef);
}

/** @internal */
export function resolveLlmTurnRestorePrimaryLeafAfterTurn<TOutcome extends string = string>(
	turnDef: Pick<LlmTurnDefinition<TOutcome>, "branchType" | "restorePrimaryLeafAfterTurn">,
): boolean {
	return turnDef.restorePrimaryLeafAfterTurn ?? turnDef.branchType !== "primary";
}

export function validateProcessActionPreviewDefinition(
	preview: ProcessActionPreviewDefinition | undefined,
	context: string,
): string[] {
	if (!preview) {
		return [];
	}
	if (preview.kind === "trigger") {
		return preview.trigger.trim() ? [] : [`${context} must declare a non-empty trigger preview`];
	}
	if (preview.kind === "terminal" || preview.turnId === null || preview.turnId.trim()) {
		return [];
	}
	return [`${context} must declare a non-empty fixed turn id when turnId is not null`];
}

export function validateProcessActionSchedulingDefinition(
	scheduling: ProcessActionSchedulingDefinition | undefined,
	context: string,
): string[] {
	return validateProcessActionPreviewDefinition(scheduling?.preview, context);
}

function findDuplicateBy<TItem>(
	items: readonly TItem[],
	selectKey: (item: TItem) => string,
): TItem | undefined {
	const ids = new Set<string>();
	for (const item of items) {
		const key = selectKey(item);
		if (ids.has(key)) {
			return item;
		}
		ids.add(key);
	}
	return undefined;
}

function validateProcessProductName(name: string): string[] {
	try {
		assertValidProcessProductName(name);
		return [];
	} catch (error) {
		return [error instanceof Error ? error.message : String(error)];
	}
}

function validateOutcomeTurnResultContract<TParams = unknown, TState = unknown>(
	turnKindLabel: string,
	turnId: string,
	outcomes: Partial<Record<string, ProcessToolOutcomeSpec<TParams, TState>>> | undefined,
	turnEnd: unknown,
): string[] {
	const errors: string[] = [];
	const hasOutcomeTools = Object.keys(outcomes ?? {}).length > 0;
	const hasTurnEndResult = turnEnd !== undefined;
	if (!hasOutcomeTools && !hasTurnEndResult) {
		errors.push(
			`${turnKindLabel} turn '${turnId}' must declare at least one outcome tool or a turnEnd result`,
		);
	}
	if (hasOutcomeTools && hasTurnEndResult) {
		errors.push(`${turnKindLabel} turn '${turnId}' cannot declare both outcomes and turnEnd`);
	}
	return errors;
}

const reservedTools = new Set<string>(RESERVED_INTEGRATION_TOOL_NAMES);

function validateOutcomeToolParameters<TParams = unknown, TState = unknown>(
	turnKindLabel: string,
	turnId: string,
	outcomes: Partial<Record<string, ProcessToolOutcomeSpec<TParams, TState>>> | undefined,
	turn?: Pick<LlmTurnDefinition, "turnResultMarkdown" | "publishedProduct">,
): string[] {
	const errors: string[] = [];
	for (const [outcome, outcomeSpec] of Object.entries(outcomes ?? {}) as Array<
		[string, ProcessToolOutcomeSpec<TParams, TState>]
	>) {
		const outcomeContext = `${turnKindLabel} turn '${turnId}' outcome '${outcome}'`;
		if (!outcome.trim()) errors.push(`${turnKindLabel} turn '${turnId}' has an empty outcome id`);
		if (turn && reservedTools.has(outcome))
			errors.push(`${outcomeContext} uses a reserved tool name`);
		if (!outcomeSpec.description?.trim())
			errors.push(`${outcomeContext} must declare a description`);
		if (outcomeSpec.publishedProduct !== undefined) {
			errors.push(...validateProcessProductName(outcomeSpec.publishedProduct));
		}
		if (!turn && outcomeSpec.resolveParameters !== undefined)
			errors.push(`${outcomeContext} cannot declare resolveParameters`);
		const error = outcomeMarkdownError(outcomeSpec, turn);
		if (error) errors.push(`${outcomeContext} ${error}`);
		for (const [paramName, paramSpec] of Object.entries(outcomeSpec.parameters)) {
			const context = `${outcomeContext} parameter '${paramName}'`;
			if (!paramName.trim()) errors.push(`${outcomeContext} has an empty parameter name`);
			if (paramSpec.type === "array" && !paramSpec.items) {
				errors.push(`${context} is an array and must declare items`);
				continue;
			}
			try {
				compileOutcomeParameters({ [paramName]: paramSpec }, outcomeSpec.strictSchema);
			} catch (error) {
				errors.push(`${context}: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
	}
	return errors;
}

function assertNoValidationErrors(errors: readonly string[]): void {
	if (errors.length > 0) {
		throw new Error(errors.join("; "));
	}
}

function validateTurnStartSelection(
	turnId: string,
	startFrom: ProcessTurnStartSelection,
	context = "startFrom",
): string[] {
	const errors: string[] = [];
	if (startFrom.kind === "entry" && startFrom.entryId.trim() === "") {
		errors.push(`LLM turn '${turnId}' ${context} entry id must be non-empty`);
	}
	if (startFrom.kind === "product_ref") {
		errors.push(...validateProcessProductName(startFrom.productName));
	}
	if ("fallback" in startFrom && startFrom.fallback) {
		errors.push(...validateTurnStartSelection(turnId, startFrom.fallback, `${context} fallback`));
	}
	return errors;
}

/** @internal */
export function validateLlmTurnDefinition<
	TOutcome extends string = string,
	TParams = unknown,
	TState = unknown,
>(turnId: string, turnDef: LlmTurnDefinition<TOutcome, TParams, TState>): string[] {
	const errors: string[] = [];
	const declaredOutcomes = turnDef.outcomes;
	const startFrom = resolveLlmTurnStartSelection(turnDef);

	if (typeof turnDef.prompt !== "function")
		errors.push(`LLM turn '${turnId}' must declare a prompt`);
	if ((turnDef.completionMode ?? "turn_end") !== "turn_end") {
		errors.push(`LLM turn '${turnId}' must use completionMode 'turn_end'`);
	}

	const declaredTurnEnd = turnDef.turnEnd;
	errors.push(
		...validateOutcomeTurnResultContract("LLM", turnId, declaredOutcomes, declaredTurnEnd),
	);

	if (turnDef.branchType === "root_branch" && startFrom.kind === "current_leaf") {
		errors.push(
			`LLM turn '${turnId}' uses branchType 'root_branch' but starts from the current leaf`,
		);
	}

	if (turnDef.branchType === "leaf_branch" && startFrom.kind === "session_root") {
		errors.push(
			`LLM turn '${turnId}' uses branchType 'leaf_branch' but starts from the session root`,
		);
	}

	errors.push(...validateTurnStartSelection(turnId, startFrom));

	if (turnDef.askQuestions !== undefined && turnDef.askQuestions !== true) {
		errors.push(`LLM turn '${turnId}' askQuestions must be true when declared`);
	}

	if (!Array.isArray(turnDef.availableTools)) {
		errors.push(`LLM turn '${turnId}' must declare availableTools as an array`);
	} else {
		errors.push(
			...validatePiBuiltInToolArray(turnDef.availableTools, `LLM turn '${turnId}' availableTools`),
		);
	}

	if (turnDef.integrationTools !== undefined) {
		if (!Array.isArray(turnDef.integrationTools)) {
			errors.push(`LLM turn '${turnId}' integrationTools must be an array`);
		} else {
			const seen = new Set<string>();
			for (const name of turnDef.integrationTools) {
				if (typeof name !== "string" || name.trim() === "") {
					errors.push(`LLM turn '${turnId}' integration tool names must be non-empty strings`);
					continue;
				}
				if (seen.has(name)) {
					errors.push(`LLM turn '${turnId}' declares duplicate integration tool '${name}'`);
				}
				if (reservedTools.has(name) || Object.hasOwn(declaredOutcomes ?? {}, name)) {
					errors.push(
						`LLM turn '${turnId}' integration tool '${name}' conflicts with a built-in, framework, or outcome tool`,
					);
				}
				seen.add(name);
			}
		}
	}

	if (turnDef.turnResultMarkdown?.mode === "tool_call") {
		if (turnDef.turnResultMarkdown.toolName.trim() === "") {
			errors.push(
				`LLM turn '${turnId}' tool-call turnResultMarkdown must use a non-empty toolName`,
			);
		}
		if (turnDef.turnResultMarkdown.path.trim() === "") {
			errors.push(`LLM turn '${turnId}' tool-call turnResultMarkdown must use a non-empty path`);
		}
	}
	if (turnDef.turnResultMarkdown?.mode === "outcome_tool_argument") {
		const parameterName = turnDef.turnResultMarkdown.parameterName.trim();
		if (parameterName === "") {
			errors.push(
				`LLM turn '${turnId}' outcome-tool turnResultMarkdown must use a non-empty parameterName`,
			);
		}
		if (!Object.keys(declaredOutcomes ?? {}).length) {
			errors.push(
				`LLM turn '${turnId}' outcome-tool turnResultMarkdown requires at least one outcome tool`,
			);
		}
	}
	if (
		declaredTurnEnd &&
		turnDef.publishedProduct &&
		(!turnDef.turnResultMarkdown || turnDef.turnResultMarkdown.mode === "none")
	)
		errors.push(
			`LLM turn '${turnId}' must capture '${turnDef.publishedProduct}' with turnResultMarkdown`,
		);

	errors.push(...validateOutcomeToolParameters("LLM", turnId, declaredOutcomes, turnDef));
	errors.push(...validateMappedTurn(turnId, turnDef));
	errors.push(...validateExternalActions("LLM", turnId, turnDef.externalActions));
	errors.push(...validateTurnActions("LLM", turnId, turnDef.errorActions, "error action"));
	if (Object.keys(turnDef.externalActions ?? {}).length && !turnDef.waitFor)
		errors.push(`LLM turn '${turnId}' external actions require waitFor`);

	return errors;
}

/** @internal */
export function validateAutomaticTurnDefinition<
	TOutcome extends string = string,
	TParams = unknown,
	TState = unknown,
>(turnId: string, turnDef: AutomaticTurnDefinition<TOutcome, TParams, TState>): string[] {
	return [
		...(typeof turnDef.run === "function" ? [] : [`Automatic turn '${turnId}' must declare run`]),
		...validateOutcomeTurnResultContract("Automatic", turnId, turnDef.outcomes, turnDef.turnEnd),
		...validateOutcomeToolParameters("Automatic", turnId, turnDef.outcomes),
		...validateExternalActions("Automatic", turnId, turnDef.externalActions),
	];
}

/** @internal */
export function routeTargetCount({ to, complete, lifecycleStatus }: StaticRouteTarget) {
	return (
		Number(to !== undefined) + Number(complete === true) + Number(lifecycleStatus !== undefined)
	);
}

function validateExternalActions<TParams, TState>(
	kind: string,
	turnId: string,
	actions: HumanTurnDefinition<TParams, TState>["externalActions"],
): string[] {
	const errors: string[] = [];
	for (const [externalActionId, externalAction] of Object.entries(actions ?? {})) {
		const context = `${kind} turn '${turnId}' external action '${externalActionId}'`;
		if (!externalActionId.trim()) errors.push(`${context} must have a non-empty id`);
		if (externalAction.id !== externalActionId)
			errors.push(`${context} has mismatched id '${externalAction.id}'`);
		if (!externalAction.source.kind.trim())
			errors.push(`${context} must declare a non-empty source kind`);
		if (routeTargetCount(externalAction) !== 1)
			errors.push(
				`${context} must declare exactly one target via 'to', 'complete', or 'lifecycleStatus'`,
			);
		if (externalAction.publishInput) {
			errors.push(...validateProcessProductName(externalAction.publishInput.productName));
			if (!externalAction.publishInput.inputField.trim())
				errors.push(`${context} publishInput must declare a non-empty inputField`);
			if (externalAction.complete === true || externalAction.lifecycleStatus !== undefined)
				errors.push(`${context} cannot publish input on a terminal route`);
		}
	}

	return errors;
}

function validateTurnActions(
	turnKindLabel: string,
	turnId: string,
	actions:
		| Record<
				string,
				{
					label?: string;
					acceptanceState?: unknown;
					preview?: Parameters<typeof validateProcessActionPreviewDefinition>[0];
				}
		  >
		| undefined,
	actionLabel = "action",
): string[] {
	const errors: string[] = [];
	for (const [actionId, action] of Object.entries(actions ?? {})) {
		if (!actionId.trim())
			errors.push(`${turnKindLabel} turn '${turnId}' has an empty ${actionLabel} id`);
		if (!action.label?.trim())
			errors.push(
				`${turnKindLabel} turn '${turnId}' ${actionLabel} '${actionId}' must declare a label`,
			);
		if (!action.acceptanceState) {
			errors.push(
				`${turnKindLabel} turn '${turnId}' is missing an acceptance state for ${actionLabel} '${actionId}'`,
			);
		}
		errors.push(
			...validateProcessActionPreviewDefinition(
				action.preview,
				`${turnKindLabel} turn '${turnId}' ${actionLabel} '${actionId}' preview`,
			),
		);
	}
	return errors;
}

/** Intrinsic metadata checked before action derivation, which also validates routing. @internal */
export function validateHumanTurnDefinition<TParams = unknown, TState = unknown>(
	turnId: string,
	turnDef: HumanTurnDefinition<TParams, TState>,
): string[] {
	const errors: string[] = [];
	if (turnDef.reviewProduct !== undefined) {
		errors.push(...validateProcessProductName(turnDef.reviewProduct));
	}

	const actionEntries = Object.entries(turnDef.actions);
	if (actionEntries.length === 0) {
		errors.push(`Human turn '${turnId}' must declare at least one action`);
	}
	errors.push(...validateTurnActions("Human", turnId, turnDef.actions));

	const externalTriggers = actionEntries.flatMap(([actionId, action]) =>
		(action.externalTriggers ?? []).map((trigger) => ({ actionId, trigger })),
	);
	if (findDuplicateBy(externalTriggers, ({ trigger }) => trigger.id) !== undefined) {
		errors.push(`Human turn '${turnId}' contains duplicate external trigger ids`);
	}
	if (findDuplicateBy(externalTriggers, ({ actionId }) => actionId) !== undefined) {
		errors.push(`Human turn '${turnId}' contains duplicate external trigger action ids`);
	}
	for (const { actionId, trigger } of externalTriggers) {
		if (trigger.id.trim() === "") {
			errors.push(`Human turn '${turnId}' contains an external trigger with an empty id`);
		}
		const context = `Human turn '${turnId}' external trigger '${trigger.id}'`;
		for (const [field, value] of Object.entries({
			actionId,
			label: trigger.label,
			description: trigger.description,
		})) {
			if (value.trim() === "") errors.push(`${context} must declare a non-empty ${field}`);
		}
	}

	errors.push(...validateExternalActions("Human", turnId, turnDef.externalActions));
	const duplicateNote = findDuplicateBy(turnDef.notesFields ?? [], (field) => field.id);
	if (duplicateNote !== undefined) {
		errors.push(`Human turn '${turnId}' contains duplicate notes field id '${duplicateNote.id}'`);
	}

	return errors;
}

/** @internal */
export function validateExternalTurnDefinition<TParams = unknown, TState = unknown>(
	turnId: string,
	turnDef: ExternalTurnDefinition<TParams, TState>,
): string[] {
	const errors: string[] = [];
	if (turnDef.routes.length === 0) {
		errors.push(`External turn '${turnId}' must declare at least one source transition`);
	}
	for (const [index, transition] of turnDef.routes.entries()) {
		if (transition.source.kind.trim() === "") {
			errors.push(
				`External turn '${turnId}' source transition ${index} must declare a non-empty kind`,
			);
		}
		if (routeTargetCount(transition) !== 1) {
			errors.push(
				`External turn '${turnId}' source transition ${index} must declare exactly one target`,
			);
		}
	}
	return errors;
}

/** @internal */
export function validateTurnDefinition<TParams = unknown, TState = unknown>(
	turnId: string,
	turnDef: TurnDefinition<TParams, TState>,
): string[] {
	const kind = turnDef.kind;
	if (!turnId.trim()) return ["Turn id must be non-empty"];
	if (!turnDef.description?.trim())
		return [`Turn '${turnId}' must declare a non-empty description`];
	if (
		(kind === "llm" || kind === "automatic") &&
		turnDef.turnEnd &&
		!turnDef.turnEnd.outcome?.trim()
	)
		return [`Turn '${turnId}' has an empty turnEnd outcome id`];
	switch (kind) {
		case "llm":
			return validateLlmTurnDefinition(turnId, turnDef);
		case "automatic":
			return validateAutomaticTurnDefinition(turnId, turnDef);
		case "human":
			return validateHumanTurnDefinition(turnId, turnDef);
		case "external":
			return validateExternalTurnDefinition(turnId, turnDef);
		default:
			return [`Unknown turn kind '${kind}'`];
	}
}

/** @internal */
export function assertValidLlmTurnDefinition<
	TOutcome extends string = string,
	TParams = unknown,
	TState = unknown,
>(turnId: string, turnDef: LlmTurnDefinition<TOutcome, TParams, TState>): void {
	assertNoValidationErrors(validateLlmTurnDefinition(turnId, turnDef));
}
