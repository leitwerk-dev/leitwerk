import type { TurnFailedPayload, TurnOutcomePayload } from "@leitwerk-dev/domain";
import { matchesAcceptedAttempt } from "../turn-recovery.js";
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
export function admitTerminalReport(
	{ process, deps }: DecideContext,
	{ turnId, turnRecordId, turnType }: TurnOutcomePayload | TurnFailedPayload,
) {
	if (typeof turnRecordId !== "string" || !turnRecordId.trim())
		return reject("missing_turn_record_id", "turnRecordId is required for terminal reports");
	const start = process.currentExecution && deps.turnStarts.getById(process.currentExecution.id);
	if (start?.state.kind !== "accepted" || start.state.turnRecordId !== turnRecordId)
		return reject("stale_turn_record", `Ignoring stale turnRecordId '${turnRecordId}'`);
	const record = deps.turnRecords.getById(turnRecordId);
	if (
		!record ||
		record.instanceId !== process.id ||
		record.status !== "running" ||
		!matchesAcceptedAttempt(start, record)
	)
		return reject("stale_turn_record", "The accepted attempt is missing or no longer running");
	if (
		turnId !== process.selectedTurnId ||
		turnId !== record.turnId ||
		(turnType !== undefined && turnType !== record.turnType)
	)
		return reject("stale_turn", "Terminal report does not match the selected turn");
	return { ok: true as const, start, record };
}
