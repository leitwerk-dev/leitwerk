import type { ExternalWriteType } from "@leitwerk-dev/domain";

/** @public */
export interface WriteIdentity {
	/** @public */
	writeType: ExternalWriteType;
	/** @public */
	dedupKey: string;
}

/** @public */
export interface WriteOperation<T extends NonNullable<unknown> = NonNullable<unknown>> {
	/** @public */
	execute(): Promise<T>;
	/** @public */
	reconcile(
		phase: "before_execute" | "after_execute_error" | "already_recorded",
	): Promise<T | null>;
	/** @public */
	toMetadata(value: T): Record<string, unknown>;
}

/** Process-bound write coordination supplied by the server. @public */
export interface ExternalWrites {
	/** Return the recovered or newly created remote value. @public */
	ensure<T extends NonNullable<unknown>>(
		identity: WriteIdentity,
		operation: WriteOperation<T>,
	): Promise<T>;
	/** Record completion without remote reconciliation. @public */
	logOnly(identity: WriteIdentity, execute: () => Promise<Record<string, unknown>>): Promise<void>;
}

/** Durable cross-process publication identity and retained binding. @internal */
export interface PublicationReceipt {
	/** @internal */
	triggered?: boolean;
	/** @internal */
	key: string;
	/** @internal */
	topicId: string;
	/** @internal */
	binding: Record<string, unknown>;
	/** @internal */
	externalId: string | null;
	/** @internal */
	url: string | null;
}

/** @internal */
export interface PublicationStore {
	/** @internal */
	publication(key: string): PublicationReceipt | null;
	/** @internal */
	publicationByExternalId(externalId: string): PublicationReceipt | null;
	/** @internal */
	reservePublication(input: PublicationReceipt): boolean;
	/** @internal */
	finishPublication(key: string, externalId: string, url: string): void;
	/** @internal */
	releaseRejectedPublication(key: string): void;
	/** @internal */
	markPublicationTriggered(key: string): void;
}

/** @internal */
export class ExternalWriteMissingRemoteError extends Error {
	/** @internal */
	readonly identity: WriteIdentity;
	/** @internal */
	constructor(identity: WriteIdentity) {
		super(
			`Recorded external write ${identity.writeType} (${identity.dedupKey}) has no recoverable remote object`,
		);
		this.name = "ExternalWriteMissingRemoteError";
		this.identity = { ...identity };
	}
}

/** @public */
export interface ExternalWriteLogRecordInput {
	/** @public */
	instanceId: string;
	/** @public */
	writeType: ExternalWriteType;
	/** @public */
	dedupKey: string;
	/** @public */
	metadata?: Record<string, unknown>;
}

/** @public */
export interface ExternalWriteLogRepoLike {
	/** @public */
	hasDedupKey(dedupKey: string): boolean;
	/** @public */
	record(input: ExternalWriteLogRecordInput): unknown;
}

/** @internal */
export function recordWriteIfMissing(
	repo: ExternalWriteLogRepoLike,
	instanceId: string,
	identity: WriteIdentity,
	metadata: Record<string, unknown> = {},
): void {
	if (repo.hasDedupKey(identity.dedupKey)) return;

	try {
		repo.record({
			instanceId,
			writeType: identity.writeType,
			dedupKey: identity.dedupKey,
			metadata,
		});
	} catch (error) {
		if (!repo.hasDedupKey(identity.dedupKey)) throw error;
	}
}

const queues = new WeakMap<ExternalWriteLogRepoLike, Map<string, Promise<void>>>();

async function serialize<T>(repo: ExternalWriteLogRepoLike, key: string, run: () => Promise<T>) {
	let queue = queues.get(repo);
	if (!queue) {
		queue = new Map();
		queues.set(repo, queue);
	}
	const result = (queue.get(key) ?? Promise.resolve()).then(run);
	const settled = result.then(
		() => {},
		() => {},
	);
	queue.set(key, settled);
	try {
		return await result;
	} finally {
		if (queue.get(key) === settled) queue.delete(key);
	}
}

/** @internal */
export function bindExternalWrites(
	repo: ExternalWriteLogRepoLike,
	instanceId: string,
): ExternalWrites {
	return {
		ensure<T extends NonNullable<unknown>>(identity: WriteIdentity, operation: WriteOperation<T>) {
			return serialize(repo, identity.dedupKey, async () => {
				const recorded = repo.hasDedupKey(identity.dedupKey);
				const existing = await operation.reconcile(
					recorded ? "already_recorded" : "before_execute",
				);
				if (recorded) {
					if (existing === null) throw new ExternalWriteMissingRemoteError(identity);
					return existing;
				}
				const record = (value: T) => {
					recordWriteIfMissing(repo, instanceId, identity, operation.toMetadata(value));
					return value;
				};
				if (existing !== null) return record(existing);
				let value: T;
				try {
					value = await operation.execute();
				} catch (executionError) {
					try {
						const recovered = await operation.reconcile("after_execute_error");
						if (recovered !== null) return record(recovered);
					} catch (recoveryError) {
						throw new AggregateError(
							[executionError, recoveryError],
							"External write execution and recovery failed",
							{ cause: executionError },
						);
					}
					throw executionError;
				}
				return record(value);
			});
		},
		logOnly: (identity, execute) =>
			serialize(repo, identity.dedupKey, async () => {
				if (!repo.hasDedupKey(identity.dedupKey))
					recordWriteIfMissing(repo, instanceId, identity, await execute());
			}),
	};
}
