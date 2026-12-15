/** @internal */
export interface ProcessOperationCoordinator {
	runExclusive<T>(
		instanceId: string,
		operation: () => Promise<T> | T,
		onQueued?: () => void,
	): Promise<T>;
}

/** @internal */
export function createProcessOperationCoordinator(): ProcessOperationCoordinator {
	const tails = new Map<string, Promise<void>>();

	return {
		async runExclusive(instanceId, operation, onQueued) {
			const previous = tails.get(instanceId);
			if (previous) onQueued?.();
			const { promise: current, resolve: release } = Promise.withResolvers<void>();
			tails.set(instanceId, current);

			await previous;
			try {
				return await operation();
			} finally {
				release();
				if (tails.get(instanceId) === current) tails.delete(instanceId);
			}
		},
	};
}
