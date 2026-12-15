import { isUnknownRecord } from "@leitwerk-dev/domain";
import type {
	LlmTurnDefinition,
	OutcomeParameterContext,
	ProcessToolOutcomeSpec,
} from "./define-process.js";
import type { MappedTurnIteration } from "./mapped-turn.js";
import {
	compileOutcomeParameters,
	outcomeCallParameters,
	outcomeMarkdownError,
} from "./outcome-schema.js";
import type { OutcomeToolSpec, TurnResultMarkdownBehavior } from "./types.js";

/** Serializable contract owned by a prepared turn start. @internal */
export interface ResolvedOutcomeContract {
	/** @internal */
	version: 1;
	/** @internal */
	outcomes: Record<string, OutcomeToolSpec>;
	/** @internal */
	turnResultMarkdown: TurnResultMarkdownBehavior | null;
	/** @internal */
	publishedProduct: string | null;
}

function freeze<T>(value: T): T {
	if (value && typeof value === "object") {
		Object.freeze(value);
		for (const child of Object.values(value)) freeze(child);
	}
	return value;
}

function validateContractOutcome(
	name: string,
	spec: OutcomeToolSpec,
	turn: Parameters<typeof outcomeMarkdownError>[1],
) {
	const error = outcomeMarkdownError(spec, turn);
	if (error) throw new Error(`Outcome '${name}' ${error}`);
	const markdown = turn?.turnResultMarkdown;
	compileOutcomeParameters(
		outcomeCallParameters(
			spec,
			markdown?.mode === "outcome_tool_argument" ? markdown.parameterName : undefined,
		),
		spec.strictSchema,
	);
}

/** Resolve once on the server, before worker I/O; callbacks receive immutable copies. @internal */
export function resolveOutcomeContract<TParams, TState>(
	turn: LlmTurnDefinition<string, TParams, TState>,
	ctx: OutcomeParameterContext<TParams, TState>,
	iteration?: MappedTurnIteration,
): ResolvedOutcomeContract {
	const context = freeze(
		structuredClone({
			...ctx,
			...(iteration
				? {
						...iteration,
						item: turn.forEach?.itemCodec.parse(iteration.item) ?? iteration.item,
					}
				: {}),
		}),
	);
	const outcomes: Record<string, OutcomeToolSpec> = Object.create(null);
	for (const [name, value] of Object.entries(turn.outcomes ?? {})) {
		const spec = value as ProcessToolOutcomeSpec<TParams, TState>;
		if (spec.resolveParameters && turn.forEach && !iteration)
			throw new Error(`Outcome '${name}' needs its frozen mapped item`);
		const resolved = spec.resolveParameters ? spec.resolveParameters(context) : {};
		if (!isUnknownRecord(resolved) || typeof resolved.then === "function")
			throw new Error(`Outcome '${name}' parameter resolver must return a synchronous object`);
		const contract: OutcomeToolSpec = {
			description: spec.description,
			parameters: { ...spec.parameters, ...resolved },
			strictSchema: spec.strictSchema || undefined,
			publishedProduct: spec.publishedProduct || undefined,
			turnResultMarkdownParameter: spec.turnResultMarkdownParameter || undefined,
			resultSummaryParameter: spec.resultSummaryParameter || undefined,
		};
		validateContractOutcome(name, contract, turn);
		outcomes[name] = contract;
	}
	return JSON.parse(
		JSON.stringify({
			version: 1,
			outcomes,
			turnResultMarkdown: turn.turnResultMarkdown ?? null,
			publishedProduct: turn.publishedProduct ?? null,
		}),
	) as ResolvedOutcomeContract;
}

/** Overlay the frozen declaration while retaining current executable handlers. @internal */
export function applyOutcomeContract<TOutcome extends string, TParams, TState>(
	turn: LlmTurnDefinition<TOutcome, TParams, TState>,
	snapshot: unknown,
): LlmTurnDefinition<TOutcome, TParams, TState> {
	if (!isUnknownRecord(snapshot) || snapshot.version !== 1 || !isUnknownRecord(snapshot.outcomes))
		throw new Error("Invalid frozen outcome contract");
	const contract = snapshot as unknown as ResolvedOutcomeContract;
	if (!turn.turnEnd && !Object.keys(contract.outcomes).length)
		throw new Error("Frozen outcome contract has no completion tool");
	const outcomes: Record<string, ProcessToolOutcomeSpec<TParams, TState>> = Object.create(null);
	for (const [name, spec] of Object.entries(contract.outcomes)) {
		const current: ProcessToolOutcomeSpec<TParams, TState> | undefined =
			turn.outcomes?.[name as TOutcome];
		if (!current || !Object.hasOwn(turn.outcomes ?? {}, name))
			throw new Error(`Frozen outcome '${name}' no longer has an executable handler`);
		validateContractOutcome(name, spec, contract);
		const {
			resolveParameters,
			strictSchema,
			publishedProduct,
			turnResultMarkdownParameter,
			resultSummaryParameter,
			...handler
		} = current;
		outcomes[name] = { ...handler, ...spec };
	}
	return {
		...turn,
		outcomes,
		turnResultMarkdown: contract.turnResultMarkdown ?? undefined,
		publishedProduct: contract.publishedProduct ?? undefined,
	} as LlmTurnDefinition<TOutcome, TParams, TState>;
}
