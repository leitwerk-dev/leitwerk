import type { WorkerExitInfo, WorkerUnit, WorkerUnitRef } from "./types.js";
/** A physical unit is shared by start and adopt while live. Its handle owns exit replay. @internal */
export function createWorkerUnitTracker() {
	const live = new Map<string, WorkerUnit>();
	return function track(
		ref: WorkerUnitRef,
		observe: (complete: (info: WorkerExitInfo) => void) => undefined | (() => void),
		replacementHandoff?: WorkerUnit["replacementHandoff"],
	) {
		const key = JSON.stringify([ref.namespace, ref.unitId, ref.workerId]);
		const current = live.get(key);
		if (current) return current;
		const exit = Promise.withResolvers<WorkerExitInfo>();
		const unit: WorkerUnit = {
			...ref,
			...(replacementHandoff ? { replacementHandoff } : {}),
			onExit(listener) {
				void exit.promise.then(listener);
			},
		};
		live.set(key, unit);
		try {
			const unsubscribe = observe(exit.resolve);
			void exit.promise.then(() => {
				live.delete(key);
				unsubscribe?.();
			});
		} catch (error) {
			live.delete(key);
			throw error;
		}
		return unit;
	};
}
