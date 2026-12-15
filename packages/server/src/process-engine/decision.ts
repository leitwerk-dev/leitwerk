import type { DecisionMetadata, Mutation } from "./mutation.js";
import type { DecideContext, EngineErrorCode } from "./types.js";

/** @internal */
export interface OperationSpec<Input extends { instanceId: string }, Data = void> {
	kind: string;
	admission?: "new_turn";
	/** Plan under the lock. Only synchronous mutation callbacks may write durable state. */
	decide(ctx: DecideContext, input: Input): DecideResult<Data> | Promise<DecideResult<Data>>;
	/** Acknowledge the durable result after lock release, before any notifications. */
	afterRecord?(input: Input, data: Data): void;
	reconcileErrorMessage?: string;
	dispatchErrorMessage?(input: Input): string | undefined;
	reportBestEffortFailures?(input: Input): boolean;
}

/** @internal */
export function modelOverrideMetadata(input: DecisionMetadata = {}): DecisionMetadata | undefined {
	const { nextTurnModelProfileId, providerOptions } = input;
	if (nextTurnModelProfileId === undefined && providerOptions === undefined) return undefined;
	return {
		...(nextTurnModelProfileId !== undefined ? { nextTurnModelProfileId } : {}),
		...(providerOptions !== undefined ? { providerOptions } : {}),
	};
}

/** @internal */
export interface Decision<TData = void> {
	ok: true;
	mutation?: Mutation;
	data: TData;
	metadata?: DecisionMetadata;
}

/** @internal */
export interface RejectedDecision<TData = never> {
	ok: false;
	code: EngineErrorCode;
	message: string;
	data?: TData;
}

/** @internal */
export type DecideResult<TData> = Decision<TData> | RejectedDecision<TData>;

export function accept<T>(plan: Omit<Decision<T>, "ok">): Decision<T>;
export function accept(plan?: Pick<Decision, "mutation" | "metadata">): Decision;
export function accept(plan: Partial<Omit<Decision<unknown>, "ok">> = {}): Decision<unknown> {
	return { ok: true, data: undefined, ...plan };
}

export function reject<TData = never>(
	code: EngineErrorCode,
	message: string,
	options: { data?: TData } = {},
): RejectedDecision<TData> {
	return { ok: false, code, message, ...options };
}

/** @internal */
export function validateTurnCorrelation(
	kind: "outcome" | "failure",
	turnRecordId: string,
	expected: string | null,
): RejectedDecision<never> | null {
	if (kind === "outcome" && (typeof turnRecordId !== "string" || !turnRecordId.trim())) {
		return reject("missing_turn_record_id", "turnRecordId is required for turn outcomes");
	}
	return expected === turnRecordId
		? null
		: reject("stale_turn_record", `Ignoring turn ${kind} for stale turnRecordId '${turnRecordId}'`);
}
