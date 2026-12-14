import type { PostCommitEffect } from "../effects/post-commit-effect.js";
import type { RecordCommit } from "../process-engine/writes/commit-writes.js";
import {
	createWrites,
	type DecisionMetadata,
	type Writes,
} from "../process-engine/writes/writes.js";
import type { EngineErrorCode } from "./types.js";

export type Reaction = PostCommitEffect;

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
	/** @internal */
	ok: true;
	/** @internal */
	writes: Writes;
	/** @internal */
	data: TData;
	/** @internal */
	metadata?: DecisionMetadata;
	/**
	 * Used when operation data is only known after the durable commit. For example,
	 * queued inputs receive durable sequence numbers while recording.
	 */
	/** @internal */
	deriveData?: (commit: RecordCommit) => TData;
}

/** @internal */
export interface RejectedDecision<TData = unknown> {
	/** @internal */
	ok: false;
	/** @internal */
	code: EngineErrorCode;
	/** @internal */
	message: string;
	/** @internal */
	data?: TData;
}

/** @internal */
export type DecideResult<TData> = Decision<TData> | RejectedDecision<TData>;

export function accept<TData = void>(
	input: {
		writes?: Partial<Writes>;
		data?: TData;
		metadata?: DecisionMetadata;
		deriveData?: (commit: RecordCommit) => TData;
	} = {},
): Decision<TData> {
	return {
		ok: true,
		writes: createWrites(input.writes),
		data: input.data as TData,
		...(input.metadata ? { metadata: input.metadata } : {}),
		...(input.deriveData ? { deriveData: input.deriveData } : {}),
	};
}

export function reject<TData = unknown>(
	code: EngineErrorCode,
	message: string,
	options: { data?: TData } = {},
): RejectedDecision<TData> {
	return {
		ok: false,
		code,
		message,
		...(options.data !== undefined ? { data: options.data } : {}),
	};
}

export function noWrites<TData = void>(input: { data?: TData } = {}): Decision<TData> {
	return accept({ data: input.data });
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
